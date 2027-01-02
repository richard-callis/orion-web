/**
 * POST /api/internal/encryption/rotate — Re-encrypt the values below with a new key.
 *
 * Internal-only endpoint (Docker network). Requires Authorization: Bearer <ORION_ROTATION_TOKEN>.
 * Body: { key, previousKey? }, each base64 of 32 bytes.
 *
 * One transaction, all or nothing: a value no known key can read is reported (409) and nothing
 * changes. A value already under `key` is left as it is, so the call is safe to repeat.
 * Not rotated, as they are minted again when unreadable: EnvironmentGitCredential.secret, FactoryRepoKey.secret.
 * Web and worker keep writing with the old key until they restart, so:
 *   1. POST { key: NEW }
 *      Do step 2 at once: until then neither process reads rotated values. To go back: POST { key: OLD, previousKey: NEW }
 *   2. set ORION_ENCRYPTION_KEY=NEW, recreate web and worker (docker compose up -d orion orion-worker;
 *      `restart` does not reload .env)
 *   3. POST { key: NEW, previousKey: OLD }
 * Keep OLD while any database dump made before step 3 succeeded exists; after restoring one, repeat step 3.
 */
import { NextRequest, NextResponse } from 'next/server'
import { timingSafeEqual } from 'crypto'
import { prisma } from '@/lib/db'
import { decryptWithKey, encryptWithKey, PREFIX } from '@/lib/encryption'
import { logAudit } from '@/lib/audit'
import type { Prisma } from '@prisma/client'

// An unprefixed value is legacy plaintext to encrypt, not a secret to skip, or damage to report.
type Plain = 'encrypt' | 'skip' | 'report'
// The largest table first, so row locks on the small, busy ones are held only briefly.
const COLUMNS: Array<[table: string, idColumn: string, column: string, plain: Plain]> = [
  ['FactoryTranscript', 'id', 'wrappedKey', 'report'], // only the wrapping: the data key and object stay
  ['Environment', 'id', 'gatewayToken', 'encrypt'],
  ['Environment', 'id', 'kubeconfig', 'encrypt'],
  ['Environment', 'id', 'federationToken', 'encrypt'],
  ['ExternalModel', 'id', 'apiKey', 'encrypt'],
  ['WebhookTrigger', 'id', 'secret', 'skip'],
  ['User', 'id', 'totpSecretEncrypted', 'skip'], ['User', 'id', 'totpRecoveryCodesEncrypted', 'skip'],
  ['User', 'id', 'githubTokenEncrypted', 'skip'], ['Agent', 'id', 'mcpToken', 'skip'],
  ['SystemSetting', 'key', 'value', 'skip'],
]
const PAGE = 1000
const TRANSACTION = { maxWait: 15_000, timeout: 120_000 } // Prisma's 5 s is too short for 100,000 rows

const isKey = (v: unknown): v is string => typeof v === 'string' && Buffer.from(v, 'base64').byteLength === 32

function opens(value: string, key: string): string | undefined {
  try { return decryptWithKey(value, key) } catch { return undefined }
}

/** The value under `newKey`; null if there is nothing to write; undefined if no key reads it. */
function rewrap(value: string, plain: Plain, newKey: string, oldKeys: string[]): string | null | undefined {
  if (!value.startsWith(PREFIX)) {
    if (plain === 'encrypt') return encryptWithKey(value, newKey)
    return plain === 'skip' ? null : undefined
  }
  if (opens(value, newKey) !== undefined) return null
  for (const key of oldKeys) {
    const text = opens(value, key)
    if (text !== undefined) return encryptWithKey(text, newKey)
  }
  return undefined
}

export async function POST(req: NextRequest) {
  // MAJOR fix: previously authenticated with ORION_ENCRYPTION_KEY itself.
  // Any caller who knew the encryption key could supply a body.key to re-encrypt
  // all secrets under an attacker-controlled key — a credential ransom/takeover.
  // Now uses a separate ORION_ROTATION_TOKEN. The encryption key is a data secret
  // and must not double as an API credential.
  const rotationToken = process.env.ORION_ROTATION_TOKEN
  if (!rotationToken) {
    return NextResponse.json(
      { error: 'ORION_ROTATION_TOKEN not configured — key rotation is disabled' },
      { status: 503 }
    )
  }
  const auth = req.headers.get('authorization') ?? ''
  const expected = `Bearer ${rotationToken}`
  if (auth.length !== expected.length || !timingSafeEqual(Buffer.from(auth), Buffer.from(expected))) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  let body: unknown
  try { body = await req.json() } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
  }
  const newKeyBase64 = (body as any)?.key as string | undefined
  if (!newKeyBase64) {
    return NextResponse.json({ error: 'new key required in body.key' }, { status: 400 })
  }

  // Validate new key format: must be base64-encoded 32 bytes
  if (!isKey(newKeyBase64)) {
    return NextResponse.json(
      { error: 'key must be base64-encoded 32 bytes — run: node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'base64\'))"' },
      { status: 400 }
    )
  }
  const previousKey: unknown = (body as any).previousKey
  if (previousKey !== undefined && !isKey(previousKey)) {
    return NextResponse.json({ error: 'previousKey must be base64-encoded 32 bytes' }, { status: 400 })
  }
  // Read raw, past the Prisma extension: it turns a value it cannot decrypt into null.
  const oldKeys = [process.env.ORION_ENCRYPTION_KEY, previousKey].filter(isKey)

  let migrated = 0
  let failed = 0
  const errors: Array<{ model: string; id: string; field: string; error: string }> = []
  let at = 'start' // the table and column in work, for the log

  async function rotate(tx: Prisma.TransactionClient, [table, idColumn, column, plain]: (typeof COLUMNS)[number]) {
    at = `${table}.${column}`
    const json = table === 'SystemSetting'
    const read = json ? `"${column}" #>> '{}'` : `"${column}"`
    let after = ''
    for (;;) {
      const rows = await tx.$queryRawUnsafe<Array<{ id: string; value: string }>>(
        `SELECT "${idColumn}" AS id, ${read} AS value FROM "${table}" WHERE "${idColumn}" > $1 AND ${read} <> '' ORDER BY "${idColumn}" LIMIT ${PAGE} FOR NO KEY UPDATE`,
        after,
      )
      if (rows.length === 0) return
      const ids: string[] = []
      const values: string[] = []
      for (const row of rows) {
        const next = rewrap(row.value, plain, newKeyBase64!, oldKeys)
        if (next === undefined) {
          failed++
          if (errors.length < 20) errors.push({ model: table, id: row.id, field: column, error: 'Cannot be read with any given key' })
        } else if (next !== null) {
          ids.push(row.id)
          values.push(next)
        }
      }
      if (ids.length > 0) {
        await tx.$executeRawUnsafe(
          `UPDATE "${table}" AS t SET "${column}" = ${json ? 'to_jsonb(v.next)' : 'v.next'} FROM unnest($1::text[], $2::text[]) AS v(id, next) WHERE t."${idColumn}" = v.id`,
          ids, values,
        )
      }
      migrated += ids.length
      after = rows[rows.length - 1].id
    }
  }

  const unreadable = new Error('unreadable values') // thrown to roll back
  let broken = false
  try {
    await prisma.$transaction(async tx => {
      for (const column of COLUMNS) await rotate(tx, column)
      if (failed > 0) throw unreadable
    }, TRANSACTION)
  } catch (e) {
    migrated = 0
    if (e !== unreadable) {
      broken = true
      // The codes or name only: a database message can quote a row.
      const { code, name } = e as { code?: string; name?: string }
      const sqlState = (e as any)?.meta?.driverAdapterError?.cause?.originalCode
      console.error(`Key rotation rolled back at ${at}: ${code ?? name}${sqlState ? ` (${sqlState})` : ''}`)
    }
  }

  // SOC2: audit key rotation
  logAudit({
    userId: 'system',
    action: 'encryption_key_rotation',
    target: 'system:encryption',
    detail: { migrated, failed, rolledBack: broken || failed > 0 },
  }).catch(() => {})

  if (broken) {
    return NextResponse.json({ error: 'Key rotation failed and was rolled back. Keep the old key, see the web container\'s log and run it again.' }, { status: 500 })
  }
  const restartNeeded = failed === 0 && !Buffer.from(process.env.ORION_ENCRYPTION_KEY ?? '', 'base64').equals(Buffer.from(newKeyBase64, 'base64'))
  return NextResponse.json({
    migrated,
    failed,
    errors,
    restartNeeded,
    message: failed > 0
      ? `Nothing was changed: ${failed} value(s) cannot be read (at most 20 are listed). If an earlier key wrote them, pass it as previousKey; otherwise set those values again or clear them, then retry. Keep the old key.`
      : `Re-encryption complete: ${migrated} fields migrated${restartNeeded ? '. This process still uses the old key: set ORION_ENCRYPTION_KEY to the new key, recreate web and worker, then call again with previousKey set to the old key. Keep the old key.' : ''}`,
  }, { status: failed > 0 ? 409 : 200 })
}
