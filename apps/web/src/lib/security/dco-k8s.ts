/**
 * DCO Kubernetes inventory sync (docs/design/dco-visibility.md §5.2): the `dco_k8s_snapshot`
 * gateway tool's nodes become `k8s:<envId>/<node>` assets, its pods become time-bounded
 * WorkloadAddress rows. The first sync of an environment creates assets without events.
 */
import { prisma } from '@/lib/db'
import { byAddress, emit, live, titleIp, touch } from './dco-inventory'
import { getConfigJson, setConfigJson } from './dco-config'
import { observe } from './dco-power'
import type { LonghornPart } from './dco-backup'
import type { PodStatus } from './dco-workloads'
import type { ClusterPart } from './dco-cluster'
import type { PvcRow } from './dco-storage'

export interface K8sSnapshot {
  nodes: Array<{ name: string; internalIPs: string[]; ready: string | null; unschedulable?: boolean | null }>
  pods: Array<{ uid: string; namespace: string; name: string; ownerKind: string | null; ownerName: string | null; node: string | null; podIPs: string[]; hostNetwork: boolean } & PodStatus>
  /** Absent on a gateway older than the Longhorn listings. */
  longhorn?: LonghornPart
  /** DCO-F1 listings; absent on an older gateway. Each is null when it failed (e.g. cert-manager absent). */
  cluster?: ClusterPart & { items?: { pvcs?: PvcRow[] | null } }
}

/** A node first seen as a UniFi client only joins on an IP binding the UniFi sync refreshed this recently. */
const UNIFI_BINDING_FRESH_MS = 5 * 60_000

export function parseSnapshot(raw: string): K8sSnapshot {
  const s = JSON.parse(raw) as Partial<K8sSnapshot> | null
  if (!Array.isArray(s?.nodes) || !Array.isArray(s.pods)) throw new Error('dco_k8s_snapshot returned an unexpected shape')
  return s as K8sSnapshot
}

/** Find or create the node's asset. Ladder: k8s_node alias, then key, then (identity upgrade) the UniFi client holding one of its IPs. Returns the asset id. */
async function syncNode(envId: string, n: K8sSnapshot['nodes'][number], baselined: boolean, now: Date): Promise<string> {
  const key = `k8s:${envId}/${n.name}`, alias = `${envId}/${n.name}`
  const keyed = await prisma.asset.findUnique({ where: { key }, select: { id: true } })
  let asset = (await byAddress('k8s_node', alias)) ?? (keyed ? await live(keyed.id) : null)
  const fresh = { source: { startsWith: 'unifi' }, lastSeen: { gte: new Date(now.getTime() - UNIFI_BINDING_FRESH_MS) } }
  for (const ip of n.internalIPs) {
    const client = await byAddress('ipv4', ip, { kind: 'unknown' }, fresh)
    if (client && !asset) asset = client
    // Another NIC of the node, already seen as its own client: merged into the node.
    else if (client && client.id !== asset!.id) await prisma.asset.update({ where: { id: client.id }, data: { mergedIntoId: asset!.id } })
  }
  const ips = n.internalIPs, ip = ips[0] ?? null
  if (!asset) {
    asset = await prisma.asset.create({ data: { key, environmentId: envId, kind: 'k8s_node', name: n.name, k8sNodeName: n.name, primaryIp: ip, expectedPower: 'always_on', firstSeen: now, lastSeen: now } })
    // Titles never carry the node name or an address unvalidated: kubelets choose them, and correlation rules regex-match titles.
    if (baselined) await emit('dco.asset.new', 'k8s_inventory', 50, 'New Kubernetes node', `dco.asset.new:${key}`, { assetId: asset.id, assetKey: key, name: n.name, src_ip: ip }, now, envId)
  } else if (asset.kind !== 'k8s_node') {
    await prisma.asset.update({ where: { id: asset.id }, data: { kind: 'k8s_node', environmentId: envId, k8sNodeName: n.name, expectedPower: 'always_on', ...(asset.name === asset.primaryMac ? { name: n.name } : {}) } })
  }
  await touch(asset.id, 'k8s_node', alias, 'k8s', now)
  for (const v of ips) await touch(asset.id, 'ipv4', v, 'k8s', now)
  // The snapshot owns the node's current IPs: a binding first made by the UniFi sync is vouched for from now on, one for an IP the node lost stays `unifi:` (the random-MAC exemption only trusts `k8s`).
  await prisma.assetAddress.updateMany({ where: { assetId: asset.id, kind: 'ipv4', validTo: null, value: { in: ips }, source: { not: 'k8s' } }, data: { source: 'k8s' } })
  await prisma.assetAddress.updateMany({ where: { assetId: asset.id, kind: 'ipv4', source: 'k8s', validTo: null, value: { notIn: ips } }, data: { validTo: now } })
  // The IP only counts as changed when none of the node's addresses is the old primary (a second NIC reordering is not a change).
  if (ip && asset.primaryIp && !ips.includes(asset.primaryIp) && baselined) {
    await emit('dco.asset.ip_changed', 'k8s_inventory', 30, `Kubernetes node IP changed: ${titleIp(asset.primaryIp)} → ${titleIp(ip)}`, `dco.asset.ip_changed:${asset.id}:${ip}`, { assetId: asset.id, assetKey: asset.key, name: n.name, src_ip: ip, previousIp: asset.primaryIp }, now, envId)
  }
  await prisma.asset.update({ where: { id: asset.id }, data: { lastSeen: now, ...(ip && !(asset.primaryIp && ips.includes(asset.primaryIp)) ? { primaryIp: ip } : {}) } })
  return asset.id
}

/** Pod IPs: a row per (pod uid, ip), open while the pod reports the IP. An IP another pod now holds is closed for the old pod in the same run. */
async function syncPods(envId: string, pods: K8sSnapshot['pods'], nodeIds: ReadonlyMap<string, string>, now: Date) {
  const want = new Map<string, { p: K8sSnapshot['pods'][number]; ip: string }>()
  for (const p of pods) for (const ip of p.podIPs) want.set(`${p.uid}|${ip}`, { p, ip })
  const have = new Set<string>()
  const gone: string[] = []
  for (const r of await prisma.workloadAddress.findMany({ where: { environmentId: envId, validTo: null } })) {
    const k = `${r.podUid}|${r.ip}`
    if (want.has(k)) have.add(k); else gone.push(r.id)
  }
  if (gone.length) await prisma.workloadAddress.updateMany({ where: { id: { in: gone } }, data: { validTo: now } })
  for (const [k, { p, ip }] of want) {
    if (have.has(k)) continue
    const data = { namespace: p.namespace, pod: p.name, ownerKind: p.ownerKind, ownerName: p.ownerName, nodeAssetId: (p.node && nodeIds.get(p.node)) || null, hostNetwork: p.hostNetwork, validFrom: now, validTo: null }
    // A pod that comes back with the same IP reopens its row (unique per pod uid and ip).
    await prisma.workloadAddress.upsert({ where: { environmentId_podUid_ip: { environmentId: envId, podUid: p.uid, ip } }, create: { environmentId: envId, podUid: p.uid, ip, ...data }, update: data })
  }
}

export async function syncK8s(envId: string, snap: K8sSnapshot, now = new Date()) {
  // A snapshot without nodes is a broken listing, not an empty cluster: it must neither baseline nor close every pod IP.
  if (snap.nodes.length === 0) return
  const baseKey = `dco.k8s.baselined.${envId}`
  const baselined = (await getConfigJson<boolean>(baseKey)) === true
  const nodeIds = new Map<string, string>()
  for (const n of snap.nodes) {
    const id = await syncNode(envId, n, baselined, now)
    nodeIds.set(n.name, id)
    // Readiness feeds the host state machine like a probe: down after 3 consecutive NotReady syncs (about 3 minutes at the 1-minute sync).
    const asset = await live(id)
    if (asset) await observe(asset, { reachable: n.ready === 'True', power: null }, now, 'k8s_inventory')
  }
  await syncPods(envId, snap.pods, nodeIds, now)
  // A node that left the snapshot keeps no open IP binding (its k8s_node alias stays as identity); touch reopens them if it comes back.
  await prisma.assetAddress.updateMany({ where: { source: 'k8s', kind: 'ipv4', validTo: null, asset: { environmentId: envId, kind: 'k8s_node' }, assetId: { notIn: [...nodeIds.values()] } }, data: { validTo: now } })
  if (!baselined) await setConfigJson(baseKey, true)
}
