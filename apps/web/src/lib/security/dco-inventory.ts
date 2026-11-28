/**
 * DCO inventory sync (docs/design/dco-visibility.md §5.2, §9): UniFi observations become
 * Asset / AssetAddress rows.
 *
 * Identity: an asset is found by MAC binding, then (for another NIC of a node or network
 * device) by the IP that device holds, then by key. Otherwise it is created with key
 * `mac:<mac>`, which is never re-derived. Hostnames are never identity. The first sync of
 * the source creates assets without events.
 */
import { prisma } from '@/lib/db'
import type { UnifiData } from './dco-unifi'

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

async function emit(type: string, source: string, severity: number, title: string, dedupKey: string, rawEvent: object, now: Date, environmentId: string | null = null) {
  const ex = await prisma.securityEvent.findFirst({ where: { dedupKey, source }, select: { id: true } })
  if (ex) await prisma.securityEvent.update({ where: { id: ex.id }, data: { lastSeen: now, rawEvent } })
  else await prisma.securityEvent.create({ data: { type, source, severity, title, rawEvent, dedupKey, environmentId, firstSeen: now, lastSeen: now } })
}

/** Refresh the live binding for (kind, value) on this asset; a binding held by another asset is closed (the value moved). True if a new binding was created. */
async function touch(assetId: string, kind: string, value: string, source: string, now: Date): Promise<boolean> {
  const open = await prisma.assetAddress.findFirst({ where: { kind, value, validTo: null }, select: { id: true, assetId: true } })
  if (open?.assetId === assetId) { await prisma.assetAddress.update({ where: { id: open.id }, data: { lastSeen: now } }); return false }
  if (open) await prisma.assetAddress.update({ where: { id: open.id }, data: { validTo: now } })
  await prisma.assetAddress.create({ data: { assetId, kind, value, source, firstSeen: now, lastSeen: now } })
  return true
}

async function live(id: string) {
  let a = await prisma.asset.findUnique({ where: { id } })
  for (let hops = 0; a?.mergedIntoId && hops < 5; hops++) a = await prisma.asset.findUnique({ where: { id: a.mergedIntoId } })
  return a && !a.mergedIntoId ? a : null
}
const byAddress = async (kind: string, value: string, assetWhere: object = {}) => {
  const a = await prisma.assetAddress.findFirst({ where: { kind, value, validTo: null, asset: { mergedIntoId: null, ...assetWhere } }, select: { assetId: true } })
  return a ? live(a.assetId) : null
}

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
  const baselined = (await prisma.assetAddress.count({ where: { source: { startsWith: 'unifi' } } })) > 0
  const nets = d.networks.flatMap(n => (n.ip_subnet ? [{ name: n.name, cidr: n.ip_subnet }] : []))
  for (const s of unifiSeen(d)) {
    const vlan = (s.ip && (vlans.find(v => inCidr(s.ip!, v.cidr)) ?? nets.find(n => inCidr(s.ip!, n.cidr)))?.name) || null
    const trust = (s.ip && vlans.find(v => inCidr(s.ip!, v.cidr))?.trust) || 'trusted'
    // A VIP address is never an asset of its own client: it is recorded on the vip asset, never alerted.
    if (s.ip && vips.has(s.ip)) {
      const vip = (await byAddress('ipv4', s.ip)) ?? await prisma.asset.create({ data: { key: `vip:${s.ip}`, kind: 'vip', name: `vip ${s.ip}`, primaryIp: s.ip, expectedPower: 'always_on', firstSeen: now, lastSeen: now } })
      await touch(vip.id, 'ipv4', s.ip, 'unifi', now)
      continue
    }
    let asset = (await byAddress('mac', s.mac))
      ?? (s.ip ? await byAddress('ipv4', s.ip, { kind: { in: ['k8s_node', 'network'] } }) : null)
      ?? await prisma.asset.findUnique({ where: { key: `mac:${s.mac}` } })
    const created = !asset
    if (!asset) {
      asset = await prisma.asset.create({ data: { key: `mac:${s.mac}`, kind: s.kind, name: s.name ?? s.mac, primaryMac: s.mac, macRandomised: randomised(s.mac), primaryIp: s.ip, vendor: s.vendor, vlan, tags: s.static ? ['static'] : [], firstSeen: now, lastSeen: now } })
      if (baselined) await emit('dco.asset.new', 'unifi', newEventSeverity(asset, trust), `New device on the network: ${asset.name}`, `dco.asset.new:${asset.key}`, { assetId: asset.id, assetKey: asset.key, mac: s.mac, src_ip: s.ip, vlan, macRandomised: asset.macRandomised }, now)
    }
    for (const mac of [s.mac, ...s.extraMacs]) await touch(asset.id, 'mac', mac, 'unifi', now)
    if (s.name && !created && asset.name === asset.primaryMac) await prisma.asset.update({ where: { id: asset.id }, data: { name: s.name } })
    const isStatic = s.static || asset.tags.includes('static')
    let primaryIp = asset.primaryIp
    if (s.ip) {
      const src = `unifi:${s.mac}`
      const isNew = await touch(asset.id, 'ipv4', s.ip, src, now)
      // A static asset must show a different IP on two polls in a row (the binding is already live) before it counts as changed.
      if (!(isStatic && primaryIp && primaryIp !== s.ip && isNew)) {
        await prisma.assetAddress.updateMany({ where: { assetId: asset.id, kind: 'ipv4', source: src, validTo: null, value: { not: s.ip } }, data: { validTo: now } })
        if (primaryIp !== s.ip) {
          if (isStatic && primaryIp) await emit('dco.asset.ip_changed', 'unifi', 30, `${asset.name}: static IP changed ${primaryIp} → ${s.ip}`, `dco.asset.ip_changed:${asset.id}:${s.ip}`, { assetId: asset.id, assetKey: asset.key, src_ip: s.ip, previousIp: primaryIp }, now)
          primaryIp = s.ip
        }
      }
    }
    await prisma.asset.update({ where: { id: asset.id }, data: { lastSeen: now, primaryIp, vlan, ...(s.static && !asset.tags.includes('static') ? { tags: [...asset.tags, 'static'] } : {}) } })
  }
}
