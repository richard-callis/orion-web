/**
 * End-to-end deployment status of one Argo CD Application, from the state the gateway watcher already cached in
 * Environment.metadata.argocd. Read-only: it never reaches the cluster or Argo CD, so it is cheap to poll
 * (changes arrive within ~1 min; unchanged state is re-sent about every 4 min; stale after 10 min; `ageSec` says how old).
 */
import { ARGOCD_STALE_MS, type ArgoApp, type ArgoMeta } from '@/lib/security/argocd-alerts'

export type Verdict = 'pending' | 'syncing' | 'progressing' | 'healthy' | 'degraded' | 'failed' | 'stale'
/** `since`: ISO time the change was merged; a Failed/Error sync operation that finished before it is an older failure, not ours. */
export interface Expected { revision?: string; image?: string; since?: string }
/** The GitOps repo commit that must be synced: 7-40 hex chars (a shorter prefix can never match). */
export const REVISION_RE = /^[0-9a-f]{7,40}$/i
export const REVISION_ERROR = 'Error: expectedRevision must be 7-40 hex chars (the GitOps repo commit)'
export const SINCE_ERROR = 'Error: since must be an ISO 8601 time'

const WORKLOADS = new Set(['Deployment', 'StatefulSet', 'DaemonSet', 'Rollout'])
const clip = (s: unknown, n = 300) => (typeof s === 'string' ? s.slice(0, n) : '')
/** A git revision matches by prefix either way (>= 7 chars), so a short or full SHA both work. */
const sameRev = (have: string | null | undefined, want: string) => { const h = (have ?? '').toLowerCase(), w = want.toLowerCase(); return w.length >= 7 && h.length >= 7 && (h.startsWith(w) || w.startsWith(h)) }
/** An image matches exactly or, when the expectation has no registry host, as the tail of the image in use. */
const sameImage = (have: string, want: string) => have === want || have.endsWith(`/${want}`)

/** The single verdict, in priority order: stale > failed sync or comparison error > syncing > expectation not reached (pending) > degraded > progressing > healthy. */
export function verdictOf(a: ArgoApp | undefined, ageMs: number, want: Expected): { verdict: Verdict; reason: string } {
  if (ageMs === Infinity) return { verdict: 'stale', reason: 'no Argo CD data for this environment (no cluster gateway or Argo CD not installed)' }
  if (ageMs > ARGOCD_STALE_MS) return { verdict: 'stale', reason: 'the gateway has not reported Argo CD state recently; this status may be out of date' }
  if (!a) return { verdict: 'pending', reason: 'Argo CD has not reported this application (yet); check the name or wait for the app-of-apps to create it' }
  const phase = a.operation?.phase
  // A failure of an older revision than the one we wait for, or one that finished before `since`, is not ours: the new sync has not started.
  const finished = Date.parse(a.operation?.finishedAt ?? '')
  const older = (!!want.revision && !!a.operation?.revision && !sameRev(a.operation.revision, want.revision)) || (!!want.since && finished < Date.parse(want.since))
  if ((phase === 'Failed' || phase === 'Error') && !older) return { verdict: 'failed', reason: `the last sync operation ${phase === 'Error' ? 'errored' : 'failed'}` }
  if (phase === 'Running' || phase === 'Terminating') return { verdict: 'syncing', reason: 'a sync operation is running' }
  if (a.syncStatus === 'Unknown' && a.message) return { verdict: 'failed', reason: `Argo CD cannot compare the app: ${clip(a.message, 200)}` }
  const synced = a.syncStatus === 'Synced' ? a.revision : a.operation?.revision
  if (want.revision && !sameRev(synced, want.revision)) return sameRev(a.revision, want.revision) ? { verdict: 'syncing', reason: 'Argo CD sees the expected revision but has not applied it yet' } : { verdict: 'pending', reason: 'Argo CD has not seen the expected revision yet (it refreshes about every 3 minutes)' }
  if (want.image && !(a.images ?? []).some(i => sameImage(i, want.image!))) return { verdict: 'pending', reason: 'the expected image is not used by the application yet' }
  if (a.healthStatus === 'Degraded' || a.healthStatus === 'Missing') return { verdict: 'degraded', reason: `application health is ${a.healthStatus}` }
  if (a.healthStatus === 'Progressing') return { verdict: 'progressing', reason: 'resources are rolling out' }
  // The expected change is running and healthy: drift outside it (permanent OutOfSync, ignoreDifferences) must not hold the agent up.
  if ((want.image || want.revision) && a.healthStatus === 'Healthy') return { verdict: 'healthy', reason: a.syncStatus === 'Synced' ? 'synced and healthy' : `expected change is running and healthy; the app is ${a.syncStatus} (drift outside this change)` }
  if (a.syncStatus === 'OutOfSync') return { verdict: 'pending', reason: 'the live state differs from git and no sync is running' }
  if (a.healthStatus === 'Healthy' && a.syncStatus === 'Synced') return { verdict: 'healthy', reason: 'synced and healthy' }
  return { verdict: 'progressing', reason: `health ${a.healthStatus}, sync ${a.syncStatus}` }
}

/** Bounded by construction: at most 20 resources and 20 images shown (expectedImage is matched against all the images the watcher stored), 30 app names, clipped messages (a few KB). */
export function deploymentStatus(env: { id: string; name: string; type: string; metadata: unknown }, app: string, want: Expected = {}, now = new Date()) {
  // Docker/localhost gateways write metadata.argocd too (containers in Application shape): only a cluster has Argo CD.
  const notCluster = env.type !== 'cluster'
  const meta = notCluster ? undefined : ((env.metadata ?? {}) as { argocd?: ArgoMeta }).argocd
  const apps = Array.isArray(meta?.applications) ? meta.applications : []
  const reported = meta?.reportedAt ? Date.parse(meta.reportedAt) : NaN
  const ageMs = Number.isNaN(reported) ? Infinity : now.getTime() - reported
  const a = apps.find(x => x?.name === app)
  const { verdict, reason } = notCluster ? { verdict: 'stale' as Verdict, reason: 'not an Argo CD (cluster) environment' } : verdictOf(a, ageMs, want)
  return {
    environment: { id: env.id, name: env.name }, app: clip(app, 253), verdict, reason,
    reportedAt: Number.isNaN(reported) ? null : new Date(reported).toISOString(), ageSec: Number.isFinite(ageMs) ? Math.round(ageMs / 1000) : null,
    ...(a ? {
      sync: { status: clip(a.syncStatus, 32), desiredRevision: clip(a.revision, 64) || null, syncedRevision: clip(a.syncStatus === 'Synced' ? a.revision : a.operation?.revision, 64) || null },
      operation: a.operation ? { phase: clip(a.operation.phase, 32), message: clip(a.operation.message), startedAt: a.operation.startedAt ?? null, finishedAt: a.operation.finishedAt ?? null } : null,
      health: clip(a.healthStatus, 32), message: clip(a.message), images: (a.images ?? []).slice(0, 20).map(i => clip(i)),
      // Unhealthy/out-of-sync resources first, then workloads (health only: replica counts, per-workload images and warning events are not collected; use kubectl_get / kubectl_describe).
      resources: (a.resources ?? []).slice(0, 20).map(r => ({ kind: clip(r.kind, 64), name: clip(r.name, 253), namespace: clip(r.namespace, 63), sync: clip(r.status, 32), health: clip(r.health, 32) || null, workload: WORKLOADS.has(r.kind), message: clip(r.message, 200) })),
    } : { knownApps: apps.map(x => x?.name).filter((n): n is string => typeof n === 'string').slice(0, 30).map(n => clip(n, 253)) }),
    expected: {
      ...(want.revision ? { revision: { value: clip(want.revision, 64), matched: !!a && sameRev(a.syncStatus === 'Synced' ? a.revision : a.operation?.revision, want.revision) } } : {}),
      ...(want.image ? { image: { value: clip(want.image), matched: !!a && (a.images ?? []).some(i => sameImage(i, want.image!)) } } : {}),
    },
  }
}
