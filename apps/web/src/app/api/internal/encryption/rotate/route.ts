/**
 * POST /api/internal/encryption/rotate — Re-encrypt the values below with a new key.
 *
 * Internal-only endpoint (Docker network). Requires Authorization: Bearer <ORION_ROTATION_TOKEN>.
 * Body: { key, previousKey? }, each base64 of 32 bytes.
 *
 * One transaction, all or nothing: a value no known key can read is reported (409) and nothing
 * changes. A value already under `key` is left as it is, so the call is safe to repeat.
 * Web and worker keep writing with the old key until they restart, so:
 *   1. POST { key: NEW }
 *   2. set ORION_ENCRYPTION_KEY=NEW and restart web and worker
 *   3. POST { key: NEW, previousKey: OLD } — keep OLD until this answers 200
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

  async function rotate(tx: Prisma.TransactionClient, [table, idColumn, column, plain]: (typeof COLUMNS)[number]) {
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
      // The code or name only: a database message can quote a row.
      const { code, name } = e as { code?: string; name?: string }
      console.error(`Key rotation rolled back: ${code ?? name}`)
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
    return NextResponse.json({ error: 'Key rotation failed and was rolled back. Keep the old key and run it again.' }, { status: 500 })
  }
  return NextResponse.json({
    migrated,
    failed,
    errors,
    message: failed > 0
      ? `Nothing was changed: ${failed} values cannot be read. Keep the old key.`
      : `Re-encryption complete: ${migrated} fields migrated`,
  }, { status: failed > 0 ? 409 : 200 })
}
