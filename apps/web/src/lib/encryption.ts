/**
 * AES-256-GCM encryption for sensitive SystemSetting values.
 *
 * Key: ORION_ENCRYPTION_KEY env var — 32 bytes, base64-encoded.
 * Generate: node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
 *
 * Stored format: enc:v1:<base64(12-byte IV + 16-byte auth tag + ciphertext)>
 * Plaintext values (no prefix) are returned as-is — transparent backward compat.
 */

import { createCipheriv, createDecipheriv, randomBytes } from 'crypto'

const ALGORITHM = 'aes-256-gcm'
const IV_BYTES   = 12   // 96-bit IV — GCM standard
const TAG_BYTES  = 16
export const PREFIX = 'enc:v1:'

function getKey(): Buffer {
  const raw = process.env.ORION_ENCRYPTION_KEY
  if (!raw) throw new Error('ORION_ENCRYPTION_KEY is not set — cannot encrypt/decrypt settings')
  const key = Buffer.from(raw, 'base64')
  if (key.byteLength !== 32) throw new Error(`ORION_ENCRYPTION_KEY must be 32 bytes (got ${key.byteLength})`)
  return key
}

export function encrypt(plaintext: string): string {
  const key = getKey()
  const iv  = randomBytes(IV_BYTES)
  const cipher = createCipheriv(ALGORITHM, key, iv)
  const body = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  const tag  = cipher.getAuthTag()
  return PREFIX + Buffer.concat([iv, tag, body]).toString('base64')
}

// The plaintext-passthrough warning is rate-limited per `source` so a hot read path
// (every gateway heartbeat) cannot flood the log. Values are never logged.
const PLAINTEXT_WARN_INTERVAL_MS = 60_000
const plaintextWarned = new Map<string, { at: number; suppressed: number }>()

function warnPlaintext(source: string): void {
  const now = Date.now()
  const prev = plaintextWarned.get(source)
  if (prev && now - prev.at < PLAINTEXT_WARN_INTERVAL_MS) { prev.suppressed++; return }
  const more = prev?.suppressed ? ` (${prev.suppressed} similar suppressed)` : ''
  plaintextWarned.set(source, { at: now, suppressed: 0 })
  console.warn(`[encryption] decrypt() called on unencrypted value (${source}) — plaintext passthrough (legacy). Migrate this value to encrypted format.${more}`)
}

/** Test helper: forget rate-limit state. */
export function resetPlaintextWarnings(): void { plaintextWarned.clear() }

/**
 * `source` names where the value came from (e.g. 'Environment.gatewayToken') and is
 * only used in the warning. Do not call this on values the Prisma encryption
 * extension already decrypted — read them directly.
 */
export function decrypt(value: string, source = 'unknown'): string {
  if (!value.startsWith(PREFIX)) {
    warnPlaintext(source)
    return value
  }
  const key    = getKey()
  const packed = Buffer.from(value.slice(PREFIX.length), 'base64')
  const iv         = packed.subarray(0, IV_BYTES)
  const tag        = packed.subarray(IV_BYTES, IV_BYTES + TAG_BYTES)
  const ciphertext = packed.subarray(IV_BYTES + TAG_BYTES)
  const decipher = createDecipheriv(ALGORITHM, key, iv)
  decipher.setAuthTag(tag)
  return decipher.update(ciphertext).toString('utf8') + decipher.final('utf8')
}

/** Encrypt a JSON-serialisable value. Returns an encrypted string. */
export function encryptJson(value: unknown): string {
  return encrypt(JSON.stringify(value))
}

/** Decrypt a value that was encrypted with encryptJson, or return the raw object for legacy plaintext. */
export function decryptJson<T>(value: unknown): T {
  if (typeof value === 'string' && value.startsWith(PREFIX)) {
    return JSON.parse(decrypt(value)) as T
  }
  return value as T   // legacy: value is already the parsed object
}

/**
 * Strict variant of decrypt — throws if the value does not have the enc:v1: prefix.
 *
 * Use for high-value secrets (gateway tokens, TOTP secrets) where a missing prefix
 * should be a hard auth failure, not a silent plaintext passthrough. An attacker who
 * can write a DB row with a known plaintext would otherwise authenticate using that
 * value directly (substitution attack).
 */
export function decryptStrict(value: string, keyName?: string): string {
  if (!value.startsWith(PREFIX)) {
    throw new Error(
      `Unauthorized: expected an encrypted value${keyName ? ` for '${keyName}'` : ''} ` +
      `but got a plaintext string. This may indicate a substitution attack or unencrypted DB row.`
    )
  }
  const key    = getKey()
  const packed = Buffer.from(value.slice(PREFIX.length), 'base64')
  const iv         = packed.subarray(0, IV_BYTES)
  const tag        = packed.subarray(IV_BYTES, IV_BYTES + TAG_BYTES)
  const ciphertext = packed.subarray(IV_BYTES + TAG_BYTES)
  const decipher = createDecipheriv(ALGORITHM, key, iv)
  decipher.setAuthTag(tag)
  return decipher.update(ciphertext).toString('utf8') + decipher.final('utf8')
}

/**
 * Strict variant of decryptJson — throws if the value is not encrypted with the prefix.
 *
 * Use for high-value secrets (vault tokens, git provider config, API keys) where
 * a missing prefix should be a hard failure, not a silent passthrough. The passthrough
 * in decryptJson means an attacker who can write a SystemSetting row can substitute
 * unauthenticated plaintext for a secret without triggering any error.
 */
export function decryptJsonStrict<T>(value: unknown, keyName?: string): T {
  if (typeof value !== 'string' || !value.startsWith(PREFIX)) {
    throw new Error(
      `decryptJsonStrict: expected an encrypted value${keyName ? ` for '${keyName}'` : ''} but got ` +
      `${typeof value === 'string' ? `a plaintext string (len ${value.length})` : typeof value}. ` +
      `This may indicate a manual DB edit, partial migration, or a substitution attack.`
    )
  }
  return JSON.parse(decrypt(value)) as T
}

/**
 * Encrypt with a custom key (for key rotation).
 * keyBase64: 32-byte key in base64 format
 */
export function encryptWithKey(plaintext: string, keyBase64: string): string {
  const key = Buffer.from(keyBase64, 'base64')
  if (key.byteLength !== 32) throw new Error(`Key must be 32 bytes (got ${key.byteLength})`)
  const iv  = randomBytes(IV_BYTES)
  const cipher = createCipheriv(ALGORITHM, key, iv)
  const body = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  const tag  = cipher.getAuthTag()
  return PREFIX + Buffer.concat([iv, tag, body]).toString('base64')
}

/**
 * Decrypt with a custom key (for key rotation).
 * keyBase64: 32-byte key in base64 format
 */
export function decryptWithKey(value: string, keyBase64: string): string {
  if (!value.startsWith(PREFIX)) return value   // plaintext passthrough
  const key = Buffer.from(keyBase64, 'base64')
  if (key.byteLength !== 32) throw new Error(`Key must be 32 bytes (got ${key.byteLength})`)
  const packed = Buffer.from(value.slice(PREFIX.length), 'base64')
  const iv         = packed.subarray(0, IV_BYTES)
  const tag        = packed.subarray(IV_BYTES, IV_BYTES + TAG_BYTES)
  const ciphertext = packed.subarray(IV_BYTES + TAG_BYTES)
  const decipher = createDecipheriv(ALGORITHM, key, iv)
  decipher.setAuthTag(tag)
  return decipher.update(ciphertext).toString('utf8') + decipher.final('utf8')
}
