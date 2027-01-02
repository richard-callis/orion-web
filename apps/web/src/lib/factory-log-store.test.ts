import { Readable } from 'node:stream'
import { createHash, randomBytes } from 'node:crypto'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { getLogObject, putLogObject, type LogObjectRef } from './factory-log-store'

// A fake store: objects by "bucket/key". It knows no other command than put and get.
const h = vi.hoisted(() => ({ objects: new Map<string, Buffer>(), keyIds: [] as string[], maxMiB: 1 }))
vi.mock('./settings-registry', () => ({ getSetting: async () => h.maxMiB }))
vi.mock('@aws-sdk/client-s3', () => {
  class Command { constructor(public input: { Bucket: string; Key: string; Body?: Buffer }) {} }
  class PutObjectCommand extends Command {}
  class GetObjectCommand extends Command {}
  class S3Client {
    constructor(private config: { credentials: { accessKeyId: string } }) {}
    async send(command: Command) {
      h.keyIds.push(this.config.credentials.accessKeyId)
      const { Bucket, Key, Body } = command.input
      if (command instanceof PutObjectCommand) return void h.objects.set(`${Bucket}/${Key}`, Buffer.from(Body!))
      const found = h.objects.get(`${Bucket}/${Key}`)
      if (!found) throw Object.assign(new Error('no such key'), { name: 'NoSuchKey' })
      return { Body: Readable.from([found.subarray(0, 5), found.subarray(5)]) }
    }
    destroy() {}
  }
  return { S3Client, PutObjectCommand, GetObjectCommand }
})

const newKey = () => randomBytes(32).toString('base64')
const path = (ref: LogObjectRef) => `orion-factory-logs/${ref.objectKey}`
const text = Buffer.from('synthetic agent output\n'.repeat(100))

async function put(id: string, bytes = text) {
  const result = await putLogObject(id, bytes)
  if (result.status !== 'stored') throw new Error(result.status)
  return result
}

beforeEach(() => {
  h.objects.clear()
  h.keyIds.length = 0
  vi.unstubAllEnvs()
  vi.stubEnv('ORION_ENCRYPTION_KEY', newKey())
  vi.stubEnv('FACTORY_LOGS_S3_ENDPOINT', 'http://s3.example.com:9000')
  vi.stubEnv('FACTORY_LOGS_S3_ACCESS_KEY_ID', 'writer')
  vi.stubEnv('FACTORY_LOGS_S3_SECRET_ACCESS_KEY', 'synthetic-writer')
})

describe('factory log store', () => {
  it('round trips, and stores only ciphertext under a new key and nonce every time', async () => {
    const first = await put('t-1')
    const second = await put('t-1')
    const stored = h.objects.get(path(first))!
    expect(await getLogObject('t-1', first)).toEqual({ status: 'ok', bytes: text })
    expect(stored.includes('synthetic agent')).toBe(false)
    expect([first.plainBytes, first.storedBytes, first.storedSha256]).toEqual([text.length, stored.length, createHash('sha256').update(stored).digest('hex')])
    expect(first.wrappedKey).toMatch(/^enc:v1:/)
    expect(second.objectKey).not.toBe(first.objectKey)
    expect(second.wrappedKey).not.toBe(first.wrappedKey)
    expect(h.objects.get(path(second))!.subarray(0, 12)).not.toEqual(stored.subarray(0, 12))
    for (const size of [0, 1024 * 1024]) { // empty, and exactly the limit: the row's BigInt is accepted
      const bytes = randomBytes(size)
      const ref = await put('t-2', bytes)
      const got = await getLogObject('t-2', { ...ref, storedBytes: BigInt(ref.storedBytes) })
      expect(got.status === 'ok' && got.bytes.equals(bytes)).toBe(true)
    }
  })

  it('reports an altered, cut, extended or missing object', async () => {
    const ref = await put('t-1')
    const stored = h.objects.get(path(ref))!
    const flipped = Buffer.from(stored)
    flipped[20] ^= 1
    for (const bad of [flipped, stored.subarray(1), Buffer.concat([stored, stored])]) {
      h.objects.set(path(ref), bad)
      expect(await getLogObject('t-1', ref)).toEqual({ status: 'altered' })
    }
    expect(await getLogObject('t-1', { ...ref, storedBytes: 2 ** 40 })).toEqual({ status: 'altered' })
    // A hash that matches the altered bytes still fails authentication.
    h.objects.set(path(ref), flipped)
    const forged = { ...ref, storedSha256: createHash('sha256').update(flipped).digest('hex') }
    expect(await getLogObject('t-1', forged)).toEqual({ status: 'not decryptable' })
    h.objects.clear()
    expect(await getLogObject('t-1', ref)).toEqual({ status: 'missing' })
  })

  it('does not decrypt with the wrong key, an unwrapped data key, or under another id', async () => {
    const one = await put('t-1')
    const two = await put('t-2')
    const failed = { status: 'not decryptable' }
    // Swapped: t-1's whole row and object under t-2, and a row that got the other's data key.
    expect(await getLogObject('t-2', one)).toEqual(failed)
    expect(await getLogObject('t-1', { ...one, wrappedKey: two.wrappedKey })).toEqual(failed)
    h.objects.set(path(two), h.objects.get(path(one))!) // only the stored objects swapped
    expect(await getLogObject('t-2', two)).toEqual({ status: 'altered' })
    expect(await getLogObject('t-1', { ...one, wrappedKey: randomBytes(32).toString('base64') })).toEqual(failed)
    vi.stubEnv('ORION_ENCRYPTION_KEY', newKey())
    expect(await getLogObject('t-1', one)).toEqual(failed)
  })

  it('is not configured without its own variables, and reads with the get-only key', async () => {
    const ref = await put('t-1')
    vi.stubEnv('FACTORY_LOGS_S3_ACCESS_KEY_ID', '')
    vi.stubEnv('AWS_ACCESS_KEY_ID', 'audit') // the audit export's: never used here
    expect(await putLogObject('t-1', text)).toEqual({ status: 'not configured', missing: ['FACTORY_LOGS_S3_ACCESS_KEY_ID'] })
    expect(await getLogObject('t-1', ref)).toEqual({
      status: 'not configured', missing: ['FACTORY_LOGS_S3_READ_ACCESS_KEY_ID', 'FACTORY_LOGS_S3_READ_SECRET_ACCESS_KEY'],
    })
    vi.stubEnv('FACTORY_LOGS_S3_READ_ACCESS_KEY_ID', 'reader')
    vi.stubEnv('FACTORY_LOGS_S3_READ_SECRET_ACCESS_KEY', 'synthetic-reader')
    expect((await getLogObject('t-1', ref)).status).toBe('ok')
    expect(h.keyIds).toEqual(['writer', 'reader'])
    vi.stubEnv('ORION_ENCRYPTION_KEY', '')
    expect(await getLogObject('t-1', ref)).toEqual({ status: 'not configured', missing: ['ORION_ENCRYPTION_KEY'] })
  })

  it('refuses more than the size setting allows, read at each put, and stores nothing', async () => {
    const big = Buffer.alloc(1024 * 1024 + 1)
    expect(await putLogObject('t-1', big)).toEqual({ status: 'too large', maxBytes: 1024 * 1024 })
    expect(h.objects.size).toBe(0)
    h.maxMiB = 2
    expect((await putLogObject('t-1', big)).status).toBe('stored')
    h.maxMiB = 1
  })
})
