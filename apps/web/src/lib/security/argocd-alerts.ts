/**
 * Argo CD alerting. Reads the Application state the gateway's ArgoCDWatcher already reports into
 * Environment.metadata.argocd (no cluster access, no Argo CD token) and raises one SecurityEvent per
 * (app, condition, episode). A condition must hold for its grace period before it alerts; when it clears,
 * the same event is retitled "(recovered)" - and an episode that never alerted raises nothing.
 * Titles are static: app names, messages and resource names only go into rawEvent.
 */
import { prisma } from '@/lib/db'
import { emit } from './dco-inventory'
import { getConfigJson, setConfigJson } from './dco-config'

const MIN = 60_000
/** The watcher re-sends at least every 3.5 min; data older than this means the watcher (source) is unhealthy. */
export const ARGOCD_STALE_MS = 10 * MIN

export interface ArgoResource { kind: string; name: string; namespace?: string; status?: string; health?: string; message?: string }
export interface ArgoApp {
  name: string; namespace?: string; project?: string; syncStatus: string; healthStatus: string; revision?: string; message?: string
  operation?: { phase: string; message?: string; startedAt?: string | null; finishedAt?: string | null; revision?: string | null } | null
  resources?: ArgoResource[]; images?: string[]
}
export interface ArgoMeta { reportedAt?: string; applications?: ArgoApp[] }

/**
 * Severity: Degraded/Missing = the service is impaired (70, opens an incident via the argocd_app rule);
 * a failed sync = delivery blocked, the old version still serves (60, incident); OutOfSync = drift or slow delivery (50, event only);
 * Unknown = lost visibility (30); Suspended = informational (20).
 */
export const CONDITIONS = {
  sync_failed: { graceMin: 0, severity: 60, title: 'Argo CD sync operation failed' },
  degraded: { graceMin: 5, severity: 70, title: 'Argo CD application degraded' },
  missing: { graceMin: 5, severity: 70, title: 'Argo CD application missing' },
  out_of_sync: { graceMin: 10, severity: 50, title: 'Argo CD application out of sync' },
  unknown: { graceMin: 10, severity: 30, title: 'Argo CD application state unknown' },
} as const
type Cond = keyof typeof CONDITIONS
/** Per app: when each condition started (and `suspended`). An app entry existing at all means it was seen before. */
type State = Record<string, Record<string, string>>

const bad = (r: ArgoResource) => (r.status && r.status !== 'Synced') || (r.health && r.health !== 'Healthy')
const clip = (s: unknown) => (typeof s === 'string' ? s.slice(0, 500) : '')

export function conditionsOf(a: ArgoApp): Cond[] {
  const c: Cond[] = []
  if (a.operation?.phase === 'Failed' || a.operation?.phase === 'Error') c.push('sync_failed')
  if (a.healthStatus === 'Degraded') c.push('degraded')
  if (a.healthStatus === 'Missing') c.push('missing')
  if (a.syncStatus === 'OutOfSync') c.push('out_of_sync')
  if (a.syncStatus === 'Unknown' || a.healthStatus === 'Unknown') c.push('unknown')
  return c
}

/** Which resources make the app unhealthy; a child Application (app-of-apps) is followed to its own causes, two levels deep. */
export function causesOf(a: ArgoApp, byName: ReadonlyMap<string, ArgoApp>, depth = 0): object[] {
  return (a.resources ?? []).filter(bad).slice(0, 5).map(r => {
    const child = r.kind === 'Application' && depth < 2 ? byName.get(r.name) : undefined
    return { kind: r.kind, name: r.name, namespace: r.namespace, status: r.status, health: r.health, message: clip(r.message), ...(child ? { child: { app: child.name, syncStatus: child.syncStatus, healthStatus: child.healthStatus, message: clip(child.message), causes: causesOf(child, byName, depth + 1) } } : {}) }
  })
}

/** One environment's evaluation. 'skipped' = no Argo CD data, 'stale' = the watcher stopped reporting (the source-health row alerts; no app state is judged from old data). */
export async function evaluateArgoCD(env: { id: string; metadata: unknown }, now: Date): Promise<'skipped' | 'stale' | 'ok'> {
  const meta = ((env.metadata ?? {}) as { argocd?: ArgoMeta }).argocd
  const apps = Array.isArray(meta?.applications) ? meta.applications.filter(a => a && typeof a.name === 'string') : []
  const reportedAt = meta?.reportedAt ? Date.parse(meta.reportedAt) : NaN
  if (!apps.length || Number.isNaN(reportedAt)) return 'skipped'
  if (now.getTime() - reportedAt > ARGOCD_STALE_MS) return 'stale'

  const stateKey = `argocd.alerts.${env.id}`
  const prev = (await getConfigJson<State>(stateKey)) ?? {}
  const grace = { ...Object.fromEntries(Object.entries(CONDITIONS).map(([k, v]) => [k, v.graceMin])), ...(await getConfigJson<Partial<Record<Cond, number>>>('argocd.graceMin')) } as Record<Cond, number>
  const byName = new Map(apps.map(a => [a.name, a]))
  const next: State = {}
  for (const name of new Set([...Object.keys(prev), ...byName.keys()])) {
    const a = byName.get(name), was = prev[name]
    const cur = a ? conditionsOf(a) : [] // an app that left the list resolves its alerts
    const mine: Record<string, string> = {}
    const raw = (cond: string, since: string) => ({ environmentId: env.id, app: name, condition: cond, since, project: a?.project, namespace: a?.namespace, syncStatus: a?.syncStatus, healthStatus: a?.healthStatus, revision: a?.revision, message: clip(a?.message), operation: a?.operation ?? null, causes: a ? causesOf(a, byName) : [], removed: !a })
    for (const cond of Object.keys(CONDITIONS) as Cond[]) {
      const { severity, title } = CONDITIONS[cond]
      const since = was?.[cond] ?? (cur.includes(cond) ? ((cond === 'sync_failed' && a?.operation?.finishedAt) || now.toISOString()) : undefined)
      if (!since) continue
      const dedupKey = `argocd.app:${env.id}:${name}:${cond}:${since}`
      if (cur.includes(cond)) {
        mine[cond] = since
        if (now.getTime() - Date.parse(since) >= grace[cond] * MIN) await emit(`argocd.app.${cond}`, 'argocd', severity, title, dedupKey, raw(cond, since), now, env.id)
      } else if (await prisma.securityEvent.findFirst({ where: { dedupKey, source: 'argocd' }, select: { id: true } })) {
        await emit(`argocd.app.${cond}`, 'argocd', severity, `${title} (recovered)`, dedupKey, { ...raw(cond, since), recoveredAt: now }, now, env.id)
      }
    }
    // Suspended is informational: one low event when a known app becomes suspended, none for one already suspended when first seen.
    if (a?.healthStatus === 'Suspended') {
      mine.suspended = was?.suspended ?? now.toISOString()
      if (was && !was.suspended) await emit('argocd.app.suspended', 'argocd', 20, 'Argo CD application suspended', `argocd.app:${env.id}:${name}:suspended:${mine.suspended}`, raw('suspended', mine.suspended), now, env.id)
    }
    if (a) next[name] = mine
  }
  await setConfigJson(stateKey, next)
  return 'ok'
}
