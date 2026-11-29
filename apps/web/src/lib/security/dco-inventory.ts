/**
 * DCO inventory sync (docs/design/dco-visibility.md §5.2, §9): UniFi observations become
 * Asset / AssetAddress rows.
 *
 * Identity: an asset is found by MAC binding, then (for another NIC of a node or network
 * device) by the IP that device holds, then by key. Otherwise it is created with key
 * `mac:<mac>`, which is never re-derived. Hostnames are never identity. The first sync of
 * the source creates assets without events.
 */
import { isIP } from 'node:net'
import { prisma } from '@/lib/db'
import type { UnifiData } from './dco-unifi'
import { getConfigJson, setConfigJson } from './dco-config'

export interface Vlan { name: string; cidr: string; trust: 'trusted' | 'iot' | 'guest'; allow?: string[] }
export interface Seen { mac: string; ip: string | null; name: string | null; vendor: string | null; kind: string; static: boolean; extraMacs: string[] }

export const normMac = (m: string) => m.trim().toLowerCase().replace(/-/g, ':')
const randomised = (mac: string) => (parseInt(mac.slice(0, 2), 16) & 2) !== 0
const toInt = (ip: string) => ip.split('.').reduce((a, o) => a * 256 + Number(o), 0)
export function inCidr(ip: string, cidr: string): boolean {
  const [net, bits = '32'] = cidr.split('/')
  const n = Number(bits)
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(ip) || !/^\d+\.\d+\.\d+\.\d+$/.test(net) || n < 0 || n > 32) return false
  const size = 2 ** (32 - n)
  return Math.floor(toInt(ip) / size) === Math.floor(toInt(net) / size)
}

/**
 * Titles are regex-matched by correlation rules (`port_scan|scan` on every title), so a device- or attacker-chosen string in
 * one can open incidents. Only strictly validated values go into titles; everything raw goes into rawEvent.
 * `isIP` accepts IPv6 zone ids ("fe80::1%scan"), so those are refused too.
 */
export const titleIp = (v: string | null | undefined) => (v && !v.includes('%') && isIP(v) ? v : 'unknown address')
export const titleMac = (v: string | null | undefined) => (v && /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/.test(v) ? v : 'unknown MAC')

/** Check-then-insert on (dedupKey, source); a repeat refreshes lastSeen, rawEvent and the title (escalation, recovery). */
export async function emit(type: string, source: string, severity: number, title: string, dedupKey: string, rawEvent: object, now: Date, environmentId: string | null = null) {
  const ex = await prisma.securityEvent.findFirst({ where: { dedupKey, source }, select: { id: true } })
  if (ex) await prisma.securityEvent.update({ where: { id: ex.id }, data: { lastSeen: now, rawEvent, title } })
  else await prisma.securityEvent.create({ data: { type, source, severity, title, rawEvent, dedupKey, environmentId, firstSeen: now, lastSeen: now } })
}

/** Refresh the live binding for (kind, value) on this asset; a binding held by another asset is closed (the value moved). True if a new binding was created. */
export async function touch(assetId: string, kind: string, value: string, source: string, now: Date): Promise<boolean> {
  const open = await prisma.assetAddress.findFirst({ where: { kind, value, validTo: null }, select: { id: true, assetId: true } })
  if (open?.assetId === assetId) { await prisma.assetAddress.update({ where: { id: open.id }, data: { lastSeen: now } }); return false }
  if (open) await prisma.assetAddress.update({ where: { id: open.id }, data: { validTo: now } })
  await prisma.assetAddress.create({ data: { assetId, kind, value, source, firstSeen: now, lastSeen: now } })
  return true
}

export async function live(id: string) {
  let a = await prisma.asset.findUnique({ where: { id } })
  for (let hops = 0; a?.mergedIntoId && hops < 5; hops++) a = await prisma.asset.findUnique({ where: { id: a.mergedIntoId } })
  return a && !a.mergedIntoId ? a : null
}
export const byAddress = async (kind: string, value: string, assetWhere: object = {}, bindingWhere: object = {}) => {
  const a = await prisma.assetAddress.findFirst({ where: { kind, value, validTo: null, ...bindingWhere, asset: { mergedIntoId: null, ...assetWhere } }, select: { assetId: true } })
  return a ? live(a.assetId) : null
}
const byMacKey = async (mac: string) => {
  const a = await prisma.asset.findUnique({ where: { key: `mac:${mac}` }, select: { id: true } })
  return a ? live(a.id) : null
}
/** A k8s node's IP binding only joins a client while the k8s sync keeps it fresh. */
const NODE_BINDING_FRESH_MS = 5 * 60_000

function newEventSeverity(a: { macRandomised: boolean }, trust: string) { return a.macRandomised && trust !== 'trusted' ? 20 : 50 }

/** Turn the UniFi payload into observations: devices first, so a client MAC on a device's IP joins that device. */
export function unifiSeen(d: UnifiData): Seen[] {
  const users = new Map(d.users.map(u => [normMac(u.mac), u]))
  const dev = d.devices.map(x => ({
    mac: normMac(x.mac), ip: x.ip ?? null, name: x.name || x.model || null, vendor: 'Ubiquiti', kind: 'network', static: false,
    extraMacs: (x.ethernet_table ?? []).flatMap(e => (e.mac ? [normMac(e.mac)] : [])),
  }))
  const cli = d.clients.map(c => {
    const u = users.get(normMac(c.mac))
    return { mac: normMac(c.mac), ip: c.ip ?? null, name: u?.name || c.name || c.hostname || null, vendor: c.oui || null, kind: 'unknown', static: !!u?.use_fixedip, extraMacs: [] as string[] }
  })
  return [...dev, ...cli]
}

export async function syncUnifi(d: UnifiData, vlans: Vlan[], vips: ReadonlySet<string>, now = new Date()) {
  const baselined = (await getConfigJson<boolean>('dco.unifi.baselined')) === true
  const nets = d.networks.flatMap(n => (n.ip_subnet ? [{ name: n.name, cidr: n.ip_subnet, guest: n.purpose === 'guest' }] : []))
  const deviceByIp = new Map<string, string>() // management IPs of the devices in this payload
  const boundIps = new Set<string>()
  const seen = unifiSeen(d)
  // A locally-administered MAC is only suspicious when nothing explains it: UniFi-adopted devices (and their NICs), and
  // anything the k8s sync knows by IP (pod IPs, k8s node IPs) are exempt. k8s node IPs count only while the node was in a
  // snapshot within the last 5 minutes and the k8s sync vouches for the IP binding (source `k8s`, refreshed that recently): the k8s
  // sync re-sources a node's current IPs, so a `unifi:<mac>` row for an IP the node no longer has (replaced NIC) exempts nothing,
  // however fresh the UniFi sync kept it. The snapshot's pod IPs are the primary CNI network's,
  // so only a workload whose pod IP is itself on the LAN is exempt. Phones with a private Wi-Fi address, VMs or containers
  // on hosts outside the snapshot (Docker, hypervisors), and bridged KubeVirt VMs or Multus/macvlan secondary interfaces
  // still count as random; that noise stays at sev 20.
  const adoptedMacs = new Set(seen.filter(s => s.kind === 'network').flatMap(s => [s.mac, ...s.extraMacs]))
  const payloadIps = [...new Set(seen.flatMap(s => (s.ip ? [s.ip] : [])))]
  const liveNodeIds = (await prisma.assetAddress.findMany({ where: { kind: 'k8s_node', validTo: null, lastSeen: { gte: new Date(now.getTime() - NODE_BINDING_FRESH_MS) } }, select: { assetId: true } })).map(a => a.assetId)
  const k8sIps = new Set([
    ...(await prisma.workloadAddress.findMany({ where: { validTo: null, ip: { in: payloadIps } }, select: { ip: true } })).map(w => w.ip),
    ...(await prisma.assetAddress.findMany({ where: { kind: 'ipv4', validTo: null, value: { in: payloadIps }, assetId: { in: liveNodeIds }, source: 'k8s', lastSeen: { gte: new Date(now.getTime() - NODE_BINDING_FRESH_MS) } }, select: { value: true } })).map(a => a.value),
  ])
  const explained = (s: Seen) => adoptedMacs.has(s.mac) || (!!s.ip && k8sIps.has(s.ip))
  for (const s of seen) {
    const cfgVlan = s.ip ? vlans.find(v => inCidr(s.ip!, v.cidr)) : undefined
    const net = s.ip ? nets.find(n => inCidr(s.ip!, n.cidr)) : undefined
    const vlan = (cfgVlan ?? net)?.name || null
    const trust = cfgVlan?.trust ?? (net?.guest ? 'guest' : 'trusted')
    // A VIP address is never an asset of its own client: it is recorded on the vip asset, never alerted.
    if (s.ip && vips.has(s.ip)) {
      const vipKey = `vip:${s.ip}`
      const vip = (await prisma.asset.findUnique({ where: { key: vipKey } }))
        ?? await prisma.asset.create({ data: { key: vipKey, kind: 'vip', name: `vip ${s.ip}`, primaryIp: s.ip, expectedPower: 'always_on', firstSeen: now, lastSeen: now } })
      // Only the first holder reported in a payload is recorded: two clients on one VIP (failover, stale lease) must not churn rows.
      if (!boundIps.has(s.ip)) {
        boundIps.add(s.ip)
        await touch(vip.id, 'ipv4', s.ip, 'unifi', now)
        // The holding MAC is recorded as a time-bounded row on the vip asset; the holder's own asset is still refreshed.
        const held = `${s.ip}@${s.mac}`
        await prisma.assetAddress.updateMany({ where: { assetId: vip.id, kind: 'vip_holder', validTo: null, value: { not: held } }, data: { validTo: now } })
        await touch(vip.id, 'vip_holder', held, 'unifi', now)
        await prisma.asset.update({ where: { id: vip.id }, data: { lastSeen: now } })
      }
      const holder = (await byAddress('mac', s.mac)) ?? (await byMacKey(s.mac))
      if (holder) {
        await touch(holder.id, 'mac', s.mac, 'unifi', now)
        await prisma.asset.update({ where: { id: holder.id }, data: { lastSeen: now } })
      }
      continue
    }
    // IPs are not identity: a client joins a device only on an IP that device holds in this same payload,
    // and a k8s node only while the k8s sync keeps its binding fresh.
    const deviceId = s.kind !== 'network' && s.ip ? deviceByIp.get(s.ip) : undefined
    let asset = (await byAddress('mac', s.mac))
      ?? (deviceId ? await live(deviceId) : null)
      ?? (s.ip ? await byAddress('ipv4', s.ip, { kind: 'k8s_node' }, { source: { startsWith: 'k8s' }, lastSeen: { gte: new Date(now.getTime() - NODE_BINDING_FRESH_MS) } }) : null)
      ?? await byMacKey(s.mac)
    const created = !asset
    // One IP is bound once per run: a second client reporting it (a stale lease) is not allowed to take it over.
    const ip = s.ip && !boundIps.has(s.ip) ? s.ip : null
    if (ip) boundIps.add(ip)
    if (!asset) {
      asset = await prisma.asset.create({ data: { key: `mac:${s.mac}`, kind: s.kind, name: s.name ?? s.mac, primaryMac: s.mac, macRandomised: randomised(s.mac) && !explained(s), primaryIp: ip, vendor: s.vendor, vlan, tags: s.static ? ['static'] : [], firstSeen: now, lastSeen: now } })
      // Titles carry nothing a device chooses (hostname, OUI vendor: a spoofed MAC prefix picks the vendor), because correlation rules regex-match titles.
      if (baselined) await emit('dco.asset.new', 'unifi', newEventSeverity(asset, trust), `New device on the network: ${titleMac(s.mac)}`, `dco.asset.new:${asset.key}`, { assetId: asset.id, assetKey: asset.key, mac: s.mac, vendor: s.vendor, name: s.name, src_ip: s.ip, vlan, macRandomised: asset.macRandomised }, now)
    }
    if (s.kind === 'network' && s.ip) deviceByIp.set(s.ip, asset.id)
    for (const mac of [s.mac, ...s.extraMacs]) {
      if (mac !== s.mac) {
        // A NIC the device lists as its own: an asset already created for that MAC is merged into the device.
        const open = await prisma.assetAddress.findFirst({ where: { kind: 'mac', value: mac, validTo: null }, select: { assetId: true } })
        const other = open && open.assetId !== asset.id ? await live(open.assetId) : null
        if (other && other.id !== asset.id) await prisma.asset.update({ where: { id: other.id }, data: { mergedIntoId: asset.id } })
      }
      await touch(asset.id, 'mac', mac, 'unifi', now)
    }
    if (s.name && !created && asset.name === asset.primaryMac) await prisma.asset.update({ where: { id: asset.id }, data: { name: s.name } })
    let primaryIp = asset.primaryIp
    if (ip) {
      const src = `unifi:${s.mac}`
      const isNew = await touch(asset.id, 'ipv4', ip, src, now)
      // A static asset must show a different IP on two polls in a row (the binding is already live) before it counts as changed.
      if (!(s.static && primaryIp && primaryIp !== ip && isNew)) {
        await prisma.assetAddress.updateMany({ where: { assetId: asset.id, kind: 'ipv4', source: src, validTo: null, value: { not: ip } }, data: { validTo: now } })
        if (primaryIp !== ip) {
          if (s.static && primaryIp) await emit('dco.asset.ip_changed', 'unifi', 30, `Static IP changed on ${titleMac(asset.primaryMac)}: ${titleIp(primaryIp)} → ${titleIp(ip)}`, `dco.asset.ip_changed:${asset.id}:${ip}`, { assetId: asset.id, assetKey: asset.key, name: asset.name, src_ip: ip, previousIp: primaryIp }, now)
          primaryIp = ip
        }
      }
    }
    // The static tag follows the DHCP reservation in UniFi; vlan is only recomputed when the client has an IP.
    const stillRandom = asset.macRandomised && !explained(s)
    const tags = s.static ? [...new Set([...asset.tags, 'static'])] : asset.tags.filter(t => t !== 'static')
    await prisma.asset.update({ where: { id: asset.id }, data: { lastSeen: now, primaryIp, tags, macRandomised: stillRandom, ...(s.ip ? { vlan } : {}) } })
  }
  // An empty payload (a controller still booting) is not a baseline: the next real sync would alert on every device.
  if (!baselined && seen.length > 0) await setConfigJson('dco.unifi.baselined', true)
}
