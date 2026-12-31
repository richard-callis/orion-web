/**
 * POST /api/environments/join
 * Called by the gateway on first boot with its JOIN_TOKEN.
 * Validates the token, generates a permanent API token, activates the environment.
 * Returns { environmentId, apiToken } — no auth required (token IS the auth).
 *
 * Security model:
 * - First join:   token is one-time; gateway must send a machineId (UUID it generates and saves
 *                 with its credentials, where it has a creds file or Secret).
 *                 ORION stores SHA-256(machineId) as a fingerprint on the join token record.
 *                 Without a machineId the request is refused and the token stays unused.
 *                 Only the request that consumes the token changes the environment.
 * - Re-join:      token already used → ORION returns the existing credentials only if the
 *                 machineId matches the recorded fingerprint. A used token with no recorded
 *                 fingerprint is rejected: generate a new join token.
 */
import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { prisma } from '@/lib/db'
import { randomBytes, createHash } from 'crypto'
import { logAudit } from '@/lib/audit'
import { revokeEnvironmentGitCredential } from '@/lib/environment-git-credentials'
import { refreshArgoCDRepo } from '@/lib/bootstrap/argocd-install'

function hashFingerprint(machineId: string): string {
  return createHash('sha256').update(machineId).digest('hex')
}

export async function POST(req: NextRequest) {
  const body = await req.json()

  // Validate join token is present and non-empty
  if (!body?.joinToken || typeof body.joinToken !== 'string' || body.joinToken.trim().length === 0) {
    return NextResponse.json({ error: 'joinToken is required' }, { status: 400 })
  }

  // Validate optional fields have correct types
  const parsed = z.object({
    joinToken: z.string().min(1),
    gatewayType: z.enum(['cluster', 'docker', 'localhost']).optional(),
    machineId: z.string().max(100).optional(),
    gatewayUrl: z.string().max(2000).optional(),
  }).safeParse(body)
  if (!parsed.success) {
    return NextResponse.json({ error: 'Invalid request body' }, { status: 400 })
  }
  const { joinToken, gatewayType, machineId, gatewayUrl: parsedGatewayUrl } = parsed.data

  // Ensure gatewayUrl always has a protocol so fetch() works
  const rawUrl: string | undefined = parsed.data.gatewayUrl
  const gatewayUrl = rawUrl && !rawUrl.startsWith('http') ? `http://${rawUrl}` : rawUrl

  // Dual lookup: try SHA-256 hash first (new tokens), fall back to plaintext
  // (tokens created before hashing was introduced). Drop plaintext fallback once
  // all existing tokens expire (24h max lifetime).
  const tokenHash = createHash('sha256').update(joinToken).digest('hex')
  const record = await prisma.environmentJoinToken.findUnique({
    where: { token: tokenHash },
    include: { environment: true },
  }) ?? await prisma.environmentJoinToken.findUnique({
    where: { token: joinToken },
    include: { environment: true },
  })

  if (!record)                        return NextResponse.json({ error: 'Invalid token' }, { status: 401 })
  if (record.expiresAt < new Date())  return NextResponse.json({ error: 'Token expired' }, { status: 401 })

  // ── SSRF guard — validate gatewayUrl before persisting ─────────────────────
  if (body.gatewayUrl) {
    const { isPrivateUrl } = await import('@/lib/ssrf-guard')
    if (await isPrivateUrl(body.gatewayUrl)) {
      return NextResponse.json({ error: 'Invalid gateway URL' }, { status: 400 })
    }
  }

  // ── Idempotent re-join ──────────────────────────────────────────────────────
  // If the token was already used (e.g. the gateway retried after losing the response),
  // return the existing credentials — but only if the fingerprint matches.
  if (record.usedAt) {
    // With no recorded fingerprint the caller can't be told apart from anyone holding the token
    if (!record.fingerprint) {
      console.warn(`[join] Re-join rejected for "${record.environment.name}": token already used and no fingerprint recorded`)
      return NextResponse.json({ error: 'Join token already used. Generate a new join token.' }, { status: 401 })
    }
    const env = await prisma.environment.findUnique({ where: { id: record.environmentId } })
    if (!env?.gatewayToken) {
      return NextResponse.json({ error: 'Token already used and no credentials found. Generate a new join token.' }, { status: 401 })
    }

    if (!machineId) {
      console.warn(`[join] Re-join rejected for "${env.name}": fingerprint required but machineId not provided`)
      return NextResponse.json({ error: 'Fingerprint required for re-join' }, { status: 401 })
    }
    if (hashFingerprint(machineId) !== record.fingerprint) {
      console.warn(`[join] Re-join REJECTED for "${env.name}": fingerprint mismatch (possible token theft)`)
      return NextResponse.json({ error: 'Fingerprint mismatch' }, { status: 401 })
    }

    console.log(`[join] Idempotent re-join for environment "${env.name}" (${env.id})`)
    await prisma.environment.update({
      where: { id: env.id },
      // `error` is set by the integration check while ORION cannot call the gateway: a re-join must not hide it.
      data: { status: env.status === 'error' ? 'error' : 'connected', lastSeen: new Date(), gatewayUrl: gatewayUrl ?? env.gatewayUrl },
    })
    void logAudit({
      userId: 'system',
      action: 'environment_update',
      target: `environment:${env.id}`,
      detail: { event: 'gateway_joined', environmentId: env.id, gatewayType: body.gatewayType ?? 'unknown' },
    })
    return NextResponse.json({ environmentId: env.id, apiToken: env.gatewayToken, environmentName: env.name })
  }

  // ── First join ─────────────────────────────────────────────────────────────
  // Checked before the token is consumed, so a corrected request can still use it
  if (!machineId) {
    console.warn(`[join] First join rejected for "${record.environment.name}": machineId not provided`)
    return NextResponse.json({ error: 'machineId is required. Update the gateway image, then retry with the same join token.' }, { status: 400 })
  }
  const apiToken    = 'mcga_' + randomBytes(32).toString('hex')
  const fingerprint = hashFingerprint(machineId)

  const env = await prisma.$transaction(async tx => {
    const consumed = await tx.environmentJoinToken.updateMany({
      where: { id: record.id, usedAt: null },  // conditional: only if not yet used
      data: { usedAt: new Date(), fingerprint },
    })
    // Lost the race: the environment now belongs to the winner, so write nothing
    if (consumed.count === 0) return null
    return tx.environment.update({
      where: { id: record.environmentId },
      data: {
        status:       'connected',
        gatewayToken: apiToken,
        gatewayUrl:   gatewayUrl ?? record.environment.gatewayUrl,
        type:         gatewayType ?? record.environment.type,
        lastSeen:     new Date(),
      },
    })
  })
  if (!env) {
    // Another concurrent request already consumed this token
    return NextResponse.json({ error: 'Join token already used' }, { status: 409 })
  }

  // M2: a new gateway joined — rotate its repo-scoped git credential. Revoking
  // here means the gateway's first git-provider fetch mints a fresh one, and a
  // previous gateway for this environment loses git access. (An idempotent
  // re-join by the same machine, above, keeps the current credential.)
  await revokeEnvironmentGitCredential(env.id)
  // A read-only gateway can't give ArgoCD the new one; with a stored admin kubeconfig ORION does.
  void refreshArgoCDRepo(env.id)

  console.log(`[join] Gateway registered for environment "${env.name}" (${env.id})`)

  void logAudit({
    userId: 'system',
    action: 'environment_update',
    target: `environment:${env.id}`,
    detail: { event: 'gateway_joined', environmentId: env.id, gatewayType: body.gatewayType ?? 'unknown' },
  })

  return NextResponse.json({
    environmentId: env.id,
    apiToken,
    environmentName: env.name,
  })
}
