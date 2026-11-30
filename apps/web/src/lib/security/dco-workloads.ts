/**
 * DCO-F2 (docs/design/discord-integration.md §1.4): crash-looping, Pending and unready workloads, and cordoned nodes, read from the
 * `dco_k8s_snapshot` pods and nodes. Read-only; no remediation (F5). One event per owning workload (a Deployment's ReplicaSets
 * collapse into it, so a rollout is one event, never per pod) and episode; Job pods are ignored. Titles are static: names and counts
 * only reach rawEvent. A recovered episode retitles its event. Thresholds come from the settings registry at every run.
 */
import { prisma } from '@/lib/db'
import { getSetting } from '@/lib/settings-registry'
import { emit } from './dco-inventory'
import { getConfigJson, setConfigJson } from './dco-config'
import { fSeverity, type FLevel } from './dco-f-levels'
import type { K8sSnapshot } from './dco-k8s'

type Rule = 'crashloop' | 'pending' | 'unready' | 'cordoned'
const RULES: Record<Rule, { type: string; title: string; level: FLevel }> = {
  crashloop: { type: 'dco.workload.crashloop', title: 'Workload is crash-looping', level: 'high' },
  pending: { type: 'dco.workload.pending', title: 'Workload is pending', level: 'warn' },
  unready: { type: 'dco.workload.unready', title: 'Workload is not ready', level: 'warn' },
  cordoned: { type: 'dco.node.cordoned', title: 'Node is cordoned', level: 'warn' },
}
const RECOVERED = ' (recovered)', MIN = 60_000

/** Pod and node status the gateway adds to its listings (absent on an older gateway: this module then does nothing). `since`: when the pod entered its current phase or readiness. */
export type PodStatus = { phase?: string | null; ready?: boolean | null; restarts?: number | null; waiting?: string | null; since?: string | null }
type Pod = K8sSnapshot['pods'][number] & PodStatus
type Node = K8sSnapshot['nodes'][number] & { unschedulable?: boolean | null }

interface State { restarts: Record<string, number>; bumps: Record<string, Array<[number, number]>>; open: Record<string, { since: string; raised: boolean }> }
interface Hit { rule: Rule; id: string; raw: Record<string, unknown>; since?: number; minutes?: number; mutedUntil?: Date | null }

/** The controller a pod belongs to; null for Job pods. A ReplicaSet is its Deployment (the name minus the template hash). */
export function workloadOf(p: Pick<Pod, 'ownerKind' | 'ownerName' | 'name'>): { kind: string; name: string } | null {
  if (p.ownerKind === 'Job' || p.ownerKind === 'CronJob') return null
  if (p.ownerKind === 'ReplicaSet' && p.ownerName) return { kind: 'Deployment', name: p.ownerName.replace(/-[a-z0-9]+$/, '') }
  return p.ownerKind && p.ownerName ? { kind: p.ownerKind, name: p.ownerName } : { kind: 'Pod', name: p.name }
}

async function plannedWindowOpen(assetId: string): Promise<boolean> {
  const ids = (await prisma.powerWindow.findMany({ where: { assetId }, select: { id: true } })).map(w => w.id)
  return ids.length > 0 && !!(await prisma.powerWindowRun.findFirst({ where: { windowId: { in: ids }, closedAt: null }, select: { id: true } }))
}

export async function syncWorkloads(envId: string, snap: Pick<K8sSnapshot, 'pods' | 'nodes'>, now = new Date()) {
  const pods = snap.pods as Pod[], nodes = snap.nodes as Node[]
  if (!pods.some(p => p.phase !== undefined) && !nodes.some(n => n.unschedulable !== undefined)) return // a gateway without pod and node status: nothing to judge
  const [restartsMax, windowMin, pendingMin, unreadyMin, cordonMin] = await Promise.all(
    ['dco.f.crashLoop.restarts', 'dco.f.crashLoop.windowMinutes', 'dco.f.pending.minutes', 'dco.f.unready.minutes', 'dco.f.cordoned.minutes'].map(k => getSetting<number>(k, { cached: false })))
  const key = `dco.f.workloads.${envId}`, t = now.getTime()
  const prev = await getConfigJson<State>(key)
  const st: State = { restarts: {}, bumps: {}, open: prev?.open ?? {} }
  const hits = new Map<string, Hit>()
  const hit = (rule: Rule, w: string, pod: Pod, raw: Record<string, unknown>, minutes?: number) => {
    const id = `${rule}|${w}`, since = Date.parse(pod.since ?? '') || undefined, h = hits.get(id)
    if (!h) return void hits.set(id, { rule, id, since, minutes, raw: { environmentId: envId, namespace: pod.namespace, pods: [pod.name], ...raw } })
    ;(h.raw.pods as string[]).push(pod.name)
    if (since !== undefined) h.since = Math.min(h.since ?? since, since)
  }
  for (const p of pods) {
    const w = workloadOf(p)
    if (!w || p.phase === undefined || p.phase === 'Succeeded' || p.phase === 'Failed') continue
    const wk = `${p.namespace}/${w.kind}/${w.name}`, raw = { workload: `${w.kind}/${w.name}` }
    const was = prev?.restarts?.[p.uid], now_ = p.restarts ?? 0
    st.restarts[p.uid] = now_
    const bumps = (st.bumps[wk] ??= (prev?.bumps?.[wk] ?? []).filter(([at]) => t - at < windowMin * MIN))
    if (was !== undefined && now_ > was) bumps.push([t, now_ - was])
    const inWindow = bumps.reduce((n, [, d]) => n + d, 0)
    if (p.waiting === 'CrashLoopBackOff' || inWindow >= restartsMax) hit('crashloop', wk, p, { ...raw, restartsInWindow: inWindow, waiting: p.waiting ?? null, restartsMax, windowMin })
    else if (p.phase === 'Pending') hit('pending', wk, p, raw, pendingMin)
    else if (p.phase === 'Running' && p.ready === false) hit('unready', wk, p, raw, unreadyMin)
  }
  for (const n of nodes) {
    if (n.unschedulable !== true) continue
    const asset = await prisma.asset.findUnique({ where: { key: `k8s:${envId}/${n.name}` }, select: { id: true, muteUntil: true } })
    if (asset && await plannedWindowOpen(asset.id)) continue // cordoned for a planned power-down: not counted, the clock starts again after it
    const h = hits.get(`cordoned|${n.name}`) ?? { rule: 'cordoned' as Rule, id: `cordoned|${n.name}`, minutes: cordonMin, raw: { environmentId: envId, node: n.name, assetId: asset?.id ?? null }, mutedUntil: asset?.muteUntil }
    hits.set(h.id, h)
  }
  st.bumps = Object.fromEntries(Object.entries(st.bumps).filter(([, b]) => b.length))
  for (const [id, h] of hits) {
    const e = (st.open[id] ??= { since: new Date(Math.min(h.since ?? t, t)).toISOString(), raised: false })
    if (h.minutes && t - Date.parse(e.since) < h.minutes * MIN) continue
    if (h.mutedUntil && h.mutedUntil > now) continue
    const r = RULES[h.rule]
    await emit(r.type, 'k8s_inventory', await fSeverity(r.level), r.title, `${r.type}:${envId}:${id.split('|')[1]}:${e.since}`, { ...h.raw, since: e.since, minutes: h.minutes ?? null }, now, envId)
    e.raised = true
  }
  for (const [id, e] of Object.entries(st.open)) {
    if (hits.has(id)) continue
    delete st.open[id]
    const r = RULES[id.split('|')[0] as Rule], dk = `${r.type}:${envId}:${id.split('|')[1]}:${e.since}`
    const ev = e.raised ? await prisma.securityEvent.findFirst({ where: { dedupKey: dk, source: 'k8s_inventory' }, select: { type: true, severity: true, rawEvent: true } }) : null
    if (ev) await emit(ev.type, 'k8s_inventory', ev.severity, r.title + RECOVERED, dk, { ...(ev.rawEvent as object), recoveredAt: now }, now, envId)
  }
  await setConfigJson(key, st)
}
