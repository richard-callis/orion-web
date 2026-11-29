import { describe, it, expect, beforeEach, vi } from 'vitest'
import { fakeDb } from './dco-fake-db.testutil'

const h = vi.hoisted(() => ({ db: null as any }))
vi.mock('@/lib/db', () => ({ get prisma() { return h.db.prisma } }))

import { parseSnapshot, syncK8s, type K8sSnapshot } from './dco-k8s'
import { syncUnifi } from './dco-inventory'
import { observe } from './dco-power'

const T0 = new Date('2026-11-28T10:00:00Z')
const at = (min: number) => new Date(T0.getTime() + min * 60_000)
const ENV = 'env1'
const node = (name: string, ...ips: string[]) => ({ name, internalIPs: ips, ready: 'True' })
const pod = (uid: string, name: string, ips: string[], over: Record<string, unknown> = {}) =>
  ({ uid, namespace: 'apps', name, ownerKind: 'ReplicaSet', ownerName: `${name}-rs`, node: 'n1', podIPs: ips, hostNetwork: false, ...over })
const snap = (nodes: K8sSnapshot['nodes'], pods: K8sSnapshot['pods'] = []): K8sSnapshot => ({ nodes, pods })
const events = (type?: string) => h.db.t.securityEvent.filter((e: any) => !type || e.type === type)
const rows = () => h.db.t.workloadAddress
const open = (ip: string) => rows().filter((r: any) => r.ip === ip && !r.validTo)

beforeEach(() => { h.db = fakeDb() })

describe('k8s nodes', () => {
  it('maps a node to a k8s:<env>/<name> asset (always_on), a k8s_node alias and an IP binding; the first sync has no events', async () => {
    await syncK8s(ENV, snap([node('n1', '10.0.0.11')]), at(0))
    const a = h.db.t.asset
    expect(a).toHaveLength(1)
    expect(a[0]).toMatchObject({ key: `k8s:${ENV}/n1`, kind: 'k8s_node', environmentId: ENV, k8sNodeName: 'n1', primaryIp: '10.0.0.11', expectedPower: 'always_on' })
    expect(h.db.t.assetAddress.map((x: any) => [x.kind, x.value, x.source])).toEqual([['k8s_node', `${ENV}/n1`, 'k8s'], ['ipv4', '10.0.0.11', 'k8s']])
    expect(events()).toEqual([])
  })

  it('a later node emits dco.asset.new once, with no node name in the title; a re-sync adds nothing', async () => {
    await syncK8s(ENV, snap([node('n1', '10.0.0.11')]), at(0))
    for (const m of [1, 2]) await syncK8s(ENV, snap([node('n1', '10.0.0.11'), node('port-scan-node', '10.0.0.12')]), at(m))
    expect(events('dco.asset.new')).toHaveLength(1)
    expect(events('dco.asset.new')[0]).toMatchObject({ title: 'New Kubernetes node', severity: 50, environmentId: ENV, dedupKey: `dco.asset.new:k8s:${ENV}/port-scan-node` })
    expect(h.db.t.asset).toHaveLength(2)
  })

  it('identity upgrade: a node first seen as a UniFi client becomes the k8s node, with no second asset', async () => {
    await syncUnifi({ clients: [{ mac: 'aa:bb:cc:00:00:11', ip: '10.0.0.11', hostname: 'n1' }], users: [], devices: [], networks: [] }, [], new Set(), at(0))
    const before = h.db.t.asset[0].id
    await syncK8s(ENV, snap([node('n1', '10.0.0.11')]), at(1))
    expect(h.db.t.asset).toHaveLength(1)
    expect(h.db.t.asset[0]).toMatchObject({ id: before, key: 'mac:aa:bb:cc:00:00:11', kind: 'k8s_node', environmentId: ENV, expectedPower: 'always_on', name: 'n1' })
    await syncK8s(ENV, snap([node('n1', '10.0.0.11')]), at(2))
    expect(h.db.t.asset).toHaveLength(1) // found through the alias from now on
  })

  it('a node first seen as a UniFi client has its current IP re-sourced to k8s; a random MAC taking its old IP within minutes is still flagged (sev 20)', async () => {
    const iot = [{ name: 'iot', cidr: '10.0.20.0/24', trust: 'iot' as const }]
    const client = { mac: 'aa:bb:cc:00:00:11', ip: '10.0.20.9', hostname: 'n1' }
    await syncUnifi({ clients: [client], users: [], devices: [], networks: [] }, iot, new Set(), at(0))
    await syncK8s(ENV, snap([node('n1', '10.0.20.9')]), at(1))
    expect(h.db.t.assetAddress.find((x: any) => x.kind === 'ipv4' && x.value === '10.0.20.9').source).toBe('k8s')
    await syncK8s(ENV, snap([node('n1', '10.0.20.10')]), at(2)) // the node moves; UniFi has not reported it yet
    await syncUnifi({ clients: [{ ...client, ip: '10.0.20.10' }, { mac: 'da:bb:cc:00:00:09', ip: '10.0.20.9' }], users: [], devices: [], networks: [] }, iot, new Set(), at(3))
    expect(events('dco.asset.new').map((e: any) => e.severity)).toEqual([20])
  })

  it('an upgraded node whose MAC is locally administered keeps exempting while it is in snapshots, so it is not flagged random', async () => {
    const uni = (m: number) => syncUnifi({ clients: [{ mac: '52:54:00:00:00:11', ip: '10.0.0.11' }], users: [], devices: [], networks: [] }, [{ name: 'iot', cidr: '10.0.0.0/24', trust: 'iot' }], new Set(), at(m))
    await uni(0)
    await syncK8s(ENV, snap([node('n1', '10.0.0.11')]), at(1))
    await uni(2)
    expect(h.db.t.asset.find((a: any) => a.key === 'mac:52:54:00:00:00:11')).toMatchObject({ kind: 'k8s_node', macRandomised: false })
  })

  it('a node whose second NIC was seen as its own client is merged into the node', async () => {
    await syncUnifi({ clients: [{ mac: 'aa:bb:cc:00:00:11', ip: '10.0.0.11' }, { mac: 'aa:bb:cc:00:00:12', ip: '10.0.1.11' }], users: [], devices: [], networks: [] }, [], new Set(), at(0))
    await syncK8s(ENV, snap([node('n1', '10.0.0.11', '10.0.1.11')]), at(1))
    const merged = h.db.t.asset.filter((a: any) => a.mergedIntoId)
    expect(merged).toHaveLength(1)
    expect(merged[0].mergedIntoId).toBe(h.db.t.asset.find((a: any) => a.kind === 'k8s_node').id)
  })

  it('a changed node IP emits ip_changed once and closes the old binding; a reordered NIC list does not', async () => {
    await syncK8s(ENV, snap([node('n1', '10.0.0.11', '10.0.1.11')]), at(0))
    await syncK8s(ENV, snap([node('n1', '10.0.1.11', '10.0.0.11')]), at(1))
    expect(events('dco.asset.ip_changed')).toEqual([])
    await syncK8s(ENV, snap([node('n1', '10.0.0.99')]), at(2))
    await syncK8s(ENV, snap([node('n1', '10.0.0.99')]), at(3))
    expect(events('dco.asset.ip_changed')).toHaveLength(1)
    expect(h.db.t.assetAddress.filter((x: any) => x.kind === 'ipv4' && !x.validTo).map((x: any) => x.value)).toEqual(['10.0.0.99'])
  })
})

describe('k8s node bindings', () => {
  it('a primaryIp the UniFi sync set to the node\'s second InternalIP is kept by later k8s syncs, with no ip_changed', async () => {
    const n = snap([node('n1', '10.0.0.11', '10.0.1.11')])
    await syncK8s(ENV, n, at(0))
    const nodeAsset = h.db.t.asset.find((a: any) => a.kind === 'k8s_node')
    nodeAsset.primaryIp = '10.0.1.11' // what the UniFi sync writes when the node's client IP is its second NIC
    for (const m of [1, 2]) await syncK8s(ENV, n, at(m))
    expect(nodeAsset.primaryIp).toBe('10.0.1.11')
    expect(events('dco.asset.ip_changed')).toEqual([])
  })

  it('a node that leaves the snapshot has its IP bindings closed and keeps its alias; it reopens when the node comes back', async () => {
    await syncK8s(ENV, snap([node('n1', '10.0.0.11'), node('n2', '10.0.0.12')]), at(0))
    await syncK8s(ENV, snap([node('n1', '10.0.0.11')]), at(1))
    const openOf = (name: string) => h.db.t.assetAddress.filter((x: any) => !x.validTo && (x.value === name || x.value === `${ENV}/${name}`))
    expect(openOf('10.0.0.12')).toEqual([])
    expect(openOf('n2')).toHaveLength(1)
    expect(openOf('10.0.0.11')).toHaveLength(1)
    expect(openOf('n1')).toHaveLength(1)
    await syncK8s(ENV, snap([node('n1', '10.0.0.11'), node('n2', '10.0.0.12')]), at(2))
    expect(openOf('10.0.0.12')).toHaveLength(1)
    expect(h.db.t.asset).toHaveLength(2)
  })

  it('an upgraded node that leaves and rejoins is still found: no duplicate asset, one open IP row, no new event', async () => {
    const uni = (m: number) => syncUnifi({ clients: [{ mac: 'aa:bb:cc:00:00:12', ip: '10.0.0.11', hostname: 'n1' }], users: [], devices: [], networks: [] }, [], new Set(), at(m))
    await uni(0)
    const both = snap([node('n1', '10.0.0.11'), node('n2', '10.0.0.12')])
    await syncK8s(ENV, both, at(1))
    await syncK8s(ENV, snap([node('n2', '10.0.0.12')]), at(2))
    await syncK8s(ENV, both, at(3))
    for (const m of [4, 6]) { await uni(m); await syncK8s(ENV, both, at(m + 1)) }
    expect(h.db.t.asset).toHaveLength(2)
    expect(h.db.t.asset.find((a: any) => a.k8sNodeName === 'n1').key).toBe('mac:aa:bb:cc:00:00:12')
    expect(h.db.t.assetAddress.filter((x: any) => x.kind === 'ipv4' && x.value === '10.0.0.11' && !x.validTo)).toHaveLength(1)
    expect(events('dco.asset.new')).toEqual([])
  })
})

describe('k8s pods', () => {
  it('writes a WorkloadAddress per pod IP with owner and node asset; hostNetwork pods carry the node IP and the flag', async () => {
    await syncK8s(ENV, snap([node('n1', '10.0.0.11')], [pod('u1', 'web', ['10.244.0.5', 'fd00::5']), pod('u2', 'proxy', ['10.0.0.11'], { hostNetwork: true }), pod('u3', 'pending', [])]), at(0))
    const nodeId = h.db.t.asset[0].id
    expect(rows()).toHaveLength(3)
    expect(open('10.244.0.5')[0]).toMatchObject({ environmentId: ENV, podUid: 'u1', namespace: 'apps', pod: 'web', ownerKind: 'ReplicaSet', ownerName: 'web-rs', nodeAssetId: nodeId, hostNetwork: false, validFrom: at(0) })
    expect(open('10.0.0.11')[0]).toMatchObject({ podUid: 'u2', hostNetwork: true, nodeAssetId: nodeId })
  })

  it('IP reuse: when another pod takes the IP, the old pod row is closed at that poll and exactly one row is open', async () => {
    const n = [node('n1', '10.0.0.11')]
    await syncK8s(ENV, snap(n, [pod('u1', 'old', ['10.244.0.5'])]), at(0))
    await syncK8s(ENV, snap(n, [pod('u1', 'old', ['10.244.0.5'])]), at(1))
    await syncK8s(ENV, snap(n, [pod('u2', 'new', ['10.244.0.5'])]), at(2))
    await syncK8s(ENV, snap(n, [pod('u3', 'newer', ['10.244.0.5'])]), at(3))
    const byUid = Object.fromEntries(rows().map((r: any) => [r.podUid, r]))
    expect(byUid.u1).toMatchObject({ validFrom: at(0), validTo: at(2) })
    expect(byUid.u2).toMatchObject({ validFrom: at(2), validTo: at(3) })
    expect(byUid.u3).toMatchObject({ validFrom: at(3), validTo: null })
    expect(open('10.244.0.5')).toHaveLength(1)
    expect(rows()).toHaveLength(3)
  })

  it('a pod that reappears with the same IP reopens its row instead of failing the unique key', async () => {
    const n = [node('n1', '10.0.0.11')]
    await syncK8s(ENV, snap(n, [pod('u1', 'web', ['10.244.0.5'])]), at(0))
    await syncK8s(ENV, snap(n, []), at(1))
    expect(open('10.244.0.5')).toHaveLength(0)
    await syncK8s(ENV, snap(n, [pod('u1', 'web', ['10.244.0.5'])]), at(2))
    expect(rows()).toHaveLength(1)
    expect(open('10.244.0.5')).toHaveLength(1)
  })

  it('a snapshot with no nodes changes nothing: it does not close pod IPs or baseline', async () => {
    await syncK8s(ENV, snap([node('n1', '10.0.0.11')], [pod('u1', 'web', ['10.244.0.5'])]), at(0))
    await syncK8s(ENV, snap([], []), at(1))
    expect(open('10.244.0.5')).toHaveLength(1)
  })

  it('other environments are independent', async () => {
    await syncK8s(ENV, snap([node('n1', '10.0.0.11')], [pod('u1', 'web', ['10.244.0.5'])]), at(0))
    await syncK8s('env2', snap([node('n1', '10.9.0.11')], []), at(1))
    expect(open('10.244.0.5')).toHaveLength(1)
    expect(h.db.t.asset.map((a: any) => a.key).sort()).toEqual([`k8s:${ENV}/n1`, 'k8s:env2/n1'])
  })
})

describe('event titles carry no kubelet-controlled string', () => {
  it('a node InternalIP containing "scan" (or an IPv6 zone id) cannot change the ip_changed title; the raw value stays in rawEvent', async () => {
    await syncK8s(ENV, snap([node('n1', '10.0.0.11')]), at(0))
    for (const hostile of ['10.0.0.9 port_scan', 'fe80::1%scan', 'scan']) {
      await syncK8s(ENV, snap([node('n1', hostile)]), at(1))
      const e = events('dco.asset.ip_changed').find((x: any) => x.rawEvent.src_ip === hostile)
      expect(e.title).toBe('Kubernetes node IP changed: 10.0.0.11 → unknown address')
      expect(e.title).not.toMatch(/scan/)
      expect(e.rawEvent).toMatchObject({ src_ip: hostile, previousIp: '10.0.0.11' })
      await syncK8s(ENV, snap([node('n1', '10.0.0.11')]), at(2))
    }
    await syncK8s(ENV, snap([node('n1', '10.0.0.99')]), at(3))
    expect(events('dco.asset.ip_changed').find((x: any) => x.rawEvent.src_ip === '10.0.0.99').title).toBe('Kubernetes node IP changed: 10.0.0.11 → 10.0.0.99')
  })
})

describe('parseSnapshot', () => {
  it('accepts the gateway shape and rejects anything else', () => {
    expect(parseSnapshot('{"nodes":[],"pods":[],"longhorn":{"ok":true}}').nodes).toEqual([])
    expect(() => parseSnapshot('{"nodes":1}')).toThrow(/unexpected shape/)
    expect(() => parseSnapshot('not json')).toThrow()
    expect(() => parseSnapshot('null')).toThrow(/unexpected shape/)
  })
})

describe('k8s node readiness feeds the host state machine', () => {
  const nodeAsset = () => h.db.t.asset.find((a: any) => a.kind === 'k8s_node')
  const notReady = (min: number) => syncK8s(ENV, snap([{ ...node('n1', '10.0.0.11'), ready: 'False' }]), at(min))

  it('a node NotReady for 3 consecutive syncs raises one dco.host.down; Ready again retitles it as recovered', async () => {
    await syncK8s(ENV, snap([node('n1', '10.0.0.11')]), at(0))
    await notReady(1); await notReady(2)
    expect(events('dco.host.down')).toEqual([])
    await notReady(3); await notReady(4)
    expect(events('dco.host.down')).toHaveLength(1)
    expect(events('dco.host.down')[0]).toMatchObject({ title: 'Host down', severity: 60, environmentId: ENV })
    expect(nodeAsset().state).toBe('down')
    await syncK8s(ENV, snap([node('n1', '10.0.0.11')]), at(10))
    expect(events('dco.host.down')).toHaveLength(1)
    expect(events('dco.host.down')[0].title).toMatch(/^Host down \(recovered after/)
    expect(nodeAsset().state).toBe('up')
  })

  it('a node with a failing probe that is also NotReady still gives one event', async () => {
    await syncK8s(ENV, snap([node('n1', '10.0.0.11')]), at(0))
    for (const m of [1, 2, 3, 4]) {
      await observe({ ...nodeAsset() }, { reachable: false, power: null }, at(m)) // the power probe
      await notReady(m)
    }
    expect(events('dco.host.down')).toHaveLength(1)
  })
})
