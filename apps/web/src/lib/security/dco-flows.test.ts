import { describe, it, expect, beforeEach, vi } from 'vitest'
import { fakeDb } from './dco-fake-db.testutil'

const h = vi.hoisted(() => ({ db: null as any }))
vi.mock('@/lib/db', () => ({ get prisma() { return h.db.prisma } }))

import { classifyScope, foldTopN, getFlowSettings, ingestFlows, purgeFlowData, claimBatch, DEFAULT_CLUSTER_CIDRS, type FlowSettings } from './dco-flows'

const cfg = { clusterCidrs: DEFAULT_CLUSTER_CIDRS, vlans: [{ cidr: '192.0.2.0/24' }, { cidr: '198.51.100.0/24' }] }
const S: FlowSettings = { topN: 50, retention5mDays: 30, retention1hDays: 365, batchDedupHours: 24 }
const T = '2026-11-29T10:02:30Z'
const BUCKET = new Date('2026-11-29T10:00:00Z')
const rec = (o: Record<string, unknown> = {}) => ({ ts: T, src_ip: '192.0.2.50', dst_ip: '203.0.113.9', dst_port: 443, proto: 'tcp', bytes_out: 100, bytes_in: 10, packets: 2, flows: 1, ...o }) as any
let n = 0
const batch = (records: any[], exporter = '192.0.2.1', batch_id = `b${++n}`) => ({ type: 'flows' as const, batch_id, exporter, records })

beforeEach(() => { h.db = fakeDb() })

describe('classifyScope', () => {
  it('cluster for pod/service ends, wan for a public destination, intervlan across two VLANs, else lan', () => {
    expect(classifyScope('10.244.1.5', '10.96.0.10', cfg)).toBe('cluster')
    expect(classifyScope('10.244.1.5', '203.0.113.9', cfg)).toBe('wan')
    expect(classifyScope('192.0.2.50', '198.51.100.7', cfg)).toBe('intervlan')
    expect(classifyScope('192.0.2.50', '192.0.2.60', cfg)).toBe('lan')
    expect(classifyScope('192.0.2.50', '10.9.9.9', cfg)).toBe('lan') // private, but one end is in no known VLAN
    expect(classifyScope('192.0.2.50', '10.244.1.5', cfg)).toBe('lan') // LAN host to a pod: only one end is in the cluster
    expect(classifyScope('192.0.2.50', '2001:db8::1', cfg)).toBe('wan')
    expect(classifyScope('2001:db8::2', 'fd00::1', cfg)).toBe('wan') // a public source is WAN too
    expect(classifyScope('203.0.113.7', '192.168.1.10', cfg)).toBe('wan') // inbound port-forward: public source, private destination
    expect(classifyScope('fd00::2', 'fd00::1', cfg)).toBe('lan')
  })
})

describe('foldTopN', () => {
  const row = (dst: string, bytes: number, scope = 'wan') => ({ bucketStart: BUCKET, srcIp: '192.0.2.50', dstIp: dst, dstPort: 443, proto: 'tcp', scope, srcAssetId: null, srcWorkload: null, dstAssetId: 'x', dstName: dst, bytesOut: bytes, bytesIn: 1, packets: 1, flows: 1 })
  it('keeps the n largest, folds the rest into one other row per scope with the design values', () => {
    const out = foldTopN([row('a', 5), row('b', 50), row('c', 20), row('d', 9, 'lan'), row('e', 1)], 2)
    expect(out.filter(r => r.dstName !== 'other').map(r => r.dstIp).sort()).toEqual(['b', 'c'])
    const others = out.filter(r => r.dstName === 'other').sort((x, y) => x.scope.localeCompare(y.scope))
    expect(others.map(o => [o.scope, o.dstIp, o.dstPort, o.proto, o.dstAssetId, o.bytesOut, o.bytesIn, o.flows])).toEqual([['lan', '0.0.0.0', 0, 'any', null, 9, 1, 1], ['wan', '0.0.0.0', 0, 'any', null, 6, 2, 2]])
  })
  it('folds into an existing other row instead of adding a second', () => {
    const first = foldTopN([row('a', 5), row('b', 50)], 1)
    const out = foldTopN([...first, row('c', 3)], 1)
    expect(out.filter(r => r.dstName === 'other')).toHaveLength(1)
    expect(out.find(r => r.dstName === 'other')!.bytesOut).toBe(8)
  })
})

describe('ingestFlows', () => {
  const rows = () => h.db.t.flowRollup as any[]
  async function asset(key: string, kind: string, ip: string, extra: object = {}, first = new Date('2026-11-01T00:00:00Z'), validTo: Date | null = null) {
    const a = await h.db.prisma.asset.create({ data: { key, kind, name: key, ...extra } })
    await h.db.prisma.assetAddress.create({ data: { assetId: a.id, kind: 'ipv4', value: ip, source: 'unifi', firstSeen: first, lastSeen: first, validTo } })
    return a
  }

  it('sums records into one 5-minute row per key and attributes both ends', async () => {
    const nas = await asset('nas', 'nas', '192.0.2.50')
    await ingestFlows(batch([rec(), rec({ ts: '2026-11-29T10:04:59Z', bytes_out: 50, bytes_in: 5 }), rec({ ts: '2026-11-29T10:05:00Z' })]), S)
    expect(rows()).toHaveLength(2) // the 10:05 record opens the next bucket
    const r = rows().find(x => x.bucketStart.getTime() === BUCKET.getTime())
    expect(r).toMatchObject({ bucketSec: 300, srcAssetId: nas.id, srcWorkload: null, dstAssetId: null, scope: 'wan', exporter: '192.0.2.1', bytesOut: 150n, bytesIn: 15n, packets: 4n, flows: 2 })
  })

  it('merges a later batch into the same bucket and keeps the top N across batches', async () => {
    const s = { ...S, topN: 2 }
    await ingestFlows(batch([rec({ dst_ip: '203.0.113.1', bytes_out: 500 }), rec({ dst_ip: '203.0.113.2', bytes_out: 400 })]), s)
    await ingestFlows(batch([rec({ dst_ip: '203.0.113.3', bytes_out: 300 }), rec({ dst_ip: '203.0.113.1', bytes_out: 1 })]), s)
    expect(rows().map(r => r.dstIp).sort()).toEqual(['0.0.0.0', '203.0.113.1', '203.0.113.2'])
    expect(rows().find(r => r.dstName === 'other')).toMatchObject({ bytesOut: 300n, scope: 'wan', dstPort: 0, dstIp: '0.0.0.0' })
    expect(rows().find(r => r.dstIp === '203.0.113.1').bytesOut).toBe(501n)
  })

  it('never sums across exporters', async () => {
    await ingestFlows(batch([rec()], '192.0.2.1'), S)
    await ingestFlows(batch([rec()], '192.0.2.10'), S)
    expect(rows().map(r => [r.exporter, r.bytesOut]).sort()).toEqual([['192.0.2.1', 100n], ['192.0.2.10', 100n]])
  })

  it('attributes at flow time: a pod IP reused later does not take over an older flow, and a moved device IP keeps the old owner', async () => {
    const env = { environmentId: 'env-a' }
    const t = (s: string) => new Date(s)
    await h.db.prisma.securityConfig.create({ data: { key: 'dco.vlans', value: JSON.stringify([{ name: 'lan', cidr: '192.0.2.0/24', trust: 'trusted' }]) } })
    await h.db.prisma.workloadAddress.create({ data: { environmentId: 'env-a', podUid: 'p1', ip: '10.244.1.5', namespace: 'media', pod: 'web-1', ownerKind: 'ReplicaSet', ownerName: 'web-5d8f7c9b4', nodeAssetId: 'node-1', hostNetwork: false, validFrom: t('2026-11-29T09:00:00Z'), validTo: t('2026-11-29T10:30:00Z') } })
    await h.db.prisma.workloadAddress.create({ data: { environmentId: 'env-a', podUid: 'p2', ip: '10.244.1.5', namespace: 'batch', pod: 'job-9', ownerKind: 'Job', ownerName: 'job', nodeAssetId: 'node-1', hostNetwork: false, validFrom: t('2026-11-29T10:30:00Z'), validTo: null } })
    const old = await asset('old-owner', 'iot', '192.0.2.70', env, t('2026-11-01T00:00:00Z'), t('2026-11-29T10:20:00Z'))
    await asset('new-owner', 'iot', '192.0.2.70', env, t('2026-11-29T10:20:00Z'))
    await ingestFlows(batch([
      rec({ src_ip: '10.244.1.5', dst_ip: '192.0.2.70' }), // before the reuse: media/web → old-owner
      rec({ ts: '2026-11-29T10:40:00Z', src_ip: '10.244.1.5', dst_ip: '203.0.113.9' }), // after: batch/job
    ]), S)
    const early = rows().find(r => r.bucketStart.getTime() === BUCKET.getTime())
    expect(early).toMatchObject({ srcWorkload: 'media/web', srcAssetId: 'node-1', dstAssetId: old.id, dstName: 'old-owner', scope: 'lan' })
    expect(rows().find(r => r.srcWorkload === 'batch/job')).toBeTruthy()
  })

  it('runs in one transaction with an explicit timeout and claims the batch id inside it', async () => {
    await ingestFlows(batch([rec()], '192.0.2.1', 'dup'), S)
    expect(h.db.txOptions).toEqual([{ timeout: 60_000, maxWait: 15_000 }])
    expect(h.db.t.flowBatchSeen.map((r: any) => r.batchId)).toEqual(['dup'])
    expect(await ingestFlows(batch([rec()], '192.0.2.1', 'dup'), S)).toEqual({ records: 0, rows: 0, duplicate: true })
    expect(rows()[0].bytesOut).toBe(100n) // the replay added nothing
  })

  it('a failed ingest rolls the batch id claim back', async () => {
    h.db.prisma.flowRollup.findMany = async () => { throw new Error('db down') }
    await expect(ingestFlows(batch([rec()]), S)).rejects.toThrow('db down')
    expect(h.db.t.flowBatchSeen).toHaveLength(0)
  })

  it('does not rewrite unchanged rows and removes evicted ones', async () => {
    const s = { ...S, topN: 1 }
    await ingestFlows(batch([rec({ dst_ip: '203.0.113.1', bytes_out: 500 })]), s)
    const spy = vi.spyOn(h.db.prisma.flowRollup, 'upsert')
    await ingestFlows(batch([rec({ dst_ip: '203.0.113.2', bytes_out: 900 })]), s)
    expect(spy).not.toHaveBeenCalled() // .2 is new (createMany); .1 is evicted into other, never rewritten
    expect(rows().map(r => r.dstIp).sort()).toEqual(['0.0.0.0', '203.0.113.2'])
    expect(rows().find(r => r.dstName === 'other')!.bytesOut).toBe(500n)
  })

  it('does not attribute host-network pods as workloads', async () => {
    await h.db.prisma.workloadAddress.create({ data: { environmentId: 'env-a', podUid: 'p1', ip: '192.0.2.10', namespace: 'kube-system', pod: 'proxy', nodeAssetId: 'node-1', hostNetwork: true, validFrom: new Date('2026-11-01T00:00:00Z'), validTo: null } })
    await ingestFlows(batch([rec({ src_ip: '192.0.2.10' })]), S)
    expect(rows()[0].srcWorkload).toBeNull()
  })
})

describe('settings', () => {
  it('defaults are 50 / 30 d / 365 d / 24 h, an admin value takes effect on the next read, an invalid stored value falls back', async () => {
    expect(await getFlowSettings()).toEqual(S)
    await h.db.prisma.systemSetting.create({ data: { key: 'dco.flows.topN', value: 2 } })
    await h.db.prisma.systemSetting.create({ data: { key: 'dco.flows.retention5mDays', value: -4 } })
    expect(await getFlowSettings()).toEqual({ ...S, topN: 2 })
    // and the new value drives ingest without a restart
    await ingestFlows(batch([rec({ dst_ip: '203.0.113.1' }), rec({ dst_ip: '203.0.113.2' }), rec({ dst_ip: '203.0.113.3' })]), await getFlowSettings())
    expect(h.db.t.flowRollup).toHaveLength(3) // 2 kept + other
  })
  it('accepts a numeric string written through the generic settings API', async () => {
    await h.db.prisma.systemSetting.create({ data: { key: 'dco.flows.topN', value: '20' } })
    await h.db.prisma.systemSetting.create({ data: { key: 'dco.flows.batchDedupHours', value: 'abc' } })
    expect(await getFlowSettings()).toEqual({ ...S, topN: 20 })
  })
})

describe('claimBatch and purgeFlowData', () => {
  const now = new Date('2026-11-29T12:00:00Z')
  const h2 = (n: number) => new Date(now.getTime() - n * 3600_000)
  it('refuses a repeat inside the window and reclaims an expired row', async () => {
    expect(await claimBatch('x', 24, now)).toBe(true)
    expect(await claimBatch('x', 24, new Date(now.getTime() + 3600_000))).toBe(false)
    expect(await claimBatch('x', 24, new Date(now.getTime() + 25 * 3600_000))).toBe(true)
  })
  it('prunes 5-min rollups past 30 d, 1-hour past 365 d and batch ids past 24 h, using the configured windows', async () => {
    const day = 24 * 3600_000
    const add = (bucketSec: number, ageMs: number) => h.db.prisma.flowRollup.create({ data: { bucketStart: new Date(now.getTime() - ageMs), bucketSec, srcIp: 'a', dstIp: 'b', dstPort: 1, proto: 'tcp', scope: 'wan', exporter: 'e' } })
    await add(300, 31 * day); await add(300, 29 * day); await add(3600, 366 * day); await add(3600, 364 * day); await add(300, 100 * day)
    await h.db.prisma.flowBatchSeen.create({ data: { batchId: 'old', receivedAt: h2(25) } })
    await h.db.prisma.flowBatchSeen.create({ data: { batchId: 'new', receivedAt: h2(23) } })
    expect(await purgeFlowData(now)).toEqual({ rollups5m: 2, rollups1h: 1, batches: 1 })
    expect(h.db.t.flowRollup).toHaveLength(2)
    expect(h.db.t.flowBatchSeen.map((r: any) => r.batchId)).toEqual(['new'])
    // a shorter admin-set 5-min window prunes more on the next run
    await h.db.prisma.systemSetting.create({ data: { key: 'dco.flows.retention5mDays', value: 20 } })
    expect((await purgeFlowData(now)).rollups5m).toBe(1)
    expect(h.db.t.flowRollup).toHaveLength(1)
  })
})
