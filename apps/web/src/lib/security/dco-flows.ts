/**
 * DCO flow rollups (docs/design/dco-visibility.md §6): Vector batches in, 5-minute rollups out. Raw records are never stored.
 * Rows are keyed per exporter and never summed across exporters (gateway = flows_edge, node = flows_cluster).
 */
import { z } from 'zod'
import { prisma } from '@/lib/db'
import { DCO_GLOBAL_SOURCES, DCO_ENV_SOURCES } from './dco-sources'
import { byAddress, inCidr, live } from './dco-inventory'
import { getConfigJson, getVlans } from './dco-config'
import { purgeInBatches } from '@/lib/db-purge'

export const BUCKET_SEC = 300
export const OTHER = { dstIp: '0.0.0.0', dstPort: 0, dstName: 'other', proto: 'any' } as const

/** Runtime settings (SystemSetting). `seed` writes these defaults on startup without overwriting an admin's edit. */
export const FLOW_SETTINGS = {
  topN: { key: 'dco.flows.topN', def: 50, min: 1, max: 1000 },
  retention5mDays: { key: 'dco.flows.retention5mDays', def: 30, min: 1, max: 3650 },
  retention1hDays: { key: 'dco.flows.retention1hDays', def: 365, min: 1, max: 3650 },
  batchDedupHours: { key: 'dco.flows.batchDedupHours', def: 24, min: 1, max: 168 },
} as const
export type FlowSettings = { [K in keyof typeof FLOW_SETTINGS]: number }
export const validFlowSetting = (name: keyof typeof FLOW_SETTINGS, v: unknown): v is number => {
  const s = FLOW_SETTINGS[name]
  return Number.isInteger(v) && (v as number) >= s.min && (v as number) <= s.max
}

export async function getFlowSettings(): Promise<FlowSettings> {
  const entries = Object.entries(FLOW_SETTINGS) as [keyof typeof FLOW_SETTINGS, (typeof FLOW_SETTINGS)[keyof typeof FLOW_SETTINGS]][]
  const rows = await prisma.systemSetting.findMany({ where: { key: { in: entries.map(([, s]) => s.key) } } })
  return Object.fromEntries(entries.map(([n, s]) => {
    const raw = rows.find(r => r.key === s.key)?.value
    // The generic settings API stores strings; accept a numeric string like getRetentionDays does.
    const v = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : raw
    return [n, validFlowSetting(n, v) ? v : s.def]
  })) as FlowSettings
}

export async function seedFlowSettings(): Promise<void> {
  for (const s of Object.values(FLOW_SETTINGS)) await prisma.systemSetting.upsert({ where: { key: s.key }, update: {}, create: { key: s.key, value: s.def } })
}

// ── Scope ────────────────────────────────────────────────────────────────────

const PRIVATE_V4 = ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '169.254.0.0/16', '127.0.0.0/8', '100.64.0.0/10']
/** Pod and service CIDRs default to the common Flannel/kubeadm ranges; override with SecurityConfig `dco.clusterCidrs`. */
export const DEFAULT_CLUSTER_CIDRS = ['10.244.0.0/16', '10.96.0.0/12']
export type Scope = 'lan' | 'wan' | 'cluster' | 'intervlan'
export interface ScopeConfig { clusterCidrs: string[]; vlans: Array<{ cidr: string }> }

const isPrivate = (ip: string, cfg: ScopeConfig) => (ip.includes(':') ? /^(fc|fd|fe80|::1$)/i.test(ip) : PRIVATE_V4.some(c => inCidr(ip, c))) || cfg.vlans.some(v => inCidr(ip, v.cidr))

/** cluster: both ends in the pod/service CIDRs; wan: either end outside RFC 1918 and the configured `dco.vlans`; intervlan: private ends in two different `dco.vlans`; else lan. */
export function classifyScope(src: string, dst: string, cfg: ScopeConfig): Scope {
  const inCluster = (ip: string) => cfg.clusterCidrs.some(c => inCidr(ip, c))
  if (inCluster(src) && inCluster(dst)) return 'cluster'
  if (!isPrivate(dst, cfg) || !isPrivate(src, cfg)) return 'wan'
  const vlan = (ip: string) => cfg.vlans.find(v => inCidr(ip, v.cidr))?.cidr
  const [a, b] = [vlan(src), vlan(dst)]
  return a && b && a !== b ? 'intervlan' : 'lan'
}

// ── Batches ──────────────────────────────────────────────────────────────────

const ip = z.string().max(45)
const record = z.object({ ts: z.string().datetime({ offset: true }), src_ip: ip, dst_ip: ip, dst_port: z.number().int().min(0).max(65535), proto: z.union([z.string().max(16), z.number().int().min(0).max(255)]).transform(String), bytes_out: z.number().int().min(0), bytes_in: z.number().int().min(0), packets: z.number().int().min(0).default(0), flows: z.number().int().min(1).default(1) })
export const flowBatchSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('flows'), batch_id: z.string().min(1).max(200), exporter: ip, records: z.array(record).max(5000) }),
  z.object({ type: z.literal('heartbeat'), batch_id: z.string().min(1).max(200), input: z.enum(['syslog', 'coredns', 'goflow2']), last_line_at: z.string().datetime({ offset: true }).nullish() }),
])
export type FlowBatch = z.infer<typeof flowBatchSchema>

/** True when the batch is new. A batch id seen inside the dedup window is a replay; an older leftover row is reclaimed. */
export async function claimBatch(batchId: string, hours: number, now: Date): Promise<boolean> {
  const cutoff = new Date(now.getTime() - hours * 3600_000)
  if (await prisma.flowBatchSeen.findUnique({ where: { batchId } })) {
    return (await prisma.flowBatchSeen.updateMany({ where: { batchId, receivedAt: { lt: cutoff } }, data: { receivedAt: now } })).count === 1
  }
  try { await prisma.flowBatchSeen.create({ data: { batchId, receivedAt: now } }); return true } catch (e) {
    if ((e as { code?: string }).code === 'P2002') return false
    throw e
  }
}
export const releaseBatch = (batchId: string) => prisma.flowBatchSeen.deleteMany({ where: { batchId } })

/** Heartbeat input → the health sources it proves alive. goflow2 maps to none: flows_edge/flows_cluster come from accepted flow batches only. */
const HEARTBEAT_SOURCES: Record<string, string[]> = { syslog: ['udm_ids', 'udm_fw'], coredns: ['dns'], goflow2: [] }

export async function applyHeartbeat(input: string, lastLineAt: string | null | undefined, now: Date): Promise<string[]> {
  if (!lastLineAt) return [] // no line seen yet: nothing to prove, and no health row for an input that never produced one
  const t = new Date(Math.min(new Date(lastLineAt).getTime(), now.getTime()))
  const done: string[] = []
  for (const source of HEARTBEAT_SOURCES[input] ?? []) {
    await prisma.sourceHealth.upsert({ where: { source }, update: { lastSeenAt: t }, create: { source, lastSeenAt: t, staleAfterMs: DCO_GLOBAL_SOURCES[source] } })
    done.push(source)
  }
  return done
}

/** The exporter's address decides the source: a network device → flows_edge (only the gateway exports flows; switches and APs do not),  a node of env E → flows_cluster for E. Anything else is refused. */
export async function resolveExporter(addr: string) {
  const dev = await byAddress('ipv4', addr, { kind: 'network' })
  if (dev) return { source: 'flows_edge' as const, environmentId: null }
  const node = await byAddress('ipv4', addr, { kind: 'k8s_node' })
  return node?.environmentId ? { source: 'flows_cluster' as const, environmentId: node.environmentId } : null
}

export async function touchFlowHealth(x: NonNullable<Awaited<ReturnType<typeof resolveExporter>>>, now: Date) {
  if (x.source === 'flows_edge') await prisma.sourceHealth.upsert({ where: { source: 'flows_edge' }, update: { lastSeenAt: now }, create: { source: 'flows_edge', lastSeenAt: now, staleAfterMs: DCO_GLOBAL_SOURCES.flows_edge } })
  else await prisma.environmentSourceHealth.upsert({ where: { environmentId_source: { environmentId: x.environmentId!, source: 'flows_cluster' } }, update: { lastSeenAt: now }, create: { environmentId: x.environmentId!, source: 'flows_cluster', lastSeenAt: now, staleAfterMs: DCO_ENV_SOURCES.flows_cluster } })
}

// ── Rollup ───────────────────────────────────────────────────────────────────

interface Row { bucketStart: Date; srcIp: string; dstIp: string; dstPort: number; proto: string; scope: string; srcAssetId: string | null; srcWorkload: string | null; dstAssetId: string | null; dstName: string | null; bytesOut: number; bytesIn: number; packets: number; flows: number }
const keyOf = (r: Row) => [r.bucketStart.getTime(), r.srcIp, r.dstIp, r.dstPort, r.proto, r.scope].join('|')
const size = (r: Row) => r.bytesOut + r.bytesIn
const add = (to: Row, r: Row) => { to.bytesOut += r.bytesOut; to.bytesIn += r.bytesIn; to.packets += r.packets; to.flows += r.flows }

/** Keep the `n` largest destinations of one source and bucket; fold the rest into one `other` row per scope. */
export function foldTopN(rows: Row[], n: number): Row[] {
  const isOther = (r: Row) => r.dstIp === OTHER.dstIp && r.dstPort === OTHER.dstPort
  const dsts = rows.filter(r => !isOther(r)).sort((a, b) => size(b) - size(a))
  const out = [...dsts.slice(0, n), ...rows.filter(isOther)]
  for (const r of dsts.slice(n)) {
    let o = out.find(x => isOther(x) && x.scope === r.scope)
    if (!o) out.push((o = { ...r, ...OTHER, dstAssetId: null, bytesOut: 0, bytesIn: 0, packets: 0, flows: 0 }))
    add(o, r)
  }
  return out
}

/** "ns/owner". A ReplicaSet owner is a Deployment's per-rollout child, so its hash suffix is dropped to keep the workload stable across rollouts. */
const workloadOf = (p: { namespace: string; ownerKind: string | null; ownerName: string | null; pod: string }) =>
  `${p.namespace}/${p.ownerKind === 'ReplicaSet' && p.ownerName ? p.ownerName.replace(/-[a-z0-9]{6,10}$/, '') : (p.ownerName ?? p.pod)}`

const at = <T extends { firstSeen?: Date; validFrom?: Date; validTo: Date | null }>(rows: T[], ts: number) =>
  rows.filter(r => (r.firstSeen ?? r.validFrom)!.getTime() <= ts && (!r.validTo || r.validTo.getTime() > ts)).sort((a, b) => (b.firstSeen ?? b.validFrom)!.getTime() - (a.firstSeen ?? a.validFrom)!.getTime())[0]

class DuplicateBatch extends Error {}
const chunks = <T>(xs: T[], n = 500) => Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, (i + 1) * n))
const counters = (r: { bytesOut: unknown; bytesIn: unknown; packets: unknown; flows: unknown }) => `${r.bytesOut}|${r.bytesIn}|${r.packets}|${r.flows}`

/**
 * Fold a flow batch into the 5-minute rollups. Asset and workload are attributed as of each record's time, not today's bindings.
 * The batch id is claimed in the same transaction as the rollup, so a failed ingest leaves no claim and a committed one cannot be replayed:
 * `duplicate` is true (and nothing is written) when the id was seen inside the dedup window.
 */
export async function ingestFlows(batch: Extract<FlowBatch, { type: 'flows' }>, settings: FlowSettings): Promise<{ records: number; rows: number; duplicate?: boolean }> {
  const recs = batch.records.map(r => ({ ...r, t: new Date(r.ts).getTime() }))
  if (!recs.length) return { records: 0, rows: 0 }
  const ips = [...new Set(recs.flatMap(r => [r.src_ip, r.dst_ip]))]
  const lo = new Date(Math.min(...recs.map(r => r.t))), hi = new Date(Math.max(...recs.map(r => r.t)))
  const open = { OR: [{ validTo: null }, { validTo: { gt: lo } }] }
  const bindings = await prisma.assetAddress.findMany({ where: { kind: 'ipv4', value: { in: ips }, firstSeen: { lte: hi }, ...open } })
  const pods = await prisma.workloadAddress.findMany({ where: { ip: { in: ips }, hostNetwork: false, validFrom: { lte: hi }, ...open } })
  const assets = new Map<string, { id: string; name: string } | null>()
  for (const id of new Set(bindings.map(b => b.assetId))) { const a = await live(id); assets.set(id, a && { id: a.id, name: a.name }) }
  const who = (addr: string, t: number) => {
    const pod = at(pods.filter(p => p.ip === addr), t)
    const a = at(bindings.filter(b => b.value === addr), t)
    const asset = a ? assets.get(a.assetId) ?? null : null
    const workload = pod ? workloadOf(pod) : null
    return { assetId: asset?.id ?? pod?.nodeAssetId ?? null, workload, name: workload ?? asset?.name ?? null }
  }
  const cfg: ScopeConfig = { clusterCidrs: (await getConfigJson<string[]>('dco.clusterCidrs')) ?? DEFAULT_CLUSTER_CIDRS, vlans: await getVlans() }

  const merged = new Map<string, Row>()
  for (const r of recs) {
    const [s, d] = [who(r.src_ip, r.t), who(r.dst_ip, r.t)]
    const row: Row = { bucketStart: new Date(Math.floor(r.t / (BUCKET_SEC * 1000)) * BUCKET_SEC * 1000), srcIp: r.src_ip, dstIp: r.dst_ip, dstPort: r.dst_port, proto: r.proto, scope: classifyScope(r.src_ip, r.dst_ip, cfg), srcAssetId: s.assetId, srcWorkload: s.workload, dstAssetId: d.assetId, dstName: d.name, bytesOut: r.bytes_out, bytesIn: r.bytes_in, packets: r.packets, flows: r.flows }
    const have = merged.get(keyOf(row)); if (have) add(have, row); else merged.set(keyOf(row), row)
  }
  const groups = new Map<string, Row[]>()
  for (const r of merged.values()) { const g = `${r.bucketStart.getTime()}|${r.srcIp}`; groups.set(g, [...(groups.get(g) ?? []), r]) }

  let written = 0
  const now = new Date()
  const cutoff = new Date(now.getTime() - settings.batchDedupHours * 3600_000)
  try {
    // One writer per exporter (rows never span exporters): the top-N fold reads then rewrites a source's rows for the bucket.
    await prisma.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`dco-flow-rollup:${batch.exporter}`}::text))`
      if (await tx.flowBatchSeen.findUnique({ where: { batchId: batch.batch_id } })) {
        if ((await tx.flowBatchSeen.updateMany({ where: { batchId: batch.batch_id, receivedAt: { lt: cutoff } }, data: { receivedAt: now } })).count !== 1) throw new DuplicateBatch()
      } else {
        try { await tx.flowBatchSeen.create({ data: { batchId: batch.batch_id, receivedAt: now } }) } catch (e) {
          if ((e as { code?: string }).code === 'P2002') throw new DuplicateBatch() // an aborted Postgres transaction cannot continue, so leave through the catch below
          throw e
        }
      }
      const list = [...groups.values()]
      const baseOf = (g: Row[]) => ({ bucketStart: g[0].bucketStart, bucketSec: BUCKET_SEC, srcIp: g[0].srcIp, exporter: batch.exporter })
      const existing: Row[] = []
      for (const part of chunks(list)) {
        const found = await tx.flowRollup.findMany({ where: { OR: part.map(baseOf) } })
        existing.push(...found.map(o => ({ ...o, bytesOut: Number(o.bytesOut), bytesIn: Number(o.bytesIn), packets: Number(o.packets) }) as Row))
      }
      const creates: Row[] = [], changes: Row[] = [], evicted: Row[] = []
      for (const fresh of list) {
        const { bucketStart, srcIp } = fresh[0]
        const old = existing.filter(o => o.bucketStart.getTime() === bucketStart.getTime() && o.srcIp === srcIp)
        const before = new Map(old.map(o => [keyOf(o), counters(o)] as const))
        const all = new Map(old.map(o => [keyOf(o), o] as const))
        for (const r of fresh) { const o = all.get(keyOf(r)); if (o) add(o, r); else all.set(keyOf(r), { ...r }) }
        const final = foldTopN([...all.values()], settings.topN)
        const keep = new Set(final.map(keyOf))
        evicted.push(...old.filter(o => !keep.has(keyOf(o))))
        for (const r of final) { const b = before.get(keyOf(r)); if (b === undefined) creates.push(r); else if (b !== counters(r)) changes.push(r) }
        written += final.length
      }
      const dbRow = (r: Row) => ({ ...r, bucketSec: BUCKET_SEC, exporter: batch.exporter, bytesOut: BigInt(r.bytesOut), bytesIn: BigInt(r.bytesIn), packets: BigInt(r.packets) })
      for (const part of chunks(evicted)) await tx.flowRollup.deleteMany({ where: { OR: part.map(o => ({ bucketStart: o.bucketStart, bucketSec: BUCKET_SEC, srcIp: o.srcIp, exporter: batch.exporter, dstIp: o.dstIp, dstPort: o.dstPort, proto: o.proto, scope: o.scope })) } })
      for (const part of chunks(creates)) await tx.flowRollup.createMany({ data: part.map(dbRow) })
      for (const r of changes) {
        const data = dbRow(r)
        await tx.flowRollup.upsert({ where: { bucketStart_bucketSec_srcIp_dstIp_dstPort_proto_exporter_scope: { bucketStart: r.bucketStart, bucketSec: BUCKET_SEC, srcIp: r.srcIp, dstIp: r.dstIp, dstPort: r.dstPort, proto: r.proto, exporter: batch.exporter, scope: r.scope } }, create: data, update: data })
      }
    }, { timeout: 60_000, maxWait: 15_000 })
  } catch (e) {
    if (e instanceof DuplicateBatch) return { records: 0, rows: 0, duplicate: true }
    throw e
  }
  return { records: recs.length, rows: written }
}

/** Retention for the flow tables; called by security-retention-daily. The 1-hour rollup job is a follow-up, but its retention is enforced here. Deletes run in batches. */
export async function purgeFlowData(now = new Date()) {
  const s = await getFlowSettings()
  const ago = (ms: number) => new Date(now.getTime() - ms)
  const rollups5m = await purgeInBatches('FlowRollup', `"bucketSec" = ${BUCKET_SEC} AND "bucketStart" < $1`, ago(s.retention5mDays * 86400_000))
  const rollups1h = await purgeInBatches('FlowRollup', `"bucketSec" = 3600 AND "bucketStart" < $1`, ago(s.retention1hDays * 86400_000))
  const batches = await purgeInBatches('FlowBatchSeen', `"receivedAt" < $1`, ago(s.batchDedupHours * 3600_000))
  return { rollups5m, rollups1h, batches }
}
