/**
 * ArgoCD Sync Watcher
 *
 * Polls ArgoCD Application resources in the cluster every 60s.
 * When sync/health state changes, reports to ORION via OrionClient; otherwise
 * the state is re-sent every REPORT_REFRESH_MS (which also drops removed apps),
 * because ORION's drift detector ignores state reported more than 10 minutes ago.
 *
 * Requires: kubectl in PATH, and a ServiceAccount that may read Applications.
 */

import { run } from './lib/run.js'
import { errMsg, logger } from './lib/logger.js'

export interface ArgoCDApp {
  name: string
  namespace: string
  project: string
  syncStatus: 'Synced' | 'OutOfSync' | 'Unknown'
  healthStatus: 'Healthy' | 'Progressing' | 'Degraded' | 'Suspended' | 'Missing' | 'Unknown'
  revision: string
  message: string
  reconciledAt: string | null
  /** Last sync operation (`status.operationState`). Absent for the docker-compose watcher. */
  operation?: { phase: string; message: string; startedAt: string | null; finishedAt: string | null; revision: string | null } | null
  /** Resources that are not Healthy/Synced, then workloads, capped (MAX_RESOURCES); app-of-apps children show up as kind Application. */
  resources?: ArgoCDResource[]
  /** `status.summary.images`: the images the app runs (capped). */
  images?: string[]
}

export interface ArgoCDResource { kind: string; name: string; namespace: string; status: string; health: string; message: string }

const MAX_RESOURCES = 20
const MAX_IMAGES = 200 // an app-of-apps (or a recursive root app) can run every service's image; each is clipped to 300 chars
const WORKLOADS = new Set(['Deployment', 'StatefulSet', 'DaemonSet', 'Rollout'])
const clip = (v: unknown, n = 300) => (typeof v === 'string' ? v.slice(0, n) : '')

/**
 * `refresh: true` marks a periodic re-send with no sync/health change: ORION
 * stores it but closes no GitOps PR on it. Must throw when it isn't delivered.
 */
export type SyncReportFn = (apps: ArgoCDApp[], opts?: { refresh?: boolean }) => Promise<void>

/**
 * Re-send after this long: every fourth 60s poll, half a poll early so that a poll
 * running a little short of 4 minutes doesn't wait for the fifth. A failed report
 * is retried on the next poll, so several can fail within the detector's 10 minutes.
 */
export const REPORT_REFRESH_MS = 3.5 * 60_000

export class ArgoCDWatcher {
  private timer?: ReturnType<typeof setInterval>
  private lastState: Map<string, string> = new Map() // name → JSON snapshot for change detection
  private lastKeys: Map<string, string> = new Map() // name → sync/health/revision: only a change here is a report without `refresh`
  private lastReportAt = 0
  private sentEmpty = false // an empty list was reported and no app has appeared since

  constructor(
    private readonly onChanged: SyncReportFn,
    private readonly intervalMs = 60_000,
    private readonly refreshMs = REPORT_REFRESH_MS,
  ) {}

  start() {
    // Initial poll immediately, then on interval
    this.poll().catch(err => console.error('[argocd-watcher] Initial poll failed:', errMsg(err)))
    this.timer = setInterval(() => {
      this.poll().catch(err => console.error('[argocd-watcher] Poll failed:', errMsg(err)))
    }, this.intervalMs)
    console.log(`[argocd-watcher] Watching ArgoCD applications (interval: ${this.intervalMs / 1000}s)`)
  }

  stop() {
    if (this.timer) clearInterval(this.timer)
  }

  /** One poll (public for tests). */
  async poll() {
    const startedAt = Date.now()
    let stdout: string
    try {
      // maxOutput 0: the JSON is parsed here, so it must not be truncated
      // (maxBuffer still bounds it at 16 MB instead of Node's 1 MB default).
      const result = await run('kubectl', ['get', 'applications', '-n', 'argocd', '-o', 'json'], { timeoutMs: 15_000, maxOutput: 0 })
      stdout = result.stdout
    } catch (err) {
      // ArgoCD may not be installed yet (bootstrapping in progress) — skip quietly,
      // but surface output-size failures, which used to make large clusters go dark.
      const code = (err as { code?: unknown }).code
      if (code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
        logger.error({ err: String(err) }, '[argocd-watcher] kubectl output exceeded buffer')
      }
      // Argo CD uninstalled: the Application CRD is gone, which means no applications, not an unreadable cluster.
      const text = `${errMsg(err)} ${(err as { stderr?: unknown }).stderr ?? ''}`
      if (!/doesn't have a resource type|could not find the requested resource/.test(text)) return
      stdout = '{"items":[]}'
    }

    let list: { items?: unknown[] }
    try {
      list = JSON.parse(stdout)
    } catch {
      console.error('[argocd-watcher] Failed to parse kubectl output')
      return
    }

    const items = list.items ?? []
    const apps: ArgoCDApp[] = items.map((item: unknown) => parseApp(item))
    const changed: ArgoCDApp[] = []

    const pendingUpdates: Array<{ key: string; snapshot: string; reportKey: string }> = []
    let syncChanged = false
    for (const app of apps) {
      const key = app.name
      const reportKey = `${app.syncStatus}:${app.healthStatus}:${app.revision}`
      // The operation phase and each resource's state are part of it: a rollout moving along must reach ORION within a poll.
      const snapshot = `${reportKey}:${app.operation?.phase ?? ''}:${(app.resources ?? []).map(r => `${r.kind}/${r.name}=${r.status}/${r.health}`).join(',')}:${(app.images ?? []).join(',')}`
      if (this.lastState.get(key) !== snapshot) {
        pendingUpdates.push({ key, snapshot, reportKey })
        changed.push(app)
        if (this.lastKeys.get(key) !== reportKey) syncChanged = true
      }
    }

    const isFirstPoll = this.lastState.size === 0 && changed.length > 0
    if (changed.length > 0) {
      console.log(`[argocd-watcher] ${isFirstPoll ? 'Initial state' : 'State changed'}: ${changed.map(a => `${a.name}=${a.syncStatus}/${a.healthStatus}`).join(', ')}`)
      // M5 fix: commit state AFTER a successful onChanged so a failed report
      // is retried on the next poll instead of being silently lost.
      // Only a sync/health/revision change may close GitOps PRs; a rollout step (operation, resources, images) is a refresh.
      if (syncChanged) await this.onChanged(apps) // send full state, not just changed apps
      else await this.onChanged(apps, { refresh: true })
      for (const { key, snapshot, reportKey } of pendingUpdates) {
        this.lastState.set(key, snapshot)
        this.lastKeys.set(key, reportKey)
      }
      this.lastReportAt = startedAt
      this.sentEmpty = false
    } else if (apps.length === 0 && !this.sentEmpty) {
      // The last Application is gone: say so once, so ORION stops showing it and the source returns to not configured.
      await this.onChanged([])
      this.lastState.clear()
      this.lastKeys.clear()
      this.lastReportAt = startedAt
      this.sentEmpty = true
    } else if (apps.length > 0 && startedAt - this.lastReportAt >= this.refreshMs) {
      await this.onChanged(apps, { refresh: true })
      this.lastReportAt = startedAt
    }
  }
}

// ── Parsing ───────────────────────────────────────────────────────────────────

function parseApp(item: unknown): ArgoCDApp {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const a = item as any
  const status = a?.status ?? {}
  const sync = status?.sync ?? {}
  const health = status?.health ?? {}
  const conditions = (status?.conditions ?? []) as Array<{ message?: string }>
  const message = conditions.map((c) => c.message ?? '').filter(Boolean).join('; ')

  return {
    name:          a?.metadata?.name ?? 'unknown',
    namespace:     a?.metadata?.namespace ?? 'argocd',
    project:       a?.spec?.project ?? 'default',
    syncStatus:    sync?.status ?? 'Unknown',
    healthStatus:  health?.status ?? 'Unknown',
    revision:      sync?.revision ?? '',
    message,
    reconciledAt:  status?.reconciledAt ?? null,
    operation:     parseOperation(status?.operationState),
    resources:     parseResources(status?.resources),
    images:        Array.isArray(status?.summary?.images) ? (status.summary.images as unknown[]).filter((i): i is string => typeof i === 'string').slice(0, MAX_IMAGES).map(i => i.slice(0, 300)) : [],
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function parseOperation(o: any): ArgoCDApp['operation'] {
  if (!o || typeof o.phase !== 'string') return null
  return { phase: o.phase, message: clip(o.message), startedAt: o.startedAt ?? null, finishedAt: o.finishedAt ?? null, revision: o.syncResult?.revision ?? null }
}

/** Not Healthy or not Synced first, then workloads: the entries that explain a Degraded app and show a rollout. Read-only, bounded. */
function parseResources(list: unknown): ArgoCDResource[] {
  if (!Array.isArray(list)) return []
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const all = (list as any[]).map((r): ArgoCDResource => ({
    kind: clip(r?.kind, 64), name: clip(r?.name, 253), namespace: clip(r?.namespace, 63),
    status: r?.status ?? 'Unknown', health: r?.health?.status ?? '', message: clip(r?.health?.message, 200),
  }))
  const bad = all.filter(r => r.status !== 'Synced' || (r.health !== '' && r.health !== 'Healthy'))
  const ok = all.filter(r => !bad.includes(r) && WORKLOADS.has(r.kind))
  return [...bad, ...ok].slice(0, MAX_RESOURCES)
}
