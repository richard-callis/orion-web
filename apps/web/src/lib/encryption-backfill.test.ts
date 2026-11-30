/** Startup backfill + plaintext warning behaviour. Fake keys/values only. */
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest'
import { randomBytes } from 'node:crypto'

beforeAll(() => { process.env.ORION_ENCRYPTION_KEY = randomBytes(32).toString('base64') })

import { encryptPlaintextSecrets } from './encryption-backfill'
import { encrypt, decrypt, resetPlaintextWarnings } from './encryption'

/** Minimal in-memory stand-in for a raw (extension-less) Prisma client. */
function fakeDb(rows: { environment: any[]; externalModel: any[] }) {
  const delegate = (list: any[]) => ({
    findMany: async ({ where, select }: any) => {
      const f = Object.keys(where)[0]
      return list.filter(r => r[f] !== null).map(r => ({ id: r.id, [Object.keys(select).find(k => k !== 'id')!]: r[f] }))
    },
    updateMany: async ({ where, data }: any) => {
      const row = list.find(r => r.id === where.id)
      const f = Object.keys(data)[0]
      if (!row || row[f] !== where[f]) return { count: 0 }
      row[f] = data[f]
      return { count: 1 }
    },
  })
  return { environment: delegate(rows.environment), externalModel: delegate(rows.externalModel) } as any
}

describe('encryptPlaintextSecrets', () => {
  it('encrypts plaintext in every secret field, skips encrypted, and is idempotent', async () => {
    const already = encrypt('already')
    const rows = {
      environment: [
        { id: 'e1', gatewayToken: 'tok-plain', kubeconfig: already, federationToken: 'fed-plain' },
        { id: 'e2', gatewayToken: null, kubeconfig: 'kc-plain', federationToken: null },
      ],
      externalModel: [{ id: 'm1', apiKey: 'sk-test-plain' }],
    }
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const first = await encryptPlaintextSecrets(fakeDb(rows))
    expect(first.reduce((n, c) => n + c.encrypted, 0)).toBe(4)
    expect(rows.environment[0].kubeconfig).toBe(already)
    for (const v of [rows.environment[0].gatewayToken, rows.environment[0].federationToken, rows.environment[1].kubeconfig, rows.externalModel[0].apiKey]) {
      expect(v).toMatch(/^enc:v1:/)
    }
    expect(decrypt(rows.environment[1].kubeconfig)).toBe('kc-plain')
    expect(JSON.stringify(first)).not.toContain('plain')   // counts only

    const second = await encryptPlaintextSecrets(fakeDb(rows))
    expect(second.reduce((n, c) => n + c.encrypted, 0)).toBe(0)
    log.mockRestore()
  })

  it('does not overwrite a value that was written concurrently', async () => {
    const rows = { environment: [{ id: 'e1', gatewayToken: 'tok', kubeconfig: null, federationToken: null }], externalModel: [] }
    const db = fakeDb(rows)
    const find = db.environment.findMany
    db.environment.findMany = async (a: any) => { const r = await find(a); rows.environment[0].gatewayToken = encrypt('newer'); return r }
    await encryptPlaintextSecrets(db)
    expect(decrypt(rows.environment[0].gatewayToken)).toBe('newer')
  })
})

describe('decrypt() plaintext warning', () => {
  let warn: ReturnType<typeof vi.spyOn>
  beforeEach(() => { vi.useFakeTimers(); resetPlaintextWarnings(); warn = vi.spyOn(console, 'warn').mockImplementation(() => {}) })
  afterEach(() => { vi.useRealTimers(); warn.mockRestore() })

  it('stays silent for encrypted values', () => {
    decrypt(encrypt('x'), 'Environment.gatewayToken')
    expect(warn).not.toHaveBeenCalled()
  })

  it('warns for real plaintext, names the field, never logs the value, and is rate-limited', () => {
    for (let i = 0; i < 50; i++) decrypt('super-secret-plain', 'Environment.kubeconfig')
    expect(warn).toHaveBeenCalledTimes(1)
    const msg = String(warn.mock.calls[0][0])
    expect(msg).toContain('Environment.kubeconfig')
    expect(msg).not.toContain('super-secret-plain')
    decrypt('other', 'ExternalModel.apiKey')            // different source: own budget
    expect(warn).toHaveBeenCalledTimes(2)
    vi.advanceTimersByTime(61_000)
    decrypt('super-secret-plain', 'Environment.kubeconfig')
    expect(warn).toHaveBeenCalledTimes(3)
    expect(String(warn.mock.calls[2][0])).toContain('49 similar suppressed')
  })
})
