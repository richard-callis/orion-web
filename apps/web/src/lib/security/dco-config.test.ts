/** The UniFi credentials must be read from the very Vault URL they were written to. */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('@/lib/db', () => ({
  prisma: { systemSetting: { findUnique: vi.fn(async () => ({ value: 'enc:token' })) } },
}))
vi.mock('@/lib/encryption', () => ({ PREFIX: 'enc:', decrypt: () => 'vault-token' }))

import { readVaultSecret, updateVaultSecret } from '@/lib/vault'
import { UNIFI_VAULT_PATH } from './dco-config'

let store: Map<string, Record<string, string>>
let urls: string[]

beforeEach(() => {
  store = new Map(); urls = []
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
    urls.push(url)
    if (init.method === 'POST') { store.set(url, JSON.parse(String(init.body)).data); return new Response('{}', { status: 200 }) }
    const data = store.get(url)
    return data ? new Response(JSON.stringify({ data: { data, metadata: { version: 1 } } }), { status: 200 }) : new Response('{}', { status: 404 })
  }))
})
afterEach(() => vi.unstubAllGlobals())

describe('UNIFI_VAULT_PATH', () => {
  it('is written and read at the same Vault URL', async () => {
    await updateVaultSecret(UNIFI_VAULT_PATH, { username: 'viewer', password: 'pw' })
    const writeUrl = urls.at(-1)!
    urls = []
    expect(await readVaultSecret(UNIFI_VAULT_PATH)).toEqual({ username: 'viewer', password: 'pw' })
    expect(urls).toEqual([writeUrl])
    expect(writeUrl).toMatch(/\/v1\/secret\/data\/orion\/dco\/unifi$/)
  })
})
