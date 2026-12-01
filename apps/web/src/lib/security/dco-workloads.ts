/**
 * DCO-F2 (docs/design/discord-integration.md §1.4): crash-looping, Pending and unready workloads, and cordoned nodes, read from the
 * `dco_k8s_snapshot` pods and nodes. Read-only; no remediation (F5). One event per owning workload (a Deployment's ReplicaSets
 * collapse into it, so a rollout is one event, never per pod) and episode; completed pods are ignored. Titles are static: names and
 * counts only reach rawEvent. A recovered episode retitles its event. Thresholds come from the settings registry at every run.
 * INERT until the gateway's `dco_k8s_snapshot` sends the pod and node status fields (see PodStatus): today's listings carry none of
 * them, so every run returns before judging anything.
 */
import { prisma } from '@/lib/db'
import { getSetting } from '@/lib/settings-registry'
import { byAddress, emit, live } from './dco-inventory'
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

/**
 * Pod and node status the gateway must add to its listings (the contract; absent today: this module then does nothing).
 * Pods: `phase` = .status.phase; `ready` = the Ready condition as a boolean; `restarts` = the sum of restartCount over containerStatuses
 * and initContainerStatuses; `waiting` = the waiting reasons of all containers and init containers, comma-joined (or true/false when
 * only CrashLoopBackOff is reported), null when none waits; `since` = the Ready condition's lastTransitionTime for an unready pod,
 * the creationTimestamp (or PodScheduled transition) for a Pending one. Used for Pending and unready only.
 * `deletionTimestamp` = .metadata.deletionTimestamp: a terminating (draining) pod is skipped until its deletion deadline is more than
 * dco.f.unready.minutes past, so a rollout or node drain is no unready workload but a pod stuck terminating (lost node, finalizer) still is;
 * an unready or crash-loop episode already raised stays open while its pod drains.
 * Nodes: `unschedulable` = .spec.unschedulable.
 */
export type PodStatus = { phase?: string | null; ready?: boolean | null; restarts?: number | null; waiting?: string | boolean | null; since?: string | null; deletionTimestamp?: string | null }
type Pod = K8sSnapshot['pods'][number] & PodStatus
type Node = K8sSnapshot['nodes'][number] & { unschedulable?: boolean | null }

interface PodState { w: string; r: number; at: number; bo: boolean; bumps: Array<[number, number]> }
interface Open { since: string; raised: boolean }
interface State { pods: Record<string, PodState>; open: Record<string, Open> }
interface Hit { rule: Rule; id: string; raw: Record<string, unknown>; since?: number; minutes?: number; mutedUntil?: Date | null }

/** The controller a pod belongs to. A ReplicaSet is its Deployment (the name minus a pod-template-hash suffix); a static (mirror) pod is its own workload. */
export function workloadOf(p: Pick<Pod, 'ownerKind' | 'ownerName' | 'name'>): { kind: string; name: string } {
  if (p.ownerKind === 'Node') return { kind: 'Pod', name: p.name }
  if (p.ownerKind === 'ReplicaSet' && p.ownerName) {
    const m = /^(.+)-[bcdfghjklmnpqrstvwxz2456789]{5,10}$/.exec(p.ownerName)
    return m ? { kind: 'Deployment', name: m[1] } : { kind: 'ReplicaSet', name: p.ownerName }
  }
  return p.ownerKind && p.ownerName ? { kind: p.ownerKind, name: p.ownerName } : { kind: 'Pod', name: p.name }
}

const backingOff = (w: PodStatus['waiting']) => w === true || (typeof w === 'string' && w.split(',').map(x => x.trim()).includes('CrashLoopBackOff'))
const dedupKeyOf = (envId: string, id: string, e: Open) => `${RULES[id.split('|')[0] as Rule].type}:${envId}:${id.split('|')[1]}:${e.since}`

async function plannedWindowOpen(assetId: string): Promise<boolean> {
  const ids = (await prisma.powerWindow.findMany({ where: { assetId }, select: { id: true } })).map(w => w.id)
  return ids.length > 0 && !!(await prisma.powerWindowRun.findFirst({ where: { windowId: { in: ids }, closedAt: null }, select: { id: true } }))
}

/** Retitle the event of a raised episode that ended. */
async function recover(envId: string, id: string, e: Open, now: Date) {
  if (!e.raised) return
  const dk = dedupKeyOf(envId, id, e)
  const ev = await prisma.securityEvent.findFirst({ where: { dedupKey: dk, source: 'k8s_inventory' }, select: { type: true, severity: true, rawEvent: true } })
  if (ev) await emit(ev.type, 'k8s_inventory', ev.severity, RULES[id.split('|')[0] as Rule].title + RECOVERED, dk, { ...(ev.rawEvent as object), recoveredAt: now }, now, envId)
}

export async function syncWorkloads(envId: string, snap: Pick<K8sSnapshot, 'pods' | 'nodes'>, now = new Date()) {
  const pods = snap.pods as Pod[], nodes = snap.nodes as Node[]
  const key = `dco.k8s.workloads.${envId}`, t = now.getTime()
  const prev = await getConfigJson<State>(key)
  if (!pods.some(p => p.phase !== undefined) && !nodes.some(n => n.unschedulable !== undefined)) { // a gateway without pod and node status: nothing to judge
    if (prev && Object.keys(prev.open ?? {}).length) { // it stopped sending it: close what is open instead of freezing it
      for (const [id, e] of Object.entries(prev.open)) await recover(envId, id, e, now)
      await setConfigJson(key, { pods: {}, open: {} })
    }
    return
  }
  const [restartsMax, windowMin, pendingMin, unreadyMin, cordonMin] = await Promise.all(
    ['dco.f.crashLoop.restarts', 'dco.f.crashLoop.windowMinutes', 'dco.f.pending.minutes', 'dco.f.unready.minutes', 'dco.f.cordoned.minutes'].map(k => getSetting<number>(k, { cached: false })))
  const st: State = { pods: {}, open: prev?.open ?? {} }
  const hits = new Map<string, Hit>(), kept = new Set<string>() // kept: episodes still open that are not re-raised this run
  const hit = (rule: Rule, w: string, pod: Pod, raw: Record<string, unknown>, minutes?: number) => {
    const id = `${rule}|${w}`, since = rule === 'pending' || rule === 'unready' ? Date.parse(pod.since ?? '') || undefined : undefined, h = hits.get(id)
    if (!h) return void hits.set(id, { rule, id, since, minutes, raw: { environmentId: envId, namespace: pod.namespace, pods: [pod.name], ...raw } })
    ;(h.raw.pods as string[]).push(pod.name)
    if (typeof raw.restartsInWindow === 'number') h.raw.restartsInWindow = Math.max(h.raw.restartsInWindow as number, raw.restartsInWindow)
    if (since !== undefined) h.since = Math.min(h.since ?? since, since)
  }
  for (const p of pods) {
    const w = workloadOf(p), wk = `${p.namespace}/${w.kind}/${w.name}`
    if (p.phase === undefined || p.phase === 'Succeeded' || p.phase === 'Failed') continue
    if (p.deletionTimestamp != null && !(Date.parse(p.deletionTimestamp) < t - unreadyMin * MIN)) {
      const old = prev?.pods?.[p.uid]
      if (old) st.pods[p.uid] = old
      if (p.phase === 'Running' && p.ready === false && st.open[`unready|${wk}`]?.raised) kept.add(`unready|${wk}`)
      if ((backingOff(p.waiting) || old?.bumps.some(([at]) => t - at < windowMin * MIN)) && st.open[`crashloop|${wk}`]?.raised) kept.add(`crashloop|${wk}`)
      continue
    }
    const raw = { workload: `${w.kind}/${w.name}` }
    // Restarts are counted per pod; a gap longer than the window (job or gateway down) re-baselines instead of counting as a burst.
    const old = prev?.pods?.[p.uid], fresh = !old || t - old.at > windowMin * MIN, restarts = p.restarts ?? 0, bo = backingOff(p.waiting)
    const bumps = fresh ? [] : old.bumps.filter(([at]) => t - at < windowMin * MIN)
    if (!fresh && restarts > old.r) bumps.push([t, restarts - old.r])
    st.pods[p.uid] = { w: wk, r: restarts, at: t, bo, bumps }
    const inWindow = bumps.reduce((n, [, d]) => n + d, 0), id = `crashloop|${wk}`
    // CrashLoopBackOff shows after the first crash: it raises only with a second restart or on a second poll in a row.
    if (inWindow >= restartsMax || (bo && (inWindow >= 2 || (!fresh && old.bo)))) hit('crashloop', wk, p, { ...raw, restartsInWindow: inWindow, waiting: p.waiting ?? null, restartsMax, windowMin })
    else if ((inWindow > 0 || bo) && st.open[id]) kept.add(id) // between two backoffs: the episode lasts while a restart is in the window
    else if (p.phase === 'Pending') hit('pending', wk, p, raw, pendingMin)
    else if (p.phase === 'Running' && p.ready === false) hit('unready', wk, p, raw, unreadyMin)
  }
  for (const n of nodes) {
    if (n.unschedulable !== true) continue
    const keyed = await prisma.asset.findUnique({ where: { key: `k8s:${envId}/${n.name}` }, select: { id: true } })
    const asset = (await byAddress('k8s_node', `${envId}/${n.name}`)) ?? (keyed ? await live(keyed.id) : null)
    if (asset && await plannedWindowOpen(asset.id)) { // cordoned for a planned power-down: not counted, the clock starts again after it
      if (st.open[`cordoned|${n.name}`]?.raised) kept.add(`cordoned|${n.name}`)
      continue
    }
    const h = hits.get(`cordoned|${n.name}`) ?? { rule: 'cordoned' as Rule, id: `cordoned|${n.name}`, minutes: cordonMin, raw: { environmentId: envId, node: n.name, assetId: asset?.id ?? null }, mutedUntil: asset?.muteUntil }
    hits.set(h.id, h)
  }
  for (const [id, h] of hits) {
    const e = (st.open[id] ??= { since: new Date(Math.min(h.since ?? t, t)).toISOString(), raised: false })
    if (h.minutes && t - Date.parse(e.since) < h.minutes * MIN) continue
    if (h.mutedUntil && h.mutedUntil > now) continue
    const r = RULES[h.rule]
    await emit(r.type, 'k8s_inventory', await fSeverity(r.level), r.title, dedupKeyOf(envId, id, e), { ...h.raw, since: e.since, minutes: h.minutes ?? null }, now, envId)
    e.raised = true
  }
  for (const [id, e] of Object.entries(st.open)) {
    if (hits.has(id) || kept.has(id)) continue
    delete st.open[id]
    await recover(envId, id, e, now)
  }
  await setConfigJson(key, st)
}
