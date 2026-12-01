/**
 * DCO-F3 (docs/design/discord-integration.md §1.4): PVC and Longhorn volume rules over the `dco_k8s_snapshot`. Read-only; no remediation (F5).
 * `dco.pvc.pending` / `lost` (phase held for `dco.f.pvc.graceMinutes`), `dco.pvc.full` (warn / critical at `dco.f.pvc.warnPct` / `criticalPct`),
 * `dco.longhorn.volume_degraded` / `faulted` / `detached`. One event per PVC or volume and episode (a full PVC adds one more event each time usage crosses criticalPct),
 * titles static (names and numbers only reach rawEvent), the episode retitled when it ends. A target that gets worse (pending to lost, degraded to
 * faulted) stays one episode: the milder event is not retitled while the worse one is open, and the worse one's grace counts from the first bad poll. Thresholds are read from the settings registry at every run; severity comes from fSeverity.
 * "Full" is judged only for Longhorn-backed PVCs (the Longhorn volume named like the PVC's volume: actualSize over size). Any other storage class
 * has no usage in the snapshot, so it is skipped and never claimed full (the design's DCO Q1: kubelet volume stats).
 * A listing that failed (null) is not judged and its open episodes are kept as they are, so a failed poll neither raises nor recovers anything. A
 * listing that is OK but empty, or whose volumes carry no VolumeHealth fields (a gateway rolled back), judges nothing as bad and closes what is open.
 * Known false positive: a Pending claim on a WaitForFirstConsumer storage class with no consumer (scaled to zero, or made ahead of its workload) is
 * reported; skipping it needs the StorageClass volumeBindingMode in the gateway snapshot (a follow-up gateway PR), then those claims are skipped.
 */
import { prisma } from '@/lib/db'
import { getSetting } from '@/lib/settings-registry'
import { emit } from './dco-inventory'
import { getConfigJson, setConfigJson } from './dco-config'
import { fSeverity, type FLevel } from './dco-f-levels'
import type { K8sSnapshot } from './dco-k8s'

type Kind = 'pending' | 'lost' | 'full' | 'degraded' | 'faulted' | 'detached'
const RULES: Record<Kind, { type: string; title: string; level: FLevel }> = {
  pending: { type: 'dco.pvc.pending', title: 'Volume claim is pending', level: 'warn' },
  lost: { type: 'dco.pvc.lost', title: 'Volume claim is lost', level: 'critical' },
  full: { type: 'dco.pvc.full', title: 'Volume claim is nearly full', level: 'warn' }, // the level of a hit is the usage's
  degraded: { type: 'dco.longhorn.volume_degraded', title: 'Longhorn volume is degraded', level: 'warn' },
  faulted: { type: 'dco.longhorn.volume_faulted', title: 'Longhorn volume is faulted', level: 'critical' },
  detached: { type: 'dco.longhorn.volume_detached', title: 'Longhorn volume is detached', level: 'high' },
}
const GROUP: Record<Kind, 'pvc' | 'full' | 'volume'> = { pending: 'pvc', lost: 'pvc', full: 'full', degraded: 'volume', faulted: 'volume', detached: 'volume' }
const RECOVERED = ' (recovered)', MIN = 60_000

export interface PvcRow { namespace: string; name: string; phase: string | null; capacity: string | null; storageClass: string | null; volume: string | null }
/**
 * Longhorn volume health the gateway must add to its `volumes` listing (the contract, sent by the gateway's volumes and replicas listings; a gateway without them: the three Longhorn rules judge nothing).
 * `state` = .status.state (attached, detached, attaching…); `robustness` = .status.robustness (healthy, degraded, faulted, unknown);
 * `desiredReplicas` = .spec.numberOfReplicas; `healthyReplicas` = the volume's replicas (replicas.longhorn.io with spec.volumeName = the volume) that have spec.healthyAt set and
 * spec.failedAt empty, i.e. rebuilt and in RW mode (a rebuilding or failed replica is not healthy); `attachExpected` = a non-terminated pod in the
 * snapshot mounts the PVC bound to this volume (not Longhorn kubernetesStatus.workloadsStatus, which keeps the last pod's reference).
 */
export interface VolumeHealth { state?: string | null; robustness?: string | null; desiredReplicas?: number | null; healthyReplicas?: number | null; attachExpected?: boolean | null }

interface Open { since: string; keys: string[] } // keys: the dedupKeys of the episode still open (a full PVC adds one per critical crossing; a critical key retitled on a drop to warn is removed)
type State = { open: Record<string, Open> }
interface Hit { kind: Kind; target: string; level: FLevel; minutes: number; raw: Record<string, unknown> }

const dedupKey = (envId: string, kind: Kind, target: string, since: string, level: FLevel) => `${RULES[kind].type}:${envId}:${target}:${since}${kind === 'full' && level === 'critical' ? ':critical' : ''}`

export async function syncStorage(envId: string, snap: Pick<K8sSnapshot, 'cluster' | 'longhorn'>, now = new Date()) {
  const pvcs = snap.cluster?.items?.pvcs ?? null, vols = snap.longhorn?.items?.volumes ?? null
  const judged = { pvc: !!pvcs, full: !!pvcs && !!vols, volume: !!vols }
  const hasHealth = !!vols?.some(v => v.robustness !== undefined) // an OK listing without the fields judges no volume, so its open episodes close
  if (!judged.pvc && !judged.full && !judged.volume) return
  const [warnPct, criticalPct, graceMin, degradedMin] = await Promise.all(
    ['dco.f.pvc.warnPct', 'dco.f.pvc.criticalPct', 'dco.f.pvc.graceMinutes', 'dco.f.longhornDegraded.minutes'].map(k => getSetting<number>(k, { cached: false })))
  const key = `dco.k8s.storage.${envId}`, t = now.getTime()
  const st: State = { open: (await getConfigJson<State>(key))?.open ?? {} }
  const hits = new Map<string, Hit>()
  const hit = (h: Hit) => hits.set(`${h.kind}|${h.target}`, h)
  const lh = new Map((vols ?? []).map(v => [v.name, v]))
  for (const p of pvcs ?? []) {
    const target = `${p.namespace}/${p.name}`, raw = { environmentId: envId, namespace: p.namespace, pvc: p.name, phase: p.phase, storageClass: p.storageClass, volume: p.volume }
    if (p.phase === 'Pending' || p.phase === 'Lost') {
      const kind = p.phase === 'Lost' ? 'lost' : 'pending'
      hit({ kind, target, level: RULES[kind].level, minutes: graceMin, raw: { ...raw, minutes: graceMin } })
      continue
    }
    const v = judged.full && p.volume ? lh.get(p.volume) : undefined // not Longhorn-backed: no usage, so never claimed full
    if (!v?.size || v.actualSize == null) continue
    // An open episode is held while usage is at most 2 points below warnPct (it closes once usage is under warnPct - 2), so usage hovering around warnPct does not close and reopen it.
    const held = st.open[`full|${target}`] && v.actualSize * 100 >= (warnPct - 2) * v.size
    const level: FLevel | null = v.actualSize * 100 >= criticalPct * v.size ? 'critical' : v.actualSize * 100 >= warnPct * v.size || held ? 'warn' : null
    if (level) hit({ kind: 'full', target, level, minutes: 0, raw: { ...raw, actualSize: v.actualSize, size: v.size, usedPct: Math.round(v.actualSize * 1000 / v.size) / 10, warnPct, criticalPct } })
  }
  for (const v of hasHealth ? vols! : []) {
    const raw = { environmentId: envId, volume: v.name, state: v.state ?? null, robustness: v.robustness ?? null, desiredReplicas: v.desiredReplicas ?? null, healthyReplicas: v.healthyReplicas ?? null }
    // Degraded means fewer healthy replicas than the volume asks for: a media volume made with one replica by design is healthy at 1 of 1, so compare
    // the volume's own count and never a fixed 3. Without counts the robustness decides; with counts, robustness 'degraded' also counts when the
    // volume wants more than one replica (a rebuilding replica is not healthy, but never let a one-replica volume raise).
    const counted = v.desiredReplicas != null && v.healthyReplicas != null
    const kind: Kind | null = v.robustness === 'faulted' ? 'faulted'
      : v.state === 'attached' && (counted ? v.healthyReplicas! < v.desiredReplicas! || (v.robustness === 'degraded' && v.desiredReplicas! > 1) : v.robustness === 'degraded') ? 'degraded'
        : v.state != null && v.state !== 'attached' && v.attachExpected === true ? 'detached' : null
    if (kind) hit({ kind, target: v.name, level: RULES[kind].level, minutes: kind === 'faulted' ? 0 : degradedMin, raw: { ...raw, minutes: kind === 'faulted' ? 0 : degradedMin } })
  }
  const retitle = async (dk: string, kind: Kind) => { // an episode that never passed its grace raised nothing and has nothing to retitle
    const ev = await prisma.securityEvent.findFirst({ where: { dedupKey: dk, source: 'k8s_inventory' }, select: { type: true, severity: true, rawEvent: true } })
    if (ev) await emit(ev.type, 'k8s_inventory', ev.severity, RULES[kind].title + RECOVERED, dk, { ...(ev.rawEvent as object), recoveredAt: now }, now, envId)
  }
  const targetOf = (id: string) => id.slice(id.indexOf('|') + 1)
  for (const [id, h] of hits) {
    let e = st.open[id]
    if (!e) { // a target that got worse keeps counting its grace from the first bad poll of the group
      const first = Object.entries(st.open).filter(([o]) => targetOf(o) === h.target && GROUP[o.split('|')[0] as Kind] === GROUP[h.kind]).map(([, x]) => x.since).sort()[0]
      e = st.open[id] = { since: first ?? now.toISOString(), keys: [] }
    }
    if (t - Date.parse(e.since) < h.minutes * MIN) continue
    if (h.kind === 'full' && h.level === 'warn') for (const dk of e.keys.filter(k => k.includes(':critical'))) { // usage fell from critical to warn
      await retitle(dk, 'full'); e.keys.splice(e.keys.indexOf(dk), 1)
    }
    // each critical crossing within one full episode gets its own key (timestamped), so a second crossing after a drop to warn is a new event, not a reuse of the retitled one
    const dk = h.kind === 'full' && h.level === 'critical'
      ? e.keys.find(k => k.includes(':critical')) ?? `${dedupKey(envId, h.kind, h.target, e.since, h.level)}:${now.toISOString()}`
      : dedupKey(envId, h.kind, h.target, e.since, h.level)
    await emit(RULES[h.kind].type, 'k8s_inventory', await fSeverity(h.level), RULES[h.kind].title, dk, { ...h.raw, since: e.since }, now, envId)
    if (!e.keys.includes(dk)) e.keys.push(dk)
  }
  for (const [id, e] of Object.entries(st.open)) {
    const kind = id.split('|')[0] as Kind
    if (hits.has(id) || !judged[GROUP[kind]] || [...hits.values()].some(h => h.target === targetOf(id) && GROUP[h.kind] === GROUP[kind])) continue
    delete st.open[id]
    for (const dk of e.keys) await retitle(dk, kind)
  }
  await setConfigJson(key, st)
}
