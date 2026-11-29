import { describe, it, expect, beforeEach, vi } from 'vitest'
import { fakeDb } from './dco-fake-db.testutil'

const h = vi.hoisted(() => ({ db: null as any }))
vi.mock('@/lib/db', () => ({ get prisma() { return h.db.prisma } }))

import { inCidr, syncUnifi, type Vlan } from './dco-inventory'
import type { UnifiData } from './dco-unifi'

const T0 = new Date('2026-11-28T10:00:00Z')
const at = (min: number) => new Date(T0.getTime() + min * 60_000)
const data = (clients: UnifiData['clients'], extra: Partial<UnifiData> = {}): UnifiData => ({ clients, users: [], devices: [], networks: [], ...extra })
const A = 'aa:bb:cc:00:00:01', B = 'aa:bb:cc:00:00:02', C = 'aa:bb:cc:00:00:03', D = 'aa:bb:cc:00:00:04'
const none = new Set<string>()
const events = (type?: string) => h.db.t.securityEvent.filter((e: any) => !type || e.type === type)
const assets = () => h.db.t.asset
const openIps = (assetId: string) => h.db.t.assetAddress.filter((a: any) => a.assetId === assetId && a.kind === 'ipv4' && !a.validTo).map((a: any) => a.value)

/** Run a first sync (baseline, no events) containing `seed`, then return. */
async function baseline(seed: UnifiData['clients'] = [{ mac: C, ip: '10.0.0.99' }], vlans: Vlan[] = []) {
  await syncUnifi(data(seed), vlans, none, at(0))
}

beforeEach(() => { h.db = fakeDb() })

describe('UniFi identity and events', () => {
  it('first sync creates assets (known=false) and no events', async () => {
    await syncUnifi(data([{ mac: A, ip: '10.0.0.5' }, { mac: B, ip: '10.0.0.6' }]), [], none, at(0))
    expect(assets()).toHaveLength(2)
    expect(assets().every((a: any) => a.known === false)).toBe(true)
    expect(events()).toEqual([])
  })

  it('a later new device emits dco.asset.new once (sev 50), deduplicated on the asset key', async () => {
    await baseline()
    await syncUnifi(data([{ mac: C, ip: '10.0.0.99' }, { mac: A, ip: '10.0.0.5', hostname: 'laptop' }]), [], none, at(1))
    await syncUnifi(data([{ mac: C, ip: '10.0.0.99' }, { mac: A, ip: '10.0.0.5' }]), [], none, at(2))
    expect(events('dco.asset.new')).toHaveLength(1)
    expect(events('dco.asset.new')[0]).toMatchObject({ severity: 50, dedupKey: `dco.asset.new:mac:${A}`, source: 'unifi' })
    expect(assets().filter((a: any) => a.primaryMac === A)).toHaveLength(1)
  })

  it('a random MAC on an IoT VLAN is sev 20 and flagged macRandomised', async () => {
    const vlans: Vlan[] = [{ name: 'iot', cidr: '10.0.20.0/24', trust: 'iot' }]
    await baseline(undefined, vlans)
    await syncUnifi(data([{ mac: C, ip: '10.0.0.99' }, { mac: 'da:bb:cc:00:00:09', ip: '10.0.20.7' }]), vlans, none, at(1))
    expect(assets().find((a: any) => a.primaryMac === 'da:bb:cc:00:00:09')).toMatchObject({ macRandomised: true, vlan: 'iot' })
    expect(events('dco.asset.new')[0].severity).toBe(20)
  })

  it('DHCP churn: an IP that moves to another MAC closes the old binding and fires no ip_changed', async () => {
    await baseline()
    await syncUnifi(data([{ mac: A, ip: '10.0.0.5' }]), [], none, at(1))
    await syncUnifi(data([{ mac: B, ip: '10.0.0.5' }]), [], none, at(2))
    const a = assets().find((x: any) => x.primaryMac === A), b = assets().find((x: any) => x.primaryMac === B)
    expect(a.id).not.toBe(b.id)
    expect(openIps(a.id)).toEqual([])
    expect(openIps(b.id)).toEqual(['10.0.0.5'])
    expect(events('dco.asset.ip_changed')).toEqual([])
  })

  it('a dynamic asset that gets a new IP keeps one asset and moves its binding', async () => {
    await baseline()
    await syncUnifi(data([{ mac: A, ip: '10.0.0.5' }]), [], none, at(1))
    await syncUnifi(data([{ mac: A, ip: '10.0.0.8' }]), [], none, at(2))
    expect(assets().filter((x: any) => x.primaryMac === A)).toHaveLength(1)
    expect(assets().find((x: any) => x.primaryMac === A).primaryIp).toBe('10.0.0.8')
    expect(events('dco.asset.ip_changed')).toEqual([])
  })

  it('a static asset fires ip_changed only after the new IP shows on two polls in a row', async () => {
    const users = [{ mac: A, use_fixedip: true }]
    await baseline()
    await syncUnifi(data([{ mac: A, ip: '10.0.0.5' }], { users }), [], none, at(1))
    await syncUnifi(data([{ mac: A, ip: '10.0.0.7' }], { users }), [], none, at(2))
    expect(events('dco.asset.ip_changed')).toEqual([])
    await syncUnifi(data([{ mac: A, ip: '10.0.0.7' }], { users }), [], none, at(3))
    expect(events('dco.asset.ip_changed')).toHaveLength(1)
    expect(events('dco.asset.ip_changed')[0]).toMatchObject({ severity: 30, dedupKey: `dco.asset.ip_changed:${assets().find((x: any) => x.primaryMac === A).id}:10.0.0.7` })
    await syncUnifi(data([{ mac: A, ip: '10.0.0.7' }], { users }), [], none, at(4))
    expect(events('dco.asset.ip_changed')).toHaveLength(1)
  })

  it('a one-poll IP blip on a static asset is ignored', async () => {
    const users = [{ mac: A, use_fixedip: true }]
    await baseline()
    for (const [i, ip] of ['10.0.0.5', '10.0.0.7', '10.0.0.5', '10.0.0.7', '10.0.0.5'].entries()) await syncUnifi(data([{ mac: A, ip }], { users }), [], none, at(i + 1))
    expect(events('dco.asset.ip_changed')).toEqual([])
  })

  it('truncated DHCP hostnames never merge assets', async () => {
    await baseline()
    await syncUnifi(data([{ mac: A, ip: '10.0.0.5', hostname: 'nas' }, { mac: B, ip: '10.0.0.6', hostname: 'nas' }]), [], none, at(1))
    expect(assets().filter((x: any) => [A, B].includes(x.primaryMac))).toHaveLength(2)
  })

  it('multi-NIC: a switch chassis MAC on the management IP joins the device; its ethernet_table MACs are aliases', async () => {
    const devices = [{ mac: A, ip: '10.0.0.2', name: 'sw1', ethernet_table: [{ mac: B }] }]
    await baseline()
    await syncUnifi(data([], { devices }), [], none, at(1))
    await syncUnifi(data([{ mac: D, ip: '10.0.0.2' }], { devices }), [], none, at(2))
    const sw = assets().filter((x: any) => x.kind === 'network')
    expect(sw).toHaveLength(1)
    const macs = h.db.t.assetAddress.filter((x: any) => x.assetId === sw[0].id && x.kind === 'mac' && !x.validTo).map((x: any) => x.value).sort()
    expect(macs).toEqual([A, B, D])
    expect(events('dco.asset.new')).toHaveLength(1) // only the switch itself
  })

  it('multi-NIC: a second MAC on a k8s node\'s InternalIP joins the node asset instead of creating one', async () => {
    await baseline()
    const node = await h.db.prisma.asset.create({ data: { key: 'k8s:env1/node-01', kind: 'k8s_node', name: 'node-01', primaryIp: '10.0.0.11' } })
    await h.db.prisma.assetAddress.create({ data: { assetId: node.id, kind: 'ipv4', value: '10.0.0.11', source: 'k8s', firstSeen: at(0), lastSeen: at(0) } })
    await syncUnifi(data([{ mac: A, ip: '10.0.0.11' }]), [], none, at(1))
    expect(assets().filter((x: any) => x.primaryIp === '10.0.0.11')).toEqual([expect.objectContaining({ id: node.id })])
    expect(h.db.t.assetAddress.some((x: any) => x.assetId === node.id && x.kind === 'mac' && x.value === A)).toBe(true)
    expect(events()).toEqual([])
  })

  it('a VIP address is never a new asset of its own; the vip asset is created without an event', async () => {
    await baseline()
    await syncUnifi(data([{ mac: A, ip: '10.0.0.50' }]), [], new Set(['10.0.0.50']), at(1))
    await syncUnifi(data([{ mac: B, ip: '10.0.0.50' }]), [], new Set(['10.0.0.50']), at(2))
    expect(assets().filter((x: any) => x.kind === 'vip')).toHaveLength(1)
    expect(assets().filter((x: any) => x.kind !== 'vip')).toHaveLength(1) // just the baseline client
    expect(events()).toEqual([])
  })
})

describe('UniFi identity: review findings', () => {
  it('a device that left the network does not keep its IP: a new MAC on that IP gets its own asset and an event', async () => {
    const devices = [{ mac: A, ip: '10.0.0.2', name: 'ap1' }]
    await baseline()
    await syncUnifi(data([], { devices }), [], none, at(1))
    await syncUnifi(data([{ mac: D, ip: '10.0.0.2', hostname: 'phone' }]), [], none, at(2))
    const phone = assets().find((x: any) => x.primaryMac === D)
    expect(phone).toBeTruthy()
    expect(phone.kind).toBe('unknown')
    expect(events('dco.asset.new').map((e: any) => e.dedupKey)).toEqual([`dco.asset.new:mac:${A}`, `dco.asset.new:mac:${D}`]) // the AP, then the phone
  })

  it('a stale k8s node binding does not adopt a new MAC', async () => {
    await baseline()
    const node = await h.db.prisma.asset.create({ data: { key: 'k8s:env1/node-01', kind: 'k8s_node', name: 'node-01', primaryIp: '10.0.0.11' } })
    await h.db.prisma.assetAddress.create({ data: { assetId: node.id, kind: 'ipv4', value: '10.0.0.11', source: 'k8s', firstSeen: at(0), lastSeen: at(0) } })
    await syncUnifi(data([{ mac: A, ip: '10.0.0.11' }]), [], none, at(30))
    expect(assets().find((x: any) => x.primaryMac === A)).toBeTruthy()
    expect(events('dco.asset.new')).toHaveLength(1)
  })

  it('titles never carry the device-chosen hostname', async () => {
    await baseline()
    await syncUnifi(data([{ mac: A, ip: '10.0.0.5', hostname: 'epson-scanner', oui: 'Acme' }]), [], none, at(1))
    const e = events('dco.asset.new')[0]
    expect(e.title).toBe(`New device on the network: ${A}`)
    expect(e.rawEvent.vendor).toBe('Acme')
    expect(e.title).not.toMatch(/scan/)
    expect(e.rawEvent.name).toBe('epson-scanner')
    const users = [{ mac: B, use_fixedip: true }]
    await syncUnifi(data([{ mac: B, ip: '10.0.0.6', name: 'port-scan-box' }], { users }), [], none, at(2))
    await syncUnifi(data([{ mac: B, ip: '10.0.0.7', name: 'port-scan-box' }], { users }), [], none, at(3))
    await syncUnifi(data([{ mac: B, ip: '10.0.0.7', name: 'port-scan-box' }], { users }), [], none, at(4))
    expect(events('dco.asset.ip_changed')[0].title).not.toMatch(/scan/)
  })

  it('a VIP listed after a client held the IP: the vip asset is created, the holder is recorded and keeps its own MAC binding', async () => {
    await baseline()
    await syncUnifi(data([{ mac: A, ip: '10.0.0.50' }]), [], none, at(1))
    await syncUnifi(data([{ mac: A, ip: '10.0.0.50' }]), [], new Set(['10.0.0.50']), at(2))
    const vip = assets().find((x: any) => x.key === 'vip:10.0.0.50')
    expect(vip).toMatchObject({ kind: 'vip', expectedPower: 'always_on' })
    const holders = h.db.t.assetAddress.filter((x: any) => x.assetId === vip.id && x.kind === 'vip_holder' && !x.validTo)
    expect(holders.map((x: any) => x.value)).toEqual([`10.0.0.50@${A}`])
    const a = assets().find((x: any) => x.primaryMac === A)
    expect(h.db.t.assetAddress.some((x: any) => x.assetId === a.id && x.kind === 'mac' && x.value === A && !x.validTo)).toBe(true)
    expect(a.lastSeen).toEqual(at(2))
    await syncUnifi(data([{ mac: B, ip: '10.0.0.50' }]), [], new Set(['10.0.0.50']), at(3))
    expect(h.db.t.assetAddress.filter((x: any) => x.assetId === vip.id && x.kind === 'vip_holder' && !x.validTo).map((x: any) => x.value)).toEqual([`10.0.0.50@${B}`])
    expect(events('dco.asset.new').map((e: any) => e.dedupKey)).toEqual([`dco.asset.new:mac:${A}`]) // A's first sighting, before it was a VIP holder
  })

  it('a VIP re-listed after its binding closed does not re-create the vip asset', async () => {
    await baseline()
    const v = new Set(['10.0.0.50'])
    await syncUnifi(data([{ mac: A, ip: '10.0.0.50' }]), [], v, at(1))
    await syncUnifi(data([{ mac: B, ip: '10.0.0.50' }]), [], none, at(2)) // delisted: B takes the IP, the vip binding closes
    await syncUnifi(data([{ mac: A, ip: '10.0.0.50' }]), [], v, at(3))
    expect(assets().filter((x: any) => x.key === 'vip:10.0.0.50')).toHaveLength(1)
    expect(openIps(assets().find((x: any) => x.key === 'vip:10.0.0.50').id)).toEqual(['10.0.0.50'])
  })

  it('a device-listed NIC that already has its own asset merges that asset into the device', async () => {
    await baseline()
    await syncUnifi(data([{ mac: B, ip: '10.0.0.6' }]), [], none, at(1))
    const lone = assets().find((x: any) => x.primaryMac === B)
    await syncUnifi(data([], { devices: [{ mac: A, ip: '10.0.0.2', ethernet_table: [{ mac: B }] }] }), [], none, at(2))
    const dev = assets().find((x: any) => x.primaryMac === A)
    expect(lone.mergedIntoId).toBe(dev.id)
    await syncUnifi(data([{ mac: B, ip: '10.0.0.6' }], { devices: [{ mac: A, ip: '10.0.0.2', ethernet_table: [{ mac: B }] }] }), [], none, at(3))
    expect(assets().filter((x: any) => !x.mergedIntoId && [A, B].includes(x.primaryMac))).toHaveLength(1)
  })

  it('two clients reporting the same IP in one run do not swap the binding', async () => {
    await baseline()
    await syncUnifi(data([{ mac: A, ip: '10.0.0.5' }, { mac: B, ip: '10.0.0.5' }]), [], none, at(1))
    const before = h.db.t.assetAddress.length
    await syncUnifi(data([{ mac: A, ip: '10.0.0.5' }, { mac: B, ip: '10.0.0.5' }]), [], none, at(2))
    expect(h.db.t.assetAddress).toHaveLength(before)
  })

  it('a client seen without an IP keeps its vlan', async () => {
    const vlans: Vlan[] = [{ name: 'iot', cidr: '10.0.20.0/24', trust: 'iot' }]
    await baseline(undefined, vlans)
    await syncUnifi(data([{ mac: A, ip: '10.0.20.7' }]), vlans, none, at(1))
    await syncUnifi(data([{ mac: A }]), vlans, none, at(2))
    expect(assets().find((x: any) => x.primaryMac === A).vlan).toBe('iot')
  })

  it('without dco.vlans, a random MAC on a UniFi guest network is sev 20', async () => {
    const networks = [{ name: 'Guest', ip_subnet: '10.0.30.1/24', purpose: 'guest' }]
    await baseline()
    await syncUnifi(data([{ mac: 'da:bb:cc:00:00:09', ip: '10.0.30.7' }], { networks }), [], none, at(1))
    expect(events('dco.asset.new')[0].severity).toBe(20)
  })

  it('the static tag follows the reservation: removed reservation drops the tag and ip_changed stops', async () => {
    await baseline()
    await syncUnifi(data([{ mac: A, ip: '10.0.0.5' }], { users: [{ mac: A, use_fixedip: true }] }), [], none, at(1))
    expect(assets().find((x: any) => x.primaryMac === A).tags).toEqual(['static'])
    await syncUnifi(data([{ mac: A, ip: '10.0.0.5' }], { users: [{ mac: A, use_fixedip: false }] }), [], none, at(2))
    expect(assets().find((x: any) => x.primaryMac === A).tags).toEqual([])
    await syncUnifi(data([{ mac: A, ip: '10.0.0.8' }]), [], none, at(3))
    await syncUnifi(data([{ mac: A, ip: '10.0.0.8' }]), [], none, at(4))
    expect(events('dco.asset.ip_changed')).toEqual([])
  })

  it('a first sync that fails partway does not count as the baseline', async () => {
    const create = h.db.prisma.asset.create
    let n = 0
    h.db.prisma.asset.create = async (a: any) => { if (++n === 2) throw new Error('db down'); return create(a) }
    await expect(syncUnifi(data([{ mac: A, ip: '10.0.0.5' }, { mac: B, ip: '10.0.0.6' }]), [], none, at(0))).rejects.toThrow('db down')
    await syncUnifi(data([{ mac: A, ip: '10.0.0.5' }, { mac: B, ip: '10.0.0.6' }]), [], none, at(1))
    expect(assets()).toHaveLength(2)
    expect(events()).toEqual([])
    await syncUnifi(data([{ mac: A, ip: '10.0.0.5' }, { mac: B, ip: '10.0.0.6' }, { mac: D, ip: '10.0.0.9' }]), [], none, at(2))
    expect(events('dco.asset.new')).toHaveLength(1)
  })

  it('an empty first payload is not the baseline: the next real sync raises no events', async () => {
    await syncUnifi(data([]), [], none, at(0))
    await syncUnifi(data([{ mac: A, ip: '10.0.0.5' }, { mac: B, ip: '10.0.0.6' }]), [], none, at(1))
    expect(assets()).toHaveLength(2)
    expect(events()).toEqual([])
  })

  it('two clients on one listed VIP do not add address rows after the first run', async () => {
    const vips = new Set(['10.0.0.50'])
    const two = data([{ mac: A, ip: '10.0.0.50' }, { mac: B, ip: '10.0.0.50' }])
    await baseline()
    await syncUnifi(two, [], vips, at(1))
    const rows = h.db.t.assetAddress.length
    await syncUnifi(two, [], vips, at(2))
    await syncUnifi(two, [], vips, at(3))
    expect(h.db.t.assetAddress).toHaveLength(rows)
  })

  it('a repeated ip_changed (same dedupKey) updates its row instead of adding one', async () => {
    const users = [{ mac: A, use_fixedip: true }]
    await baseline()
    const polls = ['10.0.0.5', '10.0.0.7', '10.0.0.7', '10.0.0.5', '10.0.0.5', '10.0.0.7', '10.0.0.7']
    for (const [i, ip] of polls.entries()) await syncUnifi(data([{ mac: A, ip }], { users }), [], none, at(i + 1))
    const toSeven = events('dco.asset.ip_changed').filter((e: any) => e.dedupKey.endsWith(':10.0.0.7'))
    expect(toSeven).toHaveLength(1)
    expect(toSeven[0].lastSeen).toEqual(at(7))
    expect(events('dco.asset.ip_changed')).toHaveLength(2)
  })
})

describe('inCidr', () => {
  it('matches IPv4 prefixes', () => {
    expect(inCidr('10.0.20.7', '10.0.20.0/24')).toBe(true)
    expect(inCidr('10.0.21.7', '10.0.20.0/24')).toBe(false)
    expect(inCidr('10.0.0.5', '10.0.0.1/8')).toBe(true)
    expect(inCidr('not-an-ip', '10.0.0.0/8')).toBe(false)
  })
})

describe('random-MAC exemptions and title hygiene (known gaps from #30)', () => {
  const R = 'da:bb:cc:00:00:09'
  const iot: Vlan[] = [{ name: 'iot', cidr: '10.0.20.0/24', trust: 'iot' }]
  const later = (clients: UnifiData['clients'], extra: Partial<UnifiData> = {}) => syncUnifi(data([{ mac: C, ip: '10.0.0.99' }, ...clients], extra), iot, none, at(1))
  const find = (mac: string) => assets().find((a: any) => a.primaryMac === mac)

  it('a random MAC that is a UniFi-adopted device (or one of its NICs) is not flagged', async () => {
    await baseline(undefined, iot)
    await later([{ mac: 'de:bb:cc:00:00:0a', ip: '10.0.20.3' }], { devices: [{ mac: R, ip: '10.0.20.2', name: 'ap', ethernet_table: [{ mac: 'de:bb:cc:00:00:0a' }] }] })
    expect(find(R).macRandomised).toBe(false)
    // The NIC's client is the device itself: it cannot become a flagged asset of its own.
    expect(assets().filter((a: any) => a.macRandomised).map((a: any) => a.key)).toEqual([`mac:${C}`]) // only the unrelated baseline client (its MAC has the bit set too)
    expect(events('dco.asset.new').filter((e: any) => e.severity === 20)).toEqual([])
  })

  it('a random MAC on the IP of a live pod or a k8s node is not flagged and emits sev 50; a flag set earlier is cleared', async () => {
    await baseline(undefined, iot)
    h.db.t.workloadAddress.push({ id: 'w1', environmentId: 'e', podUid: 'u', ip: '10.0.20.7', validTo: null })
    await later([{ mac: R, ip: '10.0.20.7' }])
    expect(find(R).macRandomised).toBe(false)
    expect(events('dco.asset.new')[0].severity).toBe(50)
    const other = 'd2:bb:cc:00:00:0b'
    await later([{ mac: other, ip: '10.0.20.9' }])
    expect(find(other).macRandomised).toBe(true)
    h.db.t.assetAddress.find((a: any) => a.value === '10.0.20.9').validTo = at(1) // the node now holds the IP
    const k8sNode = await h.db.prisma.asset.create({ data: { key: 'k8s:e/n', kind: 'k8s_node', name: 'n', firstSeen: at(1) } })
    await h.db.prisma.assetAddress.create({ data: { assetId: k8sNode.id, kind: 'ipv4', value: '10.0.20.9', source: 'k8s', firstSeen: at(1), lastSeen: at(1) } })
    await h.db.prisma.assetAddress.create({ data: { assetId: k8sNode.id, kind: 'k8s_node', value: 'e/n', source: 'k8s', firstSeen: at(1), lastSeen: at(1) } })
    await later([{ mac: other, ip: '10.0.20.9' }])
    expect(find(other).macRandomised).toBe(false)
  })

  it('an upgraded node that left the snapshot no longer exempts a random MAC on its IP (its unifi-sourced row is not k8s-owned)', async () => {
    await baseline(undefined, iot)
    const n = await h.db.prisma.asset.create({ data: { key: 'mac:aa:bb:cc:00:00:99', kind: 'k8s_node', name: 'n', firstSeen: at(0) } })
    await h.db.prisma.assetAddress.create({ data: { assetId: n.id, kind: 'ipv4', value: '10.0.20.9', source: 'unifi', firstSeen: at(0), lastSeen: at(0) } })
    await later([{ mac: R, ip: '10.0.20.9' }])
    expect(find(R).macRandomised).toBe(true)
  })

  it('a stale unifi row for an IP a live k8s node no longer has (replaced NIC) exempts nothing: a new random client there is sev 20', async () => {
    await baseline(undefined, iot)
    const n = await h.db.prisma.asset.create({ data: { key: 'k8s:e/n', kind: 'k8s_node', name: 'n', firstSeen: at(0) } })
    await h.db.prisma.assetAddress.create({ data: { assetId: n.id, kind: 'k8s_node', value: 'e/n', source: 'k8s', firstSeen: at(0), lastSeen: at(30) } })
    await h.db.prisma.assetAddress.create({ data: { assetId: n.id, kind: 'ipv4', value: '10.0.20.9', source: 'unifi:old-nic', firstSeen: at(0), lastSeen: at(0) } }) // old NIC, gone for 30 min
    await h.db.prisma.assetAddress.create({ data: { assetId: n.id, kind: 'ipv4', value: '10.0.20.10', source: 'k8s', firstSeen: at(0), lastSeen: at(30) } }) // current IP, vouched for by the k8s sync
    await syncUnifi(data([{ mac: C, ip: '10.0.0.99' }, { mac: R, ip: '10.0.20.9' }, { mac: 'd2:bb:cc:00:00:0b', ip: '10.0.20.10' }]), iot, none, at(31))
    expect(find(R).macRandomised).toBe(true)
    expect(events('dco.asset.new').find((e: any) => e.rawEvent.mac === R).severity).toBe(20)
    expect(find('d2:bb:cc:00:00:0b')).toBeUndefined() // a k8s-vouched IP on the live node still explains the client: it joins the node, no asset, no event
    expect(events('dco.asset.new').filter((e: any) => e.rawEvent.mac === 'd2:bb:cc:00:00:0b')).toEqual([])
  })

  it('a unifi-sourced row on a live node exempts nothing even when it was refreshed a minute ago: only k8s-vouched IPs do', async () => {
    await baseline(undefined, iot)
    const n = await h.db.prisma.asset.create({ data: { key: 'k8s:e/n', kind: 'k8s_node', name: 'n', firstSeen: at(0) } })
    await h.db.prisma.assetAddress.create({ data: { assetId: n.id, kind: 'k8s_node', value: 'e/n', source: 'k8s', firstSeen: at(0), lastSeen: at(30) } })
    await h.db.prisma.assetAddress.create({ data: { assetId: n.id, kind: 'ipv4', value: '10.0.20.9', source: 'unifi:old-nic', firstSeen: at(0), lastSeen: at(30) } })
    await syncUnifi(data([{ mac: C, ip: '10.0.0.99' }, { mac: R, ip: '10.0.20.9' }]), iot, none, at(31))
    expect(find(R).macRandomised).toBe(true)
    expect(events('dco.asset.new').find((e: any) => e.rawEvent.mac === R).severity).toBe(20)
  })

  it('titles hold only validated MACs and IPs: hostile values cannot reach them, and stay in rawEvent', async () => {
    const users = [{ mac: B, use_fixedip: true }]
    await baseline()
    for (const [i, ip] of ['10.0.0.6', 'fe80::1%scan', 'fe80::1%scan'].entries()) await syncUnifi(data([{ mac: B, ip }], { users }), [], none, at(i + 1))
    const e = events('dco.asset.ip_changed')[0]
    expect(e.title).toBe(`Static IP changed on ${B}: 10.0.0.6 → unknown address`)
    expect(e.rawEvent.src_ip).toBe('fe80::1%scan')
    await syncUnifi(data([{ mac: 'scan' as any, ip: '10.0.0.40' }]), [], none, at(5))
    expect(events('dco.asset.new').find((x: any) => x.rawEvent.mac === 'scan').title).toBe('New device on the network: unknown MAC')
  })

  it('remaining noise: a random MAC nothing explains is still flagged and sev 20', async () => {
    await baseline(undefined, iot)
    h.db.t.workloadAddress.push({ id: 'w1', environmentId: 'e', podUid: 'u', ip: '10.0.20.7', validTo: at(0) }) // a closed row explains nothing
    await later([{ mac: R, ip: '10.0.20.7' }])
    expect(find(R).macRandomised).toBe(true)
    expect(events('dco.asset.new')[0].severity).toBe(20)
  })

  it('the asset.new title never carries the OUI vendor: a vendor containing "scan" cannot change it', async () => {
    await baseline()
    await syncUnifi(data([{ mac: C, ip: '10.0.0.99' }, { mac: A, ip: '10.0.0.5', oui: 'Totally Legit port_scan Corp' }, { mac: B, ip: '10.0.0.6', oui: 'Acme' }]), [], none, at(1))
    const [ea, eb] = [A, B].map(m => events('dco.asset.new').find((e: any) => e.rawEvent.mac === m))
    expect(ea.title).toBe(`New device on the network: ${A}`)
    expect(ea.title).not.toMatch(/scan/)
    expect(eb.title).toBe(`New device on the network: ${B}`)
    expect(ea.rawEvent.vendor).toBe('Totally Legit port_scan Corp')
  })
})
