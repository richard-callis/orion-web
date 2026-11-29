import { describe, it, expect, beforeEach, vi } from 'vitest'
import { createHmac } from 'node:crypto'
import { NextRequest } from 'next/server'
import { fakeDb } from '@/lib/security/dco-fake-db.testutil'

const h = vi.hoisted(() => ({ db: null as any }))
vi.mock('@/lib/db', () => ({ get prisma() { return h.db.prisma } }))

import { POST } from './route'

const SECRET = 'test-flow-secret'
const sign = (payload: string, secret = SECRET) => `sha256=${createHmac('sha256', secret).update(payload).digest('hex')}`
const send = (batch: object, sig?: string) => {
  const payload = JSON.stringify(batch)
  const body = JSON.stringify({ sig: sig ?? sign(payload), payload })
  return POST(new NextRequest('http://x/api/monitoring/security/webhooks/dco', { method: 'POST', body, headers: { 'content-length': String(body.length) } }))
}
const rec = { ts: new Date().toISOString(), src_ip: '192.0.2.50', dst_ip: '203.0.113.9', dst_port: 443, proto: 'tcp', bytes_out: 10, bytes_in: 1 }
const flows = (batch_id: string, exporter: string) => ({ type: 'flows', batch_id, exporter, records: [rec] })
const health = (src: string) => h.db.t.sourceHealth.find((r: any) => r.source === src)

beforeEach(async () => {
  process.env.FLOW_WEBHOOK_SECRET = SECRET
  h.db = fakeDb()
  const { asset, assetAddress } = h.db.prisma
  const gw = await asset.create({ data: { key: 'gw', kind: 'network', name: 'gw' } })
  const node = await asset.create({ data: { key: 'n1', kind: 'k8s_node', name: 'n1', environmentId: 'env-a' } })
  const t = new Date('2026-11-01T00:00:00Z')
  await assetAddress.create({ data: { assetId: gw.id, kind: 'ipv4', value: '192.0.2.1', source: 'unifi', firstSeen: t, lastSeen: t } })
  await assetAddress.create({ data: { assetId: node.id, kind: 'ipv4', value: '192.0.2.10', source: 'k8s', firstSeen: t, lastSeen: t } })
})

describe('POST /webhooks/dco', () => {
  it('rejects a bad or missing HMAC with 401 and stores nothing', async () => {
    expect((await send(flows('a', '192.0.2.1'), sign('other'))).status).toBe(401)
    expect((await send(flows('a', '192.0.2.1'), 'sha256=00')).status).toBe(401)
    const payload = JSON.stringify(flows('a', '192.0.2.1'))
    const res = await POST(new NextRequest('http://x/dco', { method: 'POST', body: JSON.stringify({ payload }), headers: { 'content-length': '999' } }))
    expect(res.status).toBe(401)
    expect(h.db.t.flowRollup).toHaveLength(0)
    expect(h.db.t.flowBatchSeen).toHaveLength(0)
  })

  it('refuses everything when no secret is configured', async () => {
    delete process.env.FLOW_WEBHOOK_SECRET
    expect((await send(flows('a', '192.0.2.1'))).status).toBeGreaterThanOrEqual(403)
  })

  it('accepts a gateway batch, refreshes flows_edge and refuses the same batch_id as a replay', async () => {
    const res = await send(flows('b1', '192.0.2.1'))
    expect(res.status).toBe(200)
    expect(h.db.t.flowRollup).toHaveLength(1)
    expect(health('flows_edge')).toMatchObject({ staleAfterMs: 5 * 60_000 })
    const again = await send(flows('b1', '192.0.2.1'))
    expect(again.status).toBe(409)
    expect(h.db.t.flowRollup[0].bytesOut).toBe(10n) // not counted twice
  })

  it('a batch from a node exporter refreshes flows_cluster for its env and never flows_edge', async () => {
    expect((await send(flows('b2', '192.0.2.10'))).status).toBe(200)
    expect(health('flows_edge')).toBeUndefined()
    expect(h.db.t.environmentSourceHealth).toEqual([expect.objectContaining({ environmentId: 'env-a', source: 'flows_cluster' })])
    // a gateway that stays silent keeps its old timestamp while nodes keep sending
    const old = new Date('2026-11-29T00:00:00Z')
    h.db.t.sourceHealth.push({ source: 'flows_edge', lastSeenAt: old, staleAfterMs: 300000 })
    await send(flows('b3', '192.0.2.10'))
    expect(health('flows_edge').lastSeenAt).toBe(old)
  })

  it('refuses an unknown exporter without storing or refreshing anything', async () => {
    expect((await send(flows('b4', '203.0.113.200'))).status).toBe(403)
    expect(h.db.t.flowRollup).toHaveLength(0)
    expect(h.db.t.flowBatchSeen).toHaveLength(0)
    expect(h.db.t.sourceHealth).toHaveLength(0)
  })

  it('heartbeats update udm_ids/udm_fw (syslog) and dns (coredns) from the last-line time; goflow2 touches no flow health', async () => {
    const line = new Date(Date.now() - 90_000).toISOString()
    expect((await send({ type: 'heartbeat', batch_id: 'h1', input: 'syslog', last_line_at: line })).status).toBe(200)
    expect((await send({ type: 'heartbeat', batch_id: 'h2', input: 'coredns', last_line_at: line })).status).toBe(200)
    expect((await send({ type: 'heartbeat', batch_id: 'h3', input: 'goflow2', last_line_at: line })).status).toBe(200)
    expect(h.db.t.sourceHealth.map((r: any) => r.source).sort()).toEqual(['dns', 'udm_fw', 'udm_ids'])
    expect(health('udm_ids').lastSeenAt).toEqual(new Date(line))
    expect(health('dns').staleAfterMs).toBe(10 * 60_000)
    expect((await send({ type: 'heartbeat', batch_id: 'h4', input: 'syslog', last_line_at: null })).status).toBe(200)
    expect(health('udm_ids').lastSeenAt).toEqual(new Date(line)) // no line: no refresh
    expect((await send({ type: 'heartbeat', batch_id: 'h1', input: 'syslog', last_line_at: line })).status).toBe(409)
  })

  it('a changed dedup window applies on the next request, and a failed batch can be retried', async () => {
    await send(flows('w1', '192.0.2.1'))
    h.db.t.flowBatchSeen[0].receivedAt = new Date(Date.now() - 2 * 3600_000)
    expect((await send(flows('w1', '192.0.2.1'))).status).toBe(409) // inside the default 24 h
    await h.db.prisma.systemSetting.create({ data: { key: 'dco.flows.batchDedupHours', value: 1 } })
    expect((await send(flows('w1', '192.0.2.1'))).status).toBe(200) // now outside the 1 h window
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const orig = h.db.prisma.flowRollup.findMany
    h.db.prisma.flowRollup.findMany = async () => { throw new Error('db down') }
    expect((await send(flows('w2', '192.0.2.1'))).status).toBe(500)
    h.db.prisma.flowRollup.findMany = orig
    expect((await send(flows('w2', '192.0.2.1'))).status).toBe(200)
  })

  it('rejects a malformed batch with 400 naming the field, and accepts a numeric proto', async () => {
    expect((await send({ type: 'flows', batch_id: 'm', exporter: '192.0.2.1' })).status).toBe(400)
    const bad = await send({ type: 'flows', batch_id: 'm2', exporter: '192.0.2.1', records: [{ ...rec, ts: '2026-11-29T10:00:00' }] })
    expect(bad.status).toBe(400)
    expect((await bad.json()).error).toContain('records.0.ts')
    expect((await send({ type: 'flows', batch_id: 'm3', exporter: '192.0.2.1', records: [{ ...rec, proto: 6 }] })).status).toBe(200)
    expect(h.db.t.flowRollup[0].proto).toBe('6')
  })

  it('a non-string payload or sig is a 401, not a crash', async () => {
    const post = (env: object) => { const body = JSON.stringify(env); return POST(new NextRequest('http://x/dco', { method: 'POST', body, headers: { 'content-length': String(body.length) } })) }
    expect((await post({ payload: {}, sig: 'x' })).status).toBe(401)
    expect((await post({ payload: JSON.stringify(flows('a', '192.0.2.1')), sig: 5 })).status).toBe(401)
  })

  it('an empty batch does not refresh flow health', async () => {
    expect((await send({ type: 'flows', batch_id: 'e1', exporter: '192.0.2.1', records: [] })).status).toBe(200)
    expect(health('flows_edge')).toBeUndefined()
  })

  it('a health-update failure after the rollup commits is not retried into a double count', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    h.db.prisma.sourceHealth.upsert = async () => { throw new Error('db blip') }
    expect((await send(flows('c1', '192.0.2.1'))).status).toBe(200)
    expect((await send(flows('c1', '192.0.2.1'))).status).toBe(409)
    expect(h.db.t.flowRollup[0].bytesOut).toBe(10n)
  })

  it('an unknown exporter 403 names the address', async () => {
    expect((await (await send(flows('u1', '203.0.113.200'))).json()).error).toContain('203.0.113.200')
  })
})
