/**
 * dco_k8s_snapshot: fixed, argument-free, read-only kubectl listings for the DCO
 * inventory (docs/design/dco-visibility.md §5.1). Nothing a caller sends reaches argv.
 *
 * Each listing is paged by kubectl itself (--chunk-size, API continue tokens) and projected
 * narrowly, so the output stays at a few hundred B/pod (custom-columns pads each column to its widest cell): nodes and pods with -o custom-columns (fields
 * that never hold whitespace; the waiting reason is a kubelet CamelCase reason, and one with whitespace fails the pods listing), the Longhorn kinds with tab-separated -o jsonpath (a blank cell
 * is a real value there, and maps print as one-line JSON). jsonpath prints a string raw, so no
 * free-text string is projected: backups carry the whole .status map and recurringJobs the whole .spec map as JSON, parsed per listing. Output is never truncated:
 * the cap is turned off and the 16 MB maxBuffer fails the call loudly instead.
 * PVCs, EndpointSlices and cert-manager Certificates (DCO-F1): PVCs and EndpointSlices use
 * tab-separated jsonpath because a cell can be blank (an empty storageClassName, a slice with
 * no endpoints); custom-columns only for Certificates. EndpointSlice endpoints (not addresses)
 * are counted, never returned. Each is best-effort like Longhorn: a missing CRD or a Forbidden
 * gives a null listing, not a failure. No Secret is ever listed.
 */
import { run } from './run.js'
import { redactSensitive } from './redact.js'

export const CHUNK_SIZE = 250
const LH = ['-n', 'longhorn-system'] as const
const TIMEOUT_MS = 45_000

/** One fixed listing: argv, and how many columns each row must have (anything else is an error). */
interface Listing { name: string; args: string[]; cols: number; tab: boolean }

const list = (name: string, resource: string, columns: string[], ns: readonly string[] = []): Listing => ({
  name, cols: columns.length, tab: false,
  args: ['get', resource, ...ns, ...(ns.length ? [] : ['-A']), `--chunk-size=${CHUNK_SIZE}`, '--no-headers', '-o', `custom-columns=${columns.map((c, i) => `C${i}:${c}`).join(',')}`],
})

// A field starting with `{` is a raw jsonpath expression (a nested range), otherwise a path.
const tabList = (name: string, resource: string, fields: string[], ns: readonly string[] = ['-A']): Listing => ({
  name, cols: fields.length, tab: true,
  args: ['get', resource, ...ns, `--chunk-size=${CHUNK_SIZE}`, '-o', `jsonpath={range .items[*]}${fields.map(f => (f.startsWith('{') ? f : `{${f}}`)).join('{"\\t"}')}{"\\n"}{end}`],
})

const SVC_LABEL = 'kubernetes.io/service-name'
const SVC_HEADLESS = 'service.kubernetes.io/headless'
const SVC_MANAGED_BY = 'endpointslice.kubernetes.io/managed-by'

export const LISTINGS = {
  nodes: list('nodes', 'nodes', ['.metadata.name', '.status.addresses[?(@.type=="InternalIP")].address', '.status.conditions[?(@.type=="Ready")].status', '.spec.unschedulable', '.spec.taints[?(@.key=="node.kubernetes.io/unschedulable")].timeAdded']),
  pods: list('pods', 'pods', [
    '.metadata.uid', '.metadata.namespace', '.metadata.name',
    '.metadata.ownerReferences[?(@.controller==true)].kind', '.metadata.ownerReferences[?(@.controller==true)].name',
    '.spec.nodeName', '.status.podIPs[*].ip', '.spec.hostNetwork',
    // DCO-F2 status: phase, the Ready condition (the node lifecycle controller sets only Ready to False on a lost node) and its transition time, creation time (`since` of a Pending pod), and
    // per-container restart counts and waiting reasons (init containers first; CrashLoopBackOff wins when any container reports it). `[*]` skips absent values.
    '.status.phase', '.status.conditions[?(@.type=="Ready")].status', '.status.conditions[?(@.type=="Ready")].lastTransitionTime', '.metadata.creationTimestamp',
    '.status.containerStatuses[*].restartCount', '.status.initContainerStatuses[*].restartCount',
    '.status.initContainerStatuses[*].state.waiting.reason', '.status.containerStatuses[*].state.waiting.reason',
    // Set while the pod is terminating (draining); F2 must not treat that as unready.
    '.metadata.deletionTimestamp',
  ]),
  pvcs: tabList('pvcs', 'persistentvolumeclaims', ['.metadata.namespace', '.metadata.name', '.status.phase', '.status.capacity.storage', '.spec.storageClassName', '.spec.volumeName']),
  // One "e<ready>," token per endpoint (not per address): etrue, efalse, or a bare e when ready is nil (counts as ready, per the API). A slice with `endpoints: null` gives an empty cell.
  endpointSlices: tabList('endpointSlices', 'endpointslices.discovery.k8s.io', ['.metadata.namespace', '.addressType', '.metadata.labels', '{range .endpoints[*]}{"e"}{.conditions.ready}{","}{end}']),
  certificates: list('certificates', 'certificates.cert-manager.io', ['.metadata.namespace', '.metadata.name', '.status.conditions[?(@.type=="Ready")].status', '.status.notAfter', '.status.renewalTime']),
  backups: tabList('backups', 'backups.longhorn.io', ['.metadata.name', '.status'], LH),
  // DCO-F3 health: state, robustness, desired replica count, one "<podStatus>," token per workload referencing the volume (kubernetesStatus.workloadsStatus), and lastPodRefAt (set once none does).
  volumes: tabList('volumes', 'volumes.longhorn.io', ['.metadata.name', '.spec.size', '.status.actualSize', '.metadata.labels', '.status.state', '.status.robustness', '.spec.numberOfReplicas',
    '{range .status.kubernetesStatus.workloadsStatus[*]}{.podStatus}{","}{end}', '.status.kubernetesStatus.lastPodRefAt'], LH),
  // The Volume status has no replica count, so healthy replicas come from the replica objects (read-only): healthy = healthyAt set, no failedAt, not being deleted and not an inactive (live-migration) replica.
  replicas: tabList('replicas', 'replicas.longhorn.io', ['.spec.volumeName', '.spec.healthyAt', '.spec.failedAt', '.metadata.deletionTimestamp', '.spec.active'], LH),
  recurringJobs: tabList('recurringJobs', 'recurringjobs.longhorn.io', ['.metadata.name', '.spec'], LH),
} as const

const val = (s: string | undefined): string | null => (s === undefined || s === '<none>' || s === '' ? null : s)
const num = (s: string | undefined): number | null => { const v = val(s); return v === null || !/^\d+$/.test(v) ? null : Number(v) }
const csv = (s: string | undefined): string[] => (val(s)?.split(',') ?? [])

/** Rows of a listing: whitespace-separated (custom-columns) or tab-separated (jsonpath), exactly `cols` cells each. A wrong count is an error, never a guess. */
export function rows(out: string, { cols, tab }: Listing): string[][] {
  return out.split('\n').filter(l => (tab ? l : l.trim()) !== '').map(line => {
    const t = tab ? line.split('\t') : line.trim().split(/\s+/)
    if (t.length !== cols) throw new Error(`unparsable kubectl row (${t.length} of ${cols} columns)`)
    return t
  })
}

/** A jsonpath-printed map (one-line JSON) → the object; absent, empty or not a map → null. */
const asMap = (m: unknown): Record<string, unknown> | null =>
  m && typeof m === 'object' && !Array.isArray(m) && Object.keys(m).length ? m as Record<string, unknown> : null
const jsonMap = (s: string | undefined): Record<string, unknown> | null => {
  const v = val(s)
  if (v === null) return null
  try { return asMap(JSON.parse(v)) } catch { throw new Error(`unparsable kubectl map: ${v.slice(0, 40)}`) }
}
const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null)
const numOf = (v: unknown): number | null => num(v === undefined || v === null ? undefined : String(v))

/** A sum of comma-joined counts over the containers; nothing reported (or a non-count) → null. */
const sumCounts = (...cells: Array<string | undefined>): number | null => {
  const parts = cells.flatMap(csv)
  return parts.length === 0 || parts.some(x => !/^\d+$/.test(x)) ? null : parts.reduce((n, x) => n + Number(x), 0)
}
/** CrashLoopBackOff if any container reports it, else the first waiting reason (init containers first). */
const waitingReason = (...cells: Array<string | undefined>): string | null => {
  const reasons = cells.flatMap(csv)
  return reasons.includes('CrashLoopBackOff') ? 'CrashLoopBackOff' : reasons[0] ?? null
}
const triState = (s: string | undefined): boolean | null => (s === 'True' ? true : s === 'False' ? false : null)

const condition = (s: string | undefined): 'True' | 'False' | 'Unknown' | null => (s === 'True' || s === 'False' || s === 'Unknown' ? s : null)

/** The endpoint tokens of one slice: efalse is not ready; etrue or a bare e (nil ready) is ready. */
const endpointCounts = (s: string | undefined): { ready: number; notReady: number } => {
  const t = (s ?? '').split(',').filter(Boolean)
  const notReady = t.filter(x => x === 'efalse').length
  return { ready: t.length - notReady, notReady }
}

export interface Snapshot {
  /** unschedulable: spec.unschedulable (cordoned); the API omits it when false, so a listed node is true or false, never null.
   * unschedulableSince: the node.kubernetes.io/unschedulable taint's timeAdded (stamped by the node lifecycle controller, so a few seconds after the cordon); null when absent. PR #50 does not read it yet. */
  nodes: Array<{ name: string; internalIPs: string[]; ready: 'True' | 'False' | 'Unknown' | null; unschedulable: boolean; unschedulableSince: string | null }>
  /**
   * Status fields are null when kubectl reports none. ready: the Ready condition (all containers ready and readiness gates; False when the node is lost; null while unscheduled).
   * restarts: sum of restartCount over init and regular containers. waiting: CrashLoopBackOff if any container reports it, else the first waiting reason (init containers first).
   * since: creationTimestamp for a Pending pod, else the Ready condition's lastTransitionTime, else creationTimestamp.
   */
  pods: Array<{
    uid: string; namespace: string; name: string; ownerKind: string | null; ownerName: string | null; node: string | null; podIPs: string[]; hostNetwork: boolean
    phase: string | null; ready: boolean | null; restarts: number | null; waiting: string | null; since: string | null
    /** Set while the pod is terminating (draining); null otherwise. */
    deletionTimestamp: string | null
  }>
  /** DCO-F1 listings. Each is null when it failed (CRD absent, Forbidden, too large); none holds a Secret. */
  cluster: {
    ok: boolean
    /** One `<listing>: <reason>` per failed listing, joined by `; `. */
    error?: string
    /** The reason per failed listing, so a consumer need not parse `error`. */
    errors: Partial<Record<'pvcs' | 'endpointSlices' | 'certificates', string>>
    items: {
      /** Usage is not available from kubectl get; Longhorn volumes carry actualSize. */
      pvcs: Array<{ namespace: string; name: string; phase: string | null; capacity: string | null; storageClass: string | null; volume: string | null }> | null
      /**
       * Per Service: endpoints (not addresses) summed over its slices of one address family, then the
       * max across families (a dual-stack Service has one slice per family with the same endpoints).
       * Slices without the service-name label are skipped. notReady includes terminating endpoints
       * (ready=false during a rollout). 0 ready / 0 notReady cannot tell scaled-to-zero apart from
       * no matching pods, so F4 has to handle that case. headless: any slice carries
       * service.kubernetes.io/headless; managedBy comes from the first slice.
       */
      endpointSlices: Array<{ namespace: string; service: string; ready: number; notReady: number; headless: boolean; managedBy: string | null }> | null
      certificates: Array<{ namespace: string; name: string; ready: 'True' | 'False' | 'Unknown' | null; notAfter: string | null; renewalTime: string | null }> | null
    }
  }
  longhorn: {
    ok: boolean
    /** One `<listing>: <reason>` per failed listing, joined by `; `. */
    error?: string
    /** A listing that failed is null, which is not the same as [] (none exist). */
    items: {
      backups: Array<{ name: string; state: string | null; progress: number | null; volume: string | null; size: number | null; createdAt: string | null; messages: Record<string, unknown> | null; error: string | null }> | null
      /**
       * state/robustness: .status.state/.status.robustness; desiredReplicas: .spec.numberOfReplicas; healthyReplicas: the volume's replica
       * objects with healthyAt set and no failedAt, not being deleted and not inactive (null when the replicas listing failed, named in
       * error; ok is unaffected); attachExpected: a workload still references the volume (a non-finished podStatus and no lastPodRefAt),
       * so a detached one is a fault, not a scaled-down workload; a stale workloadsStatus entry is ignored because Longhorn sets
       * lastPodRefAt once no pod uses the volume.
       */
      volumes: Array<{ name: string; size: number | null; actualSize: number | null; recurringJobs: string[]; state: string | null; robustness: string | null; desiredReplicas: number | null; healthyReplicas: number | null; attachExpected: boolean }> | null
      recurringJobs: Array<{ name: string; task: string | null; retain: number | null; groups: string[]; cron: string | null }> | null
    }
  }
}

const reason = (e: unknown): string => {
  const x = e as { stderr?: string; message?: string; killed?: boolean }
  if (x?.killed) return `timed out after ${TIMEOUT_MS / 1000}s`
  const lines = String(x?.stderr || x?.message || e).trim().split('\n')
  return redactSensitive(lines.find(l => /^(error:|Error from server)/.test(l)) ?? lines[0]).slice(0, 200)
}

/** Run one listing and map its rows; every failure (kubectl, timeout, buffer, parse, map) is an Error naming the listing. */
const exec = async <T = string[]>(l: Listing, map: (r: string[]) => T = (r => r) as (r: string[]) => T): Promise<T[]> => {
  try { return rows((await run('kubectl', l.args, { timeoutMs: TIMEOUT_MS, maxOutput: 0 })).stdout, l).map(map) }
  catch (e) { throw new Error(`${l.name}: ${reason(e)}`, { cause: e }) }
}

/**
 * Nodes and pods must succeed (a failure, including output over maxBuffer, rejects).
 * Longhorn and the cluster listings (PVCs, EndpointSlices, cert-manager Certificates) are best-effort:
 * a listing that is absent, forbidden, too large or unparsable is null and its block has ok=false (a failed replicas listing only nulls healthyReplicas and is named in error; ok is unaffected);
 * nodes and pods are still returned.
 */
export async function collectSnapshot(): Promise<Snapshot> {
  const [nodes, pods, cl, lh] = await Promise.all([
    exec(LISTINGS.nodes), exec(LISTINGS.pods),
    Promise.allSettled([
      exec(LISTINGS.pvcs, ([namespace, name, phase, capacity, storageClass, volume]) => ({ namespace, name, phase: val(phase), capacity: val(capacity), storageClass: val(storageClass), volume: val(volume) })),
      exec(LISTINGS.endpointSlices, ([namespace, addressType, labels, endpoints]) => {
        const lb = jsonMap(labels) ?? {}
        return { namespace, addressType, service: str(lb[SVC_LABEL]), headless: SVC_HEADLESS in lb, managedBy: str(lb[SVC_MANAGED_BY]), ...endpointCounts(endpoints) }
      }),
      exec(LISTINGS.certificates, ([namespace, name, ready, notAfter, renewalTime]) => ({
        namespace, name, ready: condition(ready), notAfter: val(notAfter), renewalTime: val(renewalTime),
      })),
    ]),
    Promise.allSettled([
      exec(LISTINGS.backups, ([name, status]) => {
        const st = jsonMap(status) ?? {}
        return { name, state: str(st.state), progress: numOf(st.progress), volume: str(st.volumeName), size: numOf(st.size), createdAt: str(st.backupCreatedAt), messages: asMap(st.messages), error: str(st.error) }
      }),
      exec(LISTINGS.volumes, ([name, size, actualSize, labels, state, robustness, desired, workloads, lastPodRef]) => ({
        name, size: num(size), actualSize: num(actualSize), recurringJobs: Object.keys(jsonMap(labels) ?? {}).filter(k => k.startsWith('recurring-job')),
        state: val(state), robustness: val(robustness), desiredReplicas: num(desired),
        attachExpected: val(lastPodRef) === null && csv(workloads).some(p => p !== '' && p !== 'Succeeded' && p !== 'Failed'),
      })),
      exec(LISTINGS.recurringJobs, ([name, spec]) => {
        const sp = jsonMap(spec) ?? {}
        return { name, task: str(sp.task), retain: numOf(sp.retain), groups: Array.isArray(sp.groups) ? sp.groups.filter((g): g is string => typeof g === 'string' && g !== '') : [], cron: str(sp.cron) }
      }),
      exec(LISTINGS.replicas, ([volume, healthyAt, failedAt, deleting, active]) => ({ volume, healthy: val(healthyAt) !== null && val(failedAt) === null && val(deleting) === null && val(active) !== 'false' })),
    ]),
  ])
  const failures = (rs: PromiseSettledResult<unknown>[]) => rs.flatMap(r => r.status === 'rejected' ? [(r.reason as Error).message] : [])
  const failed = failures(lh.slice(0, 3)), replicaFailed = failures([lh[3]]), clFailed = failures(cl)
  const names = ['pvcs', 'endpointSlices', 'certificates'] as const
  const errors: Snapshot['cluster']['errors'] = {}
  cl.forEach((r, i) => { if (r.status === 'rejected') errors[names[i]] = (r.reason as Error).message })
  const healthy = new Map<string, number>() // volume → healthy replicas, when the replicas listing worked
  if (lh[3].status === 'fulfilled') for (const r of lh[3].value) healthy.set(r.volume, (healthy.get(r.volume) ?? 0) + (r.healthy ? 1 : 0))
  const families = new Map<string, Map<string, { ready: number; notReady: number }>>()
  const services = new Map<string, { namespace: string; service: string; ready: number; notReady: number; headless: boolean; managedBy: string | null }>()
  if (cl[1].status === 'fulfilled') {
    for (const e of cl[1].value) {
      if (e.service === null) continue
      const k = `${e.namespace}/${e.service}`
      const byType = families.get(k) ?? new Map<string, { ready: number; notReady: number }>()
      const f = byType.get(e.addressType) ?? { ready: 0, notReady: 0 }
      f.ready += e.ready; f.notReady += e.notReady
      byType.set(e.addressType, f); families.set(k, byType)
      const cur = services.get(k) ?? { namespace: e.namespace, service: e.service, ready: 0, notReady: 0, headless: false, managedBy: e.managedBy }
      cur.headless ||= e.headless
      services.set(k, cur)
    }
    for (const [k, byType] of families) {
      const cur = services.get(k)!
      for (const f of byType.values()) { cur.ready = Math.max(cur.ready, f.ready); cur.notReady = Math.max(cur.notReady, f.notReady) }
    }
  }
  return {
    nodes: nodes.map(([name, ips, ready, unschedulable, cordonedAt]) => ({ name, internalIPs: csv(ips), ready: condition(ready), unschedulable: unschedulable === 'true', unschedulableSince: val(cordonedAt) })),
    pods: pods.map(([uid, namespace, name, ownerKind, ownerName, node, ips, hostNet, phase, ready, readySince, created, restarts, initRestarts, initWaiting, waiting, deleting]) => ({
      uid, namespace, name, ownerKind: val(ownerKind), ownerName: val(ownerName), node: val(node), podIPs: csv(ips), hostNetwork: hostNet === 'true',
      phase: val(phase), ready: triState(ready), restarts: sumCounts(restarts, initRestarts), waiting: waitingReason(initWaiting, waiting), since: val(phase) === 'Pending' ? val(created) : val(readySince) ?? val(created), deletionTimestamp: val(deleting),
    })),
    cluster: {
      ok: clFailed.length === 0,
      ...(clFailed.length ? { error: clFailed.join('; ') } : {}),
      errors,
      items: {
        pvcs: cl[0].status === 'fulfilled' ? cl[0].value : null,
        endpointSlices: cl[1].status === 'fulfilled' ? [...services.values()] : null,
        certificates: cl[2].status === 'fulfilled' ? cl[2].value : null,
      },
    },
    longhorn: {
      ok: failed.length === 0,
      ...(failed.length || replicaFailed.length ? { error: [...failed, ...replicaFailed].join('; ') } : {}),
      items: {
        backups: lh[0].status === 'fulfilled' ? lh[0].value : null,
        volumes: lh[1].status === 'fulfilled' ? lh[1].value.map(v => ({ ...v, healthyReplicas: lh[3].status === 'fulfilled' ? healthy.get(v.name) ?? 0 : null })) : null,
        recurringJobs: lh[2].status === 'fulfilled' ? lh[2].value : null,
      },
    },
  }
}
