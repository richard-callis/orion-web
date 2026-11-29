import { describe, it, expect, beforeEach, vi } from 'vitest'
import { fakeDb } from './dco-fake-db.testutil'

const h = vi.hoisted(() => ({ db: null as any, vault: vi.fn() }))
vi.mock('@/lib/db', () => ({ get prisma() { return h.db.prisma } }))
vi.mock('@/lib/vault', () => ({ readVaultSecret: h.vault }))

import { NextRequest } from 'next/server'
import { applyWindowEvent, bearerOk, parseWindowEvent, windowToken, _resetWindowTokenForTests } from './dco-window'
import { POST } from '@/app/api/monitoring/security/webhooks/power-window/route'

const T0 = new Date('2026-11-28T10:00:00Z')
const at = (min: number) => new Date(T0.getTime() + min * 60_000)
const runs = () => h.db.t.powerWindowRun
const call = (_b: object, ev: 'open' | 'heartbeat' | 'close', min: number, extra: object = {}) => applyWindowEvent({ event: ev, window: 'nas-backup', ...extra }, at(min))
beforeEach(async () => {
  h.db = fakeDb(); h.vault.mockReset(); _resetWindowTokenForTests()
  const a = await h.db.prisma.asset.create({ data: { key: 'k', kind: 'nas', name: 'nas' } })
  await h.db.prisma.powerWindow.create({ data: { id: 'w1', assetId: a.id, name: 'nas-backup', ownerRef: 'x', maxDurationMin: 60, graceMin: 30, heartbeatEveryMin: 5 } })
})

describe('window events', () => {
  it('open creates a run, heartbeat refreshes it, close ends it; the window is found by id or name', async () => {
    const o = await call({}, 'open', 0, { expectedOffAt: at(90).toISOString() })
    expect(o).toMatchObject({ status: 200, body: { ok: true } })
    expect(runs()[0]).toMatchObject({ windowId: 'w1', status: 'open', openedAt: at(0), lastHeartbeatAt: at(0), expectedOffAt: at(90) })
    await applyWindowEvent({ event: 'heartbeat', window: 'w1' }, at(5))
    expect(runs()[0].lastHeartbeatAt).toEqual(at(5))
    await call({}, 'close', 20, { reason: 'host shut down' })
    expect(runs()[0]).toMatchObject({ status: 'closed', closedAt: at(20), detail: { closeReason: 'host shut down' } })
  })

  it('a new open closes a run that was never closed; heartbeat/close with nothing open and an unknown window are 404', async () => {
    await call({}, 'open', 0); await call({}, 'open', 100)
    expect(runs().map((r: any) => r.status)).toEqual(['closed', 'open'])
    expect(runs()[0].detail).toEqual({ closeReason: 'superseded' })
    await call({}, 'close', 110)
    expect((await call({}, 'heartbeat', 111)).status).toBe(404)
    expect((await applyWindowEvent({ event: 'open', window: 'nope' }, at(0))).status).toBe(404)
  })

  it('parseWindowEvent rejects bad input', () => {
    expect(parseWindowEvent({ event: 'open', window: 'w' })).toMatchObject({ event: 'open' })
    for (const bad of [null, {}, { event: 'x', window: 'w' }, { event: 'open' }, { event: 'open', window: 'w', expectedOffAt: 'soon' }, { event: 'close', window: 'w', reason: 'x'.repeat(201) }]) expect(typeof parseWindowEvent(bad)).toBe('string')
  })

  it('expectedOffAt must be a strict ISO-8601 timestamp with a time zone: Date.parse leniency is refused', () => {
    const ok = (expectedOffAt: unknown) => typeof parseWindowEvent({ event: 'open', window: 'w', expectedOffAt }) !== 'string'
    for (const good of ['2026-11-28T06:00:00Z', '2026-11-28T06:00Z', '2026-11-28T06:00:00.123+01:00', '2028-02-29T00:00:00-05:30']) expect(ok(good)).toBe(true)
    for (const bad of ['Nov 28 2026', '1', '2026', '2026-11-28', '2026-11-28T06:00:00', '2026-11-28 06:00:00Z', '2026-02-31T06:00:00Z', '2026-13-01T06:00:00Z', '2026-11-28T25:00:00Z', 'Sat, 28 Nov 2026 06:00:00 GMT', '2026-11-28T06:00:00Z\n', 20261128, null, '']) expect(ok(bad)).toBe(false)
  })

  it('bearerOk accepts only the exact token', () => {
    expect(bearerOk('Bearer s3cret', 's3cret')).toBe(true)
    for (const [hdr, tok] of [['Bearer s3cre', 's3cret'], ['Bearer s3cret!', 's3cret'], ['s3cret', 's3cret'], [null, 's3cret'], ['Bearer x', '']] as const) expect(bearerOk(hdr, tok)).toBe(false)
  })
})

describe('POST /webhooks/power-window', () => {
  const req = (headers: Record<string, string>, body: unknown = { event: 'open', window: 'nas-backup' }) =>
    new NextRequest('http://localhost/api/monitoring/security/webhooks/power-window', { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) })

  it('401 without a token or with a wrong one, and nothing is written', async () => {
    h.vault.mockResolvedValue({ token: 'right' })
    expect((await POST(req({}))).status).toBe(401)
    expect((await POST(req({ authorization: 'Bearer wrong' }))).status).toBe(401)
    expect(runs()).toEqual([])
  })

  it('401 while no token is configured in Vault; 503 when Vault is down', async () => {
    h.vault.mockResolvedValue(null)
    expect((await POST(req({ authorization: 'Bearer anything' }))).status).toBe(401)
    _resetWindowTokenForTests(); h.vault.mockRejectedValue(new Error('sealed'))
    expect((await POST(req({ authorization: 'Bearer anything' }))).status).toBe(503)
  })

  it('the right token opens a run; a bad body is 400', async () => {
    h.vault.mockResolvedValue({ token: 'right' })
    const ok = await POST(req({ authorization: 'Bearer right' }))
    expect(ok.status).toBe(200)
    expect(await ok.json()).toMatchObject({ ok: true })
    expect(runs()).toHaveLength(1)
    expect((await POST(req({ authorization: 'Bearer right' }, { event: 'nope', window: 'w' }))).status).toBe(400)
  })

  it('heartbeat and close go through the route and update the open run', async () => {
    h.vault.mockResolvedValue({ token: 'right' })
    const auth = { authorization: 'Bearer right' }
    await POST(req(auth))
    expect((await POST(req(auth, { event: 'heartbeat', window: 'nas-backup' }))).status).toBe(200)
    expect(runs()).toHaveLength(1)
    expect((await POST(req(auth, { event: 'close', window: 'nas-backup', reason: 'nas off' }))).status).toBe(200)
    expect(runs()[0]).toMatchObject({ status: 'closed', detail: { closeReason: 'nas off' } })
    expect((await POST(req(auth, { event: 'close', window: 'nas-backup' }))).status).toBe(404)
  })

  it('413 over the body limit and, in production, 411 without Content-Length; malformed JSON is 400', async () => {
    h.vault.mockResolvedValue({ token: 'right' })
    const auth = { authorization: 'Bearer right' }
    expect((await POST(req({ ...auth, 'content-length': '99999999' }))).status).toBe(413)
    vi.stubEnv('NODE_ENV', 'production')
    try { expect((await POST(req(auth))).status).toBe(411) } finally { vi.unstubAllEnvs() }
    const bad = new NextRequest('http://localhost/api/monitoring/security/webhooks/power-window', { method: 'POST', headers: { authorization: 'Bearer right' }, body: '{nope' })
    expect((await POST(bad)).status).toBe(400)
    expect(runs()).toEqual([])
  })

  it('a Vault failure is cached briefly: the next unauthenticated requests do not call Vault again, and it recovers after 10 s', async () => {
    h.vault.mockRejectedValue(new Error('sealed'))
    expect((await POST(req({}))).status).toBe(503)
    expect((await POST(req({}))).status).toBe(503)
    expect(h.vault).toHaveBeenCalledTimes(1)
    h.vault.mockResolvedValue({ token: 'right' })
    expect((await windowToken(Date.now() + 11_000))).toBe('right')
  })
})

describe('window lookup', () => {
  it('a window id wins over a name; a name shared by two windows is 409', async () => {
    const other = await h.db.prisma.asset.create({ data: { key: 'k2', kind: 'nas', name: 'nas2' } })
    await h.db.prisma.powerWindow.create({ data: { id: 'w2', assetId: other.id, name: 'nas-backup', ownerRef: 'x', maxDurationMin: 60, graceMin: 30, heartbeatEveryMin: 5 } })
    expect(await applyWindowEvent({ event: 'open', window: 'nas-backup' }, at(0))).toMatchObject({ status: 409, body: { error: 'ambiguous window name' } })
    expect(runs()).toEqual([])
    expect((await applyWindowEvent({ event: 'open', window: 'w2' }, at(0))).status).toBe(200)
    expect(runs()[0].windowId).toBe('w2')
  })
})
