/**
 * Encrypted store for the coding agents' full outputs (docs/design/factory-logging.md §3).
 * An object is nonce ‖ ciphertext ‖ tag: AES-256-GCM under its own random data key, with the
 * record's id as associated data. The data key leaves only wrapped with ORION_ENCRYPTION_KEY,
 * for the caller's database row. The caller scrubs the content first. Nothing here is logged,
 * and no bucket or object is ever created or deleted other than by putting a new object.
 * The key rotation route re-wraps the wrappedKey columns listed in encrypted-fields.ts; add another table's
 * there before storing objects for it (L15a). Nothing may be stored before the installer has L8 (§11).
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3'
import { decryptStrict, encrypt } from './encryption'
import { getDef, getSetting } from './settings-registry'

const ALGORITHM = 'aes-256-gcm'
const NONCE = 12
const TAG = 16
const MiB = 1024 * 1024
const CEILING = getDef('factory.logs.transcripts.maxMiB')!.max! * MiB + NONCE + TAG // no object is larger

export type LogObjectRef = { objectKey: string; storedBytes: number | bigint; storedSha256: string; wrappedKey: string }
type NotConfigured = { status: 'not configured'; missing: string[] }
export type PutResult =
  | NotConfigured
  | { status: 'too large'; maxBytes: number }
  | { status: 'stored'; objectKey: string; inputBytes: number; storedBytes: number; storedSha256: string; wrappedKey: string }
export type GetResult = NotConfigured | { status: 'ok'; bytes: Buffer } | { status: 'missing' | 'altered' | 'not decryptable' }

const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')

function connect(access: 'put' | 'get'): NotConfigured | { client: S3Client; bucket: string } {
  const env = process.env
  // The worker has a put-and-get key, the web container only a get key, in variables of its own.
  const kind = access === 'get' && !env.FACTORY_LOGS_S3_ACCESS_KEY_ID && !env.FACTORY_LOGS_S3_SECRET_ACCESS_KEY ? 'READ_' : ''
  const [endpoint, accessKeyId, secretAccessKey] = ['ENDPOINT', `${kind}ACCESS_KEY_ID`, `${kind}SECRET_ACCESS_KEY`]
    .map(name => `FACTORY_LOGS_S3_${name}`)
  const missing = [endpoint, accessKeyId, secretAccessKey, 'ORION_ENCRYPTION_KEY'].filter(name => !env[name])
  if (missing.length) return { status: 'not configured', missing }
  // Checked here so that get does not report a bad variable as 'not decryptable'.
  if (Buffer.from(env.ORION_ENCRYPTION_KEY!, 'base64').length !== 32) throw new Error('ORION_ENCRYPTION_KEY must be 32 bytes, base64')
  if (!/^https?:\/\//.test(env[endpoint]!)) throw new Error(`${endpoint} must be an http(s) URL`)
  const client = new S3Client({
    endpoint: env[endpoint],
    region: env.FACTORY_LOGS_S3_REGION || 'us-east-1',
    forcePathStyle: true, // MinIO
    credentials: { accessKeyId: env[accessKeyId]!, secretAccessKey: env[secretAccessKey]! },
    requestHandler: { connectionTimeout: 5_000, socketTimeout: 60_000 }, // a stalled store fails, not hangs
    // The SHA-256 and GCM checks below are stronger, and the SDK's own would throw before they can say 'altered'.
    responseChecksumValidation: 'WHEN_REQUIRED',
  })
  return { client, bucket: env.FACTORY_LOGS_S3_BUCKET || 'orion-factory-logs' } // backup.sh reads the same variable
}

/** The variables storing still needs. Throws, naming the variable, if one is malformed. */
export const logStoreMissing = () => { const s = connect('put'); if ('status' in s) return s.missing; s.client.destroy(); return [] }

/** Encrypts and stores `plain`. `id` is the kind and the row's id: transcript:<id>, build:<buildId>, session-part:<id>.
 *  Throws if the store cannot be reached, stalls or refuses the object, or a variable is malformed. */
export async function putLogObject(id: string, plain: Buffer): Promise<PutResult> {
  const store = connect('put')
  if ('status' in store) return store
  const maxBytes = (await getSetting<number>('factory.logs.transcripts.maxMiB')) * MiB
  if (plain.length > maxBytes) return { status: 'too large', maxBytes }

  const dataKey = randomBytes(32)
  const wrappedKey = encrypt(dataKey.toString('base64'))
  const nonce = randomBytes(NONCE)
  const cipher = createCipheriv(ALGORITHM, dataKey, nonce).setAAD(Buffer.from(id))
  // One buffer, filled a piece at a time, so memory stays near twice the input.
  const object = Buffer.allocUnsafe(NONCE + plain.length + TAG)
  nonce.copy(object)
  for (let at = 0; at < plain.length; at += MiB) cipher.update(plain.subarray(at, at + MiB)).copy(object, NONCE + at)
  cipher.final()
  cipher.getAuthTag().copy(object, NONCE + plain.length)

  // Never reused: a retry or a re-scrub can't overwrite an object that a row still points at.
  const objectKey = `${sha256(id)}/${randomBytes(16).toString('hex')}`
  try {
    await store.client.send(new PutObjectCommand({ Bucket: store.bucket, Key: objectKey, Body: object }))
  } finally {
    store.client.destroy()
  }
  return { status: 'stored', objectKey, inputBytes: plain.length, storedBytes: object.length, storedSha256: sha256(object), wrappedKey }
}

/** The body if it is exactly `size` bytes, else null; never holds more than that. */
export async function readExactly(body: AsyncIterable<Uint8Array>, size: number): Promise<Buffer | null> {
  const out = Buffer.allocUnsafe(size)
  let at = 0
  for await (const chunk of body) {
    if (at + chunk.length > size) return null
    out.set(chunk, at)
    at += chunk.length
  }
  return at === size ? out : null
}

/** The bytes put under `id` (the same kind:rowId), only if the object is the one the row describes.
 *  Throws if the store cannot be read or stalls, or a variable is malformed. */
export async function getLogObject(id: string, ref: LogObjectRef): Promise<GetResult> {
  const store = connect('get')
  if ('status' in store) return store
  const size = Number(ref.storedBytes)
  if (!Number.isInteger(size) || size < NONCE + TAG || size > CEILING) return { status: 'altered' }
  let object: Buffer | null
  try {
    const res = await store.client.send(new GetObjectCommand({ Bucket: store.bucket, Key: ref.objectKey }))
    object = await readExactly(res.Body as AsyncIterable<Uint8Array>, size)
  } catch (e) {
    if ((e as Error).name === 'NoSuchKey') return { status: 'missing' }
    throw e
  } finally {
    store.client.destroy()
  }
  if (!object || sha256(object) !== ref.storedSha256) return { status: 'altered' }
  try {
    const dataKey = Buffer.from(decryptStrict(ref.wrappedKey), 'base64')
    const decipher = createDecipheriv(ALGORITHM, dataKey, object.subarray(0, NONCE), { authTagLength: TAG })
      .setAAD(Buffer.from(id))
      .setAuthTag(object.subarray(size - TAG))
    const bytes = decipher.update(object.subarray(NONCE, size - TAG))
    decipher.final() // throws unless the object, the key and the id belong together
    return { status: 'ok', bytes }
  } catch {
    return { status: 'not decryptable' }
  }
}
