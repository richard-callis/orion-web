import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { requireAdmin, requireAuth, assertCanModify } from '@/lib/auth'
import { logAudit, getClientIp, getUserAgent } from '@/lib/audit'
import { parseBodyOrError, CreateEnvironmentSchema } from '@/lib/validate'
import { encrypt, decrypt } from '@/lib/encryption'
import { timingSafeEqual } from 'crypto'
import { toEnvironmentDTO, isUnchangedSecret, mergeEnvironmentMetadata } from '@/lib/environment-dto'
import { revokeEnvironmentGitCredential } from '@/lib/environment-git-credentials'
import { withOutageReasons } from '@/lib/security/dco-integrations'

/**
 * Map an assertCanModify rejection to the right HTTP status.
 * Returns null when access is allowed.
 * Null createdBy = shared/system environment. Only admins may modify these.
 */
async function guardAccess(
  caller: Awaited<ReturnType<typeof requireAuth>> | null,
  recordCreatedBy: string | null,
): Promise<NextResponse | null> {
  if (recordCreatedBy === null) {
    try { await requireAdmin() } catch {
      return new NextResponse(null, { status: 403 })
    }
    return null
  }
  try {
    await assertCanModify(caller, /* isService */ false, recordCreatedBy)
    return null
  } catch (err) {
    const msg = err instanceof Error ? err.message : ''
    if (msg === 'Forbidden') return new NextResponse(null, { status: 403 })
    return new NextResponse(null, { status: 401 })
  }
}

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  // BLOCKER fix: GET had no auth — any request with an arbitrary Bearer header
  // passes through BEARER_PATHS middleware without a session, exposing environment
  // config (gitOwner/Repo, gatewayUrl, tool list, policyConfig) to unauthenticated callers.
  // Allow both admin sessions and gateway self-calls (their own Bearer token).
  const auth = req.headers.get('authorization')
  if (!auth?.startsWith('Bearer ')) {
    // Session path — require admin
    try { await requireAdmin() } catch {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }
  }
  // If Bearer header is present, it will be validated by the gateway-token path
  // in PUT or by the downstream operation. For GET, validate it matches this env.
  if (auth?.startsWith('Bearer ')) {
    const token = auth.slice(7)
    const envCheck = await prisma.environment.findUnique({ where: { id: (await params).id }, select: { gatewayToken: true } })
    if (!envCheck?.gatewayToken) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }
    try {
      const storedToken = decrypt(envCheck.gatewayToken)
      if (storedToken.length !== token.length || !timingSafeEqual(Buffer.from(storedToken), Buffer.from(token))) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
      }
    } catch {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }
  }

  const env = await prisma.environment.findUnique({
    where: { id: (await params).id },
    include: {
      tools:     { orderBy: { name: 'asc' } },
      agents:    { include: { agent: true } },
      gitOpsPRs: { orderBy: { createdAt: 'desc' }, take: 50 },
    },
  })
  if (!env) return NextResponse.json({ error: 'Not found' }, { status: 404 })
  return NextResponse.json((await withOutageReasons([toEnvironmentDTO(env)]))[0])
}

export async function PUT(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = req.headers.get('authorization')

  if (auth?.startsWith('Bearer ')) {
    // ── Gateway heartbeat / register ──────────────────────────────────
    // Validate the token against the stored gateway token for this environment.
    const body = await req.json()
    const env = await prisma.environment.findUnique({
      where: { id: (await params).id },
      select: { gatewayToken: true, gatewayUrl: true, status: true },
    })
    if (!env) return NextResponse.json({ error: 'Not found' }, { status: 404 })
    if (!env.gatewayToken) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }
    try {
      const storedGatewayToken = decrypt(env.gatewayToken)
      const bearerToken = auth.slice(7)
      if (storedGatewayToken.length !== bearerToken.length ||
          !timingSafeEqual(Buffer.from(storedGatewayToken), Buffer.from(bearerToken))) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
      }
    } catch {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }
    // Gateways may only update heartbeat fields — not name, kubeconfig, policy, etc.
    const data: Record<string, unknown> = {}
    // `error` is set by the integration check while ORION cannot call the gateway; a heartbeat must not hide it (the check clears it).
    if (body.status         !== undefined && !(env.status === 'error' && body.status === 'connected')) data.status = body.status
    if (body.lastSeen       !== undefined) data.lastSeen       = body.lastSeen ? new Date(body.lastSeen) : null
    if (body.gatewayUrl     !== undefined) data.gatewayUrl     = body.gatewayUrl  || null
    if (body.gatewayVersion !== undefined) data.gatewayVersion = body.gatewayVersion || null

    const updated = await prisma.environment.update({
      where: { id: (await params).id },
      data,
      include: {
        tools:     { orderBy: { name: 'asc' } },
        agents:    { include: { agent: true } },
        gitOpsPRs: { orderBy: { createdAt: 'desc' }, take: 50 },
      },
    })

    if (body.gatewayUrl !== undefined && body.gatewayUrl !== env.gatewayUrl) {
      void logAudit({
        userId: 'gateway',
        action: 'environment_update',
        target: `environment:${(await params).id}`,
        detail: { field: 'gatewayUrl', changed: true },
      })
    }

    return NextResponse.json(toEnvironmentDTO(updated))
  } else {
    // ── Browser / admin UI ─────────────────────────────────────────────
    // SOC2 [INPUT-001]: Validate request body with Zod schema
    const result = await parseBodyOrError(req, CreateEnvironmentSchema)
    if ('error' in result) return result.error
    const { data } = result

    // Admin or creator may modify. Null createdBy = shared/system env → admin only.
    let caller
    try { caller = await requireAuth() } catch {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }
    const existing = await prisma.environment.findUnique({ where: { id: (await params).id }, select: { gatewayUrl: true, createdBy: true, metadata: true } })
    if (!existing) return NextResponse.json({ error: 'Not found' }, { status: 404 })

    const denied = await guardAccess(caller, existing.createdBy ?? null)
    if (denied) return denied
    const admin = caller
    const updateData: Record<string, unknown> = {}
    if (data.name !== undefined) updateData.name = data.name.trim()
    if (data.type !== undefined) updateData.type = data.type
    if (data.description !== undefined) updateData.description = data.description || null
    if (data.gatewayUrl !== undefined) updateData.gatewayUrl = data.gatewayUrl || null
    // Credentials are never sent to the client, so an omitted (or legacy
    // masked) value means "keep the stored one"; an explicit null/'' clears it.
    if (!isUnchangedSecret(data.gatewayToken)) {
      updateData.gatewayToken = data.gatewayToken || null
    }
    if (data.gitOwner !== undefined) updateData.gitOwner = data.gitOwner || null
    if (data.gitRepo !== undefined) updateData.gitRepo = data.gitRepo || null
    if (data.policyConfig !== undefined) updateData.policyConfig = data.policyConfig
    if (!isUnchangedSecret(data.kubeconfig)) {
      updateData.kubeconfig = data.kubeconfig || null
    }
    // metadata used to be silently dropped on update (nodeIp/talosConfig edits
    // never saved). Merge over the stored value, keeping credential keys the
    // client can't see unless it sends a new one.
    if (data.metadata !== undefined) {
      updateData.metadata = mergeEnvironmentMetadata(existing.metadata, data.metadata)
    }
    if (data.federationRole  !== undefined) updateData.federationRole  = data.federationRole  === 'standalone' ? null : (data.federationRole ?? null)
    if (!isUnchangedSecret(data.federationToken)) {
      const rawFedToken = data.federationToken || null
      updateData.federationToken = rawFedToken && process.env.ORION_ENCRYPTION_KEY
        ? encrypt(rawFedToken)
        : rawFedToken
    }
    if (data.spokeUrl        !== undefined) updateData.spokeUrl        = data.spokeUrl        ?? null
    if (data.hubUrl          !== undefined) updateData.hubUrl          = data.hubUrl          ?? null

    const env = await prisma.environment.update({
      where: { id: (await params).id },
      data: updateData,
      include: {
        tools:     { orderBy: { name: 'asc' } },
        agents:    { include: { agent: true } },
        gitOpsPRs: { orderBy: { createdAt: 'desc' }, take: 50 },
      },
    })

    // SOC2: [M-005] Log environment update (non-blocking)
    logAudit({
      userId: admin.id,
      action: 'environment_update',
      target: `environment:${(await params).id}`,
      detail: { name: data.name ?? env.name, changes: Object.keys(updateData) },
      ipAddress: getClientIp(req),
      userAgent: getUserAgent(req.headers),
    }).catch(() => {})

    if (data.gatewayUrl !== undefined && data.gatewayUrl !== existing?.gatewayUrl) {
      void logAudit({
        userId: admin.id,
        action: 'environment_update',
        target: `environment:${(await params).id}`,
        detail: { field: 'gatewayUrl', changed: true },
      })
    }

    return NextResponse.json((await withOutageReasons([toEnvironmentDTO(env)]))[0])
  }
}

export async function DELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  let admin
  try { admin = await requireAdmin() } catch {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }
  const { id } = await params
  const env = await prisma.environment.findUnique({
    where: { id },
    select: { name: true },
  })
  if (!env) return NextResponse.json({ error: 'Not found' }, { status: 404 })

  // M2: revoke the gateway's repo-scoped git credential at the provider before
  // the row cascades away with the environment (failures are logged, not fatal).
  await revokeEnvironmentGitCredential(id)

  try {
    await prisma.environment.delete({ where: { id } })
  } catch (e: any) {
    if (e?.code === 'P2025') return NextResponse.json({ error: 'Not found' }, { status: 404 })
    throw e
  }

  // SOC2: [M-005] Log environment deletion (non-blocking)
  logAudit({
    userId: admin.id,
    action: 'environment_delete',
    target: `environment:${id}`,
    detail: { name: env?.name },
    ipAddress: getClientIp(_req),
    userAgent: getUserAgent(_req.headers),
  }).catch(() => {})

  return new NextResponse(null, { status: 204 })
}
