import { Readable } from 'node:stream'
import { randomBytes } from 'node:crypto'
import { NextRequest } from 'next/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { decryptJsonStrict, decryptStrict, decryptWithKey, encrypt, encryptJson } from '@/lib/encryption'
import { getLogObject, putLogObject, type LogObjectRef } from '@/lib/factory-log-store'
import { POST } from './route'

type Row = Record<string, string>
const h = vi.hoisted(() => ({
  tables: {} as Record<string, Array<Record<string, string>>>,
  writes: 0, failAtWrite: 0, sql: [] as string[], options: {} as object, audit: [] as unknown[], objects: new Map<string, Buffer>(), storeCalls: 0,
}))
// Understands the route's two statements (a page of one column, its batched update) and rolls back.
vi.mock('@/lib/db', () => {
  const tx = {
    $queryRawUnsafe: async (sql: string, after: string) => {
      const [, id, column, table] = sql.match(/SELECT "(\w+)" AS id, "(\w+)".*?FROM "(\w+)"/)!
      h.sql.push(sql)
      if (h.tables[table].length && !h.tables[table].some(r => column in r)) throw new Error(`no column ${table}.${column}`)
      return h.tables[table].filter(r => r[id] > after && r[column]).sort((a, b) => (a[id] < b[id] ? -1 : 1))
        .slice(0, Number(sql.match(/LIMIT (\d+)/)![1])).map(r => ({ id: r[id], value: r[column] }))
    },
    $executeRawUnsafe: async (sql: string, ids: string[], values: string[]) => {
      const [, table, column] = sql.match(/UPDATE "(\w+)" AS t SET "(\w+)"/)!
      const id = sql.match(/WHERE t\."(\w+)"/)![1]
      if (h.sql.push(sql) && ++h.writes === h.failAtWrite) throw Object.assign(new Error(`failing row holds ${values[0]}`), { code: 'P2010', meta: { driverAdapterError: { cause: { originalCode: '40P01' } } } })
      ids.forEach((key, i) => { h.tables[table].find(r => r[id] === key)![column] = values[i] })
    },
  }
  return { prisma: { $transaction: async (run: (t: typeof tx) => Promise<void>, options: object) => { h.options = options
    const before = structuredClone(h.tables)
    try { await run(tx) } catch (e) { h.tables = before; throw e }
  } } }
})
vi.mock('@/lib/audit', () => ({ logAudit: async (entry: unknown) => void h.audit.push(entry) }))
vi.mock('@/lib/settings-registry', () => ({ getDef: () => ({ max: 1 }), getSetting: async () => 1 }))
vi.mock('@aws-sdk/client-s3', () => {
  class Command { constructor(public input: { Key: string; Body?: Buffer }) {} }
  class PutObjectCommand extends Command {}
  class GetObjectCommand extends Command {}
  class S3Client {
    async send({ input }: Command) {
      h.storeCalls++
      if (input.Body) return void h.objects.set(input.Key, Buffer.from(input.Body))
      return { Body: Readable.from([h.objects.get(input.Key)!]) }
    }
    destroy() {}
  }
  return { S3Client, PutObjectCommand, GetObjectCommand }
})

const newKey = () => randomBytes(32).toString('base64')
const OLD = newKey()
const NEW = newKey()
const text = Buffer.from('synthetic agent output')
const transcripts = () => h.tables.FactoryTranscript
const useKey = (key: string) => vi.stubEnv('ORION_ENCRYPTION_KEY', key)

async function store(id: string): Promise<LogObjectRef> {
  const put = await putLogObject(id, text)
  if (put.status !== 'stored') throw new Error(put.status)
  transcripts().push({ id, wrappedKey: put.wrappedKey })
  return put
}
const read = (ref: LogObjectRef, id: string) =>
  getLogObject(id, { ...ref, wrappedKey: transcripts().find(r => r.id === id)!.wrappedKey })

async function rotate(body: object = { key: NEW }, token = 'synthetic-rotation') {
  const res = await POST(new NextRequest('http://orion.example.com/api/internal/encryption/rotate', {
    method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body),
  }))
  return { status: res.status, body: await res.json() }
}

beforeEach(() => {
  h.tables = { FactoryTranscript: [] }
  h.writes = h.failAtWrite = h.storeCalls = h.audit.length = h.sql.length = 0
  vi.unstubAllEnvs()
  useKey(OLD)
  vi.stubEnv('ORION_ROTATION_TOKEN', 'synthetic-rotation')
  vi.stubEnv('FACTORY_LOGS_S3_ENDPOINT', 'http://s3.example.com:9000')
  vi.stubEnv('FACTORY_LOGS_S3_ACCESS_KEY_ID', 'writer')
  vi.stubEnv('FACTORY_LOGS_S3_SECRET_ACCESS_KEY', 'synthetic-writer')
  h.tables.Environment = [{ id: 'e1', gatewayToken: encrypt('token'), kubeconfig: 'legacy-plaintext', federationToken: encrypt('shared') }]
  h.tables.WebhookTrigger = [{ id: 'w1', secret: encrypt('hook') }, { id: 'w2', secret: 'unprefixed-hook' }]
  h.tables.User = [{ id: 'u1', totpSecretEncrypted: encrypt('totp'), totpRecoveryCodesEncrypted: encrypt('codes'), githubTokenEncrypted: encrypt('pat') }]
  Object.assign(h.tables, { ExternalModel: [{ id: 'x1', apiKey: encrypt('api-key') }], Agent: [{ id: 'a1', mcpToken: encrypt('mcp') }] })
  h.tables.SystemSetting = [{ key: 's1', value: encrypt('secret') }, { key: 's2', value: 'not a secret' }]
  h.tables.FactoryBuildLog = [{ buildId: 'b1', wrappedKey: encrypt('build-data-key') }]
  h.tables.EnvironmentGitCredential = [{ id: 'g1', secret: encrypt('git-token') }, { id: 'g2', secret: 'unprefixed-git-token' }]
  h.tables.FactoryRepoKey = [{ id: 'k1', secret: encrypt('private-key') }]
})

describe('key rotation', () => {
  it('re-wraps so that only the new key reads the object, without touching the store', async () => {
    const ref = await store('t-1')
    h.storeCalls = 0
    expect(await rotate()).toMatchObject({ status: 200, body: { migrated: 14, failed: 0, restartNeeded: true, message: expect.stringContaining('still uses the old key') } })
    expect(h.storeCalls).toBe(0)
    const sealed = Object.values(h.tables).flat().flatMap(Object.values<string>).filter(v => v.startsWith('enc:v1:'))
    expect(sealed.map(v => decryptWithKey(v, NEW))).toHaveLength(14) // throws for a value left under the old key
    expect(h.tables.WebhookTrigger[1].secret).toBe('unprefixed-hook')
    expect(h.options).toMatchObject({ timeout: 120_000 })
    expect(h.sql.filter(s => s.startsWith('SELECT') && !s.endsWith('FOR NO KEY UPDATE'))).toEqual([])
    expect(h.sql.filter(s => s.includes('"SystemSetting"')).map(s => s.includes(s.startsWith('SELECT') ? `"value" #>> '{}' AS value` : 'to_jsonb(v.next)'))).toEqual([true, true, true])
    expect((await read(ref, 't-1')).status).toBe('not decryptable') // the process still has the old key
    useKey(NEW)
    expect(await read(ref, 't-1')).toEqual({ status: 'ok', bytes: text })
    expect(decryptWithKey(h.tables.Environment[0].kubeconfig, NEW)).toBe('legacy-plaintext')
    expect(h.tables.SystemSetting[1].value).toBe('not a secret')
  })

  it('can be repeated, and after the restart picks up rows wrapped with the old key', async () => {
    const first = await store('t-1')
    await rotate()
    const rotated = structuredClone(h.tables)
    expect(await rotate()).toMatchObject({ status: 200, body: { migrated: 0, failed: 0 } })
    expect(h.tables).toEqual(rotated)
    const late = await store('t-2') // the worker has not restarted yet
    useKey(NEW)
    expect(await rotate({ key: NEW, previousKey: OLD })).toMatchObject({ status: 200, body: { migrated: 1, restartNeeded: false, message: 'Re-encryption complete: 1 fields migrated' } })
    expect(await read(first, 't-1')).toEqual({ status: 'ok', bytes: text })
    expect(await read(late, 't-2')).toEqual({ status: 'ok', bytes: text })
  })

  it('changes nothing and names the value when one cannot be read', async () => {
    await store('t-1')
    // Another key's value, and a data key that was never wrapped.
    for (const bad of [`enc:v1:${randomBytes(60).toString('base64')}`, newKey()]) {
      h.tables.FactoryTranscript = [transcripts()[0], { id: 't-2', wrappedKey: bad }]
      const before = structuredClone(h.tables)
      const res = await rotate()
      expect(res).toMatchObject({ status: 409, body: { migrated: 0, failed: 1, errors: [{ model: 'FactoryTranscript', id: 't-2', field: 'wrappedKey' }] } })
      expect(h.tables).toEqual(before)
      for (const secret of [bad, OLD, NEW]) expect(JSON.stringify([res.body, h.audit])).not.toContain(secret)
    }
    h.tables.FactoryTranscript = Array.from({ length: 21 }, (_, i): Row => ({ id: `t-${i}`, wrappedKey: newKey() }))
    await expect(rotate().then(({ body }) => [body.failed, body.errors.length])).resolves.toEqual([21, 20])
  })

  it('leaves everything as it was when a write fails halfway, and logs no value', async () => {
    await store('t-1')
    const before = structuredClone(h.tables)
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    h.failAtWrite = 4
    const res = await rotate()
    expect(res.status).toBe(500)
    expect(h.tables).toEqual(before)
    expect(log.mock.calls).toEqual([['Key rotation rolled back at Environment.kubeconfig: P2010 (40P01)']])
    expect(JSON.stringify([res.body, h.audit])).not.toContain('enc:v1:')
    log.mockRestore()
  })

  it('reads in pages until every row is done', async () => {
    h.tables.FactoryTranscript = Array.from({ length: 2500 }, (_, i): Row => ({ id: `t-${String(i).padStart(4, '0')}`, wrappedKey: encrypt('data-key') }))
    expect((await rotate()).body.migrated).toBe(2513)
    expect(transcripts().every(r => decryptWithKey(r.wrappedKey, NEW) === 'data-key')).toBe(true)
  })

  it('round-trips every format, recovery codes included, and leaves plain text the app still reads', async () => {
    const codes = JSON.stringify(['$2b$10$syntheticHashOne', '$2b$10$syntheticHashTwo'])
    const config = JSON.stringify({ type: 'gitea', url: 'https://git.example.com', token: 'synthetic', webhookSecret: 'hook' })
    const sshKey = '-----BEGIN KEY-----\nsynthetic\n-----END KEY-----\n'
    h.tables.User[0].totpRecoveryCodesEncrypted = encrypt(codes)
    h.tables.SystemSetting[0] = { key: 'git.provider.config', value: encryptJson(JSON.parse(config)) }
    h.tables.FactoryRepoKey[0].secret = encrypt(sshKey)
    expect((await rotate()).status).toBe(200)
    useKey(NEW)
    expect(decryptStrict(h.tables.User[0].totpRecoveryCodesEncrypted)).toBe(codes)
    expect(decryptJsonStrict(h.tables.SystemSetting[0].value)).toEqual(JSON.parse(config))
    expect(decryptStrict(h.tables.FactoryRepoKey[0].secret)).toBe(sshKey)
    expect(decryptStrict(h.tables.FactoryBuildLog[0].wrappedKey)).toBe('build-data-key')
    expect(decryptStrict(h.tables.EnvironmentGitCredential[0].secret)).toBe('git-token')
    expect(h.tables.EnvironmentGitCredential[1].secret).toBe('unprefixed-git-token')
  })

  it.each(['EnvironmentGitCredential', 'FactoryRepoKey'])('changes nothing when a %s secret cannot be read', async model => {
    const lost = encrypt('lost-secret') // its ciphertext is then damaged
    h.tables[model].push({ id: 'z9', secret: lost.slice(0, -8) + 'AAAAAAA=' })
    const before = structuredClone(h.tables)
    const res = await rotate()
    expect(res).toMatchObject({ status: 409, body: { migrated: 0, failed: 1, errors: [{ model, id: 'z9', field: 'secret' }] } })
    expect(h.tables).toEqual(before)
    expect(JSON.stringify([res.body, h.audit])).not.toContain('enc:v1:')
  })

  it('changes nothing when a build log data key was never wrapped', async () => {
    h.tables.FactoryBuildLog = [{ buildId: 'b1', wrappedKey: newKey() }]
    const before = structuredClone(h.tables)
    expect(await rotate()).toMatchObject({ status: 409, body: { migrated: 0, failed: 1, errors: [{ model: 'FactoryBuildLog', id: 'b1', field: 'wrappedKey' }] } })
    expect(h.tables).toEqual(before)
  })

  it('keeps its access check and refuses a malformed key', async () => {
    expect((await rotate({ key: NEW }, 'wrong')).status).toBe(401)
    expect((await rotate({ key: 'c2hvcnQ=' })).status).toBe(400)
    expect((await rotate({ key: NEW, previousKey: 'c2hvcnQ=' })).status).toBe(400)
    expect(h.writes).toBe(0)
  })
})
