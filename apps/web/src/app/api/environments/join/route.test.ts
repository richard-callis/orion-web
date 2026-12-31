/** Who gets an environment's gateway token from a join token, and who may change the environment. */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createHash } from 'crypto'

const m = vi.hoisted(() => ({
  token: vi.fn(), env: vi.fn(), consume: vi.fn(), update: vi.fn(), audit: vi.fn(), revoke: vi.fn(),
}))
vi.mock('@/lib/db', () => {
  const tables = {
    environmentJoinToken: { findUnique: m.token, updateMany: m.consume },
    environment: { findUnique: m.env, update: m.update },
  }
  return { prisma: { ...tables, $transaction: (run: (tx: typeof tables) => unknown) => run(tables) } }
})
vi.mock('@/lib/audit', () => ({ logAudit: m.audit }))
vi.mock('@/lib/ssrf-guard', () => ({ isPrivateUrl: vi.fn(async () => false) }))
vi.mock('@/lib/environment-git-credentials', () => ({ revokeEnvironmentGitCredential: m.revoke }))
vi.mock('@/lib/bootstrap/argocd-install', () => ({ refreshArgoCDRepo: vi.fn() }))

import { POST } from './route'

const env = { id: 'env-1', name: 'lab', type: 'cluster', status: 'connected', gatewayUrl: null, gatewayToken: 'secret-gateway-token' }
const fingerprint = createHash('sha256').update('machine-a').digest('hex')
const unused = { id: 't', environmentId: 'env-1', environment: env, usedAt: null, fingerprint: null, expiresAt: new Date(Date.now() + 1e6) }
const used = { ...unused, usedAt: new Date(), fingerprint }

async function join(body: object) {
  const res = await POST(new Request('http://x', {
    method: 'POST',
    body: JSON.stringify({ joinToken: 'join-tok', gatewayUrl: 'http://gateway.example.com', ...body }),
  }) as never)
  return { status: res.status, text: await res.text() }
}

/** A refusal returns no credential and leaves the environment and audit log alone. */
function expectRefused(text: string) {
  expect(text).not.toContain(env.gatewayToken)
  expect(text).not.toContain('mcga_')
  expect(m.update).not.toHaveBeenCalled()
  expect(m.audit).not.toHaveBeenCalled()
  expect(m.revoke).not.toHaveBeenCalled()
}

let warn: ReturnType<typeof vi.spyOn>
beforeEach(() => {
  vi.resetAllMocks()
  m.env.mockResolvedValue(env)
  m.consume.mockResolvedValue({ count: 1 })
  m.update.mockResolvedValue(env)
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'log').mockImplementation(() => {})
})
afterEach(() => vi.restoreAllMocks())

describe('used token with no recorded fingerprint', () => {
  it.each([{}, { machineId: '' }, { machineId: 'machine-a' }])('refuses %o', async body => {
    m.token.mockResolvedValue({ ...used, fingerprint: null })
    const res = await join(body)
    expect(res.status).toBe(401)
    expect(res.text).toContain('Generate a new join token')
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('"lab"'))
    expect(JSON.stringify(warn.mock.calls)).not.toContain('join-tok')
    expectRefused(res.text)
  })
  it('says to generate a new token when the environment has no gateway token', async () => {
    m.token.mockResolvedValue({ ...used, fingerprint: null })
    m.env.mockResolvedValue({ ...env, gatewayToken: null })
    const res = await join({ machineId: 'machine-a' })
    expect(res.status).toBe(401)
    expect(res.text).toContain('Generate a new join token')
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('"lab"'))
    expectRefused(res.text)
  })
})

describe('used token with a fingerprint', () => {
  beforeEach(() => { m.token.mockResolvedValue(used) })

  it('returns the credentials to the same machine', async () => {
    const res = await join({ machineId: 'machine-a' })
    expect(res.status).toBe(200)
    expect(JSON.parse(res.text).apiToken).toBe(env.gatewayToken)
    expect(m.update).toHaveBeenCalledOnce()
    expect(m.update.mock.calls[0][0].data).not.toHaveProperty('gatewayToken')
    expect(m.audit).toHaveBeenCalledOnce()
  })
  it('does not hide an error status', async () => {
    m.env.mockResolvedValue({ ...env, status: 'error' })
    expect((await join({ machineId: 'machine-a' })).status).toBe(200)
    expect(m.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: 'error' }) }))
  })
  it.each([{}, { machineId: '' }, { machineId: 'machine-b' }])('refuses %o', async body => {
    const res = await join(body)
    expect(res.status).toBe(401)
    expectRefused(res.text)
  })
})

describe('first join', () => {
  beforeEach(() => { m.token.mockResolvedValue(unused) })

  it.each([{}, { machineId: '' }])('refuses %o without consuming the token', async body => {
    const res = await join(body)
    expect(res.status).toBe(400)
    expect(m.consume).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('"lab"'))
    expect(JSON.stringify(warn.mock.calls)).not.toContain('join-tok')
    expectRefused(res.text)
  })
  it('records the fingerprint and returns a new token', async () => {
    const res = await join({ machineId: 'machine-a' })
    expect(res.status).toBe(200)
    expect(m.consume).toHaveBeenCalledWith({ where: { id: 't', usedAt: null }, data: { usedAt: expect.any(Date), fingerprint } })
    expect(JSON.parse(res.text).apiToken).toBe(m.update.mock.calls[0][0].data.gatewayToken)
    expect(m.audit).toHaveBeenCalledOnce()
  })
  it('writes nothing for a request that loses the race for the token', async () => {
    m.consume.mockResolvedValue({ count: 0 })
    const res = await join({ machineId: 'machine-b' })
    expect(res.status).toBe(409)
    expectRefused(res.text)
  })
})
