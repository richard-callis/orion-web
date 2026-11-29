import { describe, it, expect, beforeEach, vi } from 'vitest'
import { fakeDb } from './dco-fake-db.testutil'

const h = vi.hoisted(() => ({ db: null as any, vault: vi.fn() }))
vi.mock('@/lib/db', () => ({ get prisma() { return h.db.prisma } }))
vi.mock('@/lib/vault', () => ({ readVaultSecret: h.vault }))

import { NextRequest } from 'next/server'
import { applyWindowEvent, bearerOk, parseWindowEvent, _resetWindowTokenForTests } from './dco-window'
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
})
