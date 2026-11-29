/**
 * Integration reachability and sync health (docs/design/dco-visibility.md §7, slice 1d-c). ORION's own outbound calls
 * (gateway, Vault, dispatcher, Git server) are probed read-only and recorded apart from the gateway → ORION heartbeat,
 * so "heartbeats arrive but ORION cannot call the gateway" is visible. A failing check raises one event per outage whose
 * rawEvent is a structured diagnosis (failure class, target host, duration, last success, reverse direction); the
 * self-diagnosis job turns that into a Bug (jobs/self-diagnosis-sources.ts). Titles are static; no URL, token or
 * Kubernetes message text reaches a title, a log line or the diagnosis.
 */
import { prisma } from '@/lib/db'
import { emit } from './dco-inventory'

export type FailureClass = 'dns' | 'tcp_timeout' | 'tcp_refused' | 'tcp_unreachable' | 'tls' | 'auth' | 'http_4xx' | 'http_5xx' | 'response_timeout' | 'other'
export interface ProbeResult { ok: boolean; failure?: FailureClass; code?: string; status?: number; ms: number }

/** Health sources written by the checks (global: SourceHealth; per environment: EnvironmentSourceHealth). */
export const INTEGRATION_SOURCES = ['gateway_inbound', 'eso_sync', 'vault_reach', 'dispatcher_reach', 'gitea_reach'] as const
export const INTEGRATION_SOURCE_NAMES: ReadonlySet<string> = new Set(INTEGRATION_SOURCES)
const STALE_AFTER_MS = 3 * 60_000
/** Checks run every minute: the second failed run in a row (90 s since the last success) raises the event. */
export const FAIL_GRACE_MS = 90_000
/** A gateway heartbeat newer than this means the gateway → ORION direction works. */
export const HEARTBEAT_FRESH_MS = 5 * 60_000
const PROBE_TIMEOUT_MS = 15_000

const NET_CODES: Record<string, FailureClass> = {
  ENOTFOUND: 'dns', EAI_AGAIN: 'dns', EAI_FAIL: 'dns',
  ETIMEDOUT: 'tcp_timeout', UND_ERR_CONNECT_TIMEOUT: 'tcp_timeout',
  ECONNREFUSED: 'tcp_refused',
  EHOSTUNREACH: 'tcp_unreachable', ENETUNREACH: 'tcp_unreachable', ECONNRESET: 'tcp_unreachable',
  UND_ERR_HEADERS_TIMEOUT: 'response_timeout', UND_ERR_BODY_TIMEOUT: 'response_timeout', TimeoutError: 'response_timeout', AbortError: 'response_timeout',
}

/** fetch puts the network error code on `cause`; node:http errors carry it directly. Only the code is kept, never the message. */
export function classifyError(err: unknown): { failure: FailureClass; code: string } {
  const e = err as { name?: string; code?: unknown; message?: string; cause?: { code?: string } } | null
  // A DOMException (AbortSignal.timeout) has a numeric `code` (23); only a string code is a network code, else the name decides.
  const code = String(e?.cause?.code ?? (typeof e?.code === 'string' ? e.code : undefined) ?? e?.name ?? 'unknown').slice(0, 64)
  const failure = NET_CODES[code]
    ?? (/^(ERR_TLS|ERR_SSL|CERT_|DEPTH_ZERO|UNABLE_TO_|SELF_SIGNED|HOSTNAME_MISMATCH)/.test(code) ? 'tls'
      : NET_CODES[e?.name ?? ''] === 'response_timeout' || /timed out|aborted due to timeout/i.test(e?.message ?? '') ? 'response_timeout' : 'other')
  return { failure, code }
}

export const classifyStatus = (s: number): FailureClass => (s === 401 || s === 403 ? 'auth' : s >= 500 ? 'http_5xx' : s >= 400 ? 'http_4xx' : 'other')

/** One read-only GET. `okStatus` decides what counts as reachable. */
export async function probe(url: string, headers: Record<string, string> = {}, doFetch: typeof fetch = fetch, okStatus: (s: number) => boolean = s => s >= 200 && s < 300): Promise<ProbeResult> {
  const t0 = Date.now()
  try {
    const res = await doFetch(url, { headers, redirect: 'manual', signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) })
    await res.body?.cancel().catch(() => {})
    return okStatus(res.status) ? { ok: true, status: res.status, ms: Date.now() - t0 } : { ok: false, failure: classifyStatus(res.status), status: res.status, ms: Date.now() - t0 }
  } catch (e) { return { ok: false, ...classifyError(e), ms: Date.now() - t0 } }
}

export const hostOf = (url: string) => { try { return new URL(url).host } catch { return 'invalid URL' } }

/** A pointer for whoever (or whichever agent) investigates; static text per class. */
const HINTS: Record<FailureClass, string> = {
  dns: 'The name does not resolve from the ORION worker: check cluster/host DNS and the configured URL.',
  tcp_timeout: 'Packets are dropped: check firewall, NAT/masquerade and source-IP allow-lists (LoadBalancer loadBalancerSourceRanges) on the path from the ORION worker.',
  tcp_refused: 'The host answers but nothing listens: check the service, its port and that the pod/container is running.',
  tcp_unreachable: 'No route to the host or the connection was reset: check routing, VLAN/firewall rules and the target host.',
  tls: 'The TLS handshake or certificate check failed: check the certificate, its CA and expiry.',
  auth: 'The target rejected ORION\'s credentials: check the token/credential stored for this integration.',
  http_4xx: 'The target rejected the request: check the URL path and API version.',
  http_5xx: 'The target is reachable but failing: check the service logs.',
  response_timeout: 'Connected but no answer in time: check the target for overload or a hung process.',
  other: 'Unclassified failure: see the error code.',
}

export interface Check { key: string; source: (typeof INTEGRATION_SOURCES)[number]; environmentId: string | null; severity: number; up: string }

/** The diagnosis for a failed probe; `extra` carries what only the caller knows (reverse direction, asymmetric flag). */
export const diagnose = (kind: string, url: string, r: ProbeResult, extra: Record<string, unknown> = {}) => ({
  targetKind: kind, target: hostOf(url), failureClass: r.failure, errorCode: r.code ?? null, httpStatus: r.status ?? null, probeMs: r.ms, hint: r.failure ? HINTS[r.failure] : null, ...extra,
})

type HealthRow = { lastSeenAt: Date | null; createdAt: Date } | null
const healthRow = (c: Check): Promise<HealthRow> => (c.environmentId
  ? prisma.environmentSourceHealth.findUnique({ where: { environmentId_source: { environmentId: c.environmentId, source: c.source } } })
  : prisma.sourceHealth.findUnique({ where: { source: c.source } }))
/** The outage's key: the last success before it, or (never succeeded) the row's creation, which is also when its grace starts. */
const outageKey = (c: Check, row: HealthRow, now: Date) => `dco.integration.down:${c.key}:${(row?.lastSeenAt ?? row?.createdAt ?? now).toISOString()}`

async function retitle(c: Check, row: HealthRow, key: string, now: Date, title: string): Promise<void> {
  const ev = row && await prisma.securityEvent.findFirst({ where: { dedupKey: key, source: c.source } })
  const raw = ev?.rawEvent as Record<string, unknown> | null | undefined
  if (ev && raw && !raw.recoveredAt) await emit('dco.integration.down', c.source, c.severity, title, key, { ...raw, recoveredAt: now }, now, c.environmentId)
}

/** Close the check's open outage event with `title`: by default the check's recovery title (e.g. the ExternalSecret read works again), or a "check stopped" title from callers whose check no longer applies (they then delete its health row). */
export async function resolve(c: Check, now: Date, title = c.up): Promise<void> { const row = await healthRow(c); await retitle(c, row, outageKey(c, row, now), now, title) }

/**
 * Record one check: refresh its health row (lastSeenAt = last success, null until the first one; createdAt starts the grace
 * of a check that never succeeded), and keep one event per outage, keyed by the last success before it. Returns true while
 * the outage is raised (failed past FAIL_GRACE_MS). Recovery retitles the outage's event. `down` is the static title for this failure.
 */
export async function record(c: Check, ok: boolean, down: string, diag: Record<string, unknown>, now: Date): Promise<boolean> {
  const row = await healthRow(c)
  const lastOk = row?.lastSeenAt ?? row?.createdAt ?? now
  const key = outageKey(c, row, now) // before the upsert: a success moves lastSeenAt
  const data = { update: ok ? { lastSeenAt: now } : {}, create: { source: c.source, lastSeenAt: ok ? now : null, createdAt: now, staleAfterMs: STALE_AFTER_MS } }
  if (c.environmentId) await prisma.environmentSourceHealth.upsert({ where: { environmentId_source: { environmentId: c.environmentId, source: c.source } }, update: data.update, create: { ...data.create, environmentId: c.environmentId } })
  else await prisma.sourceHealth.upsert({ where: { source: c.source }, ...data })
  if (ok) { await retitle(c, row, key, now, c.up); return false }
  if (now.getTime() - lastOk.getTime() < FAIL_GRACE_MS) return false
  await emit('dco.integration.down', c.source, c.severity, down, key, { ...diag, checkedAt: now, downForMs: now.getTime() - lastOk.getTime(), lastSuccessAt: row?.lastSeenAt ?? null }, now, c.environmentId)
  return true
}

/** ExternalSecret / ClusterSecretStore sync health ("ESO"): grace before a not-Ready object counts, so a refresh blip is not an outage. */
export const ESO_GRACE_MS = 10 * 60_000
const MAX_LISTED = 50
interface K8sList { items?: Array<{ metadata?: { namespace?: string; name?: string; creationTimestamp?: string }; status?: { conditions?: Array<{ type?: string; status?: string; reason?: string; lastTransitionTime?: string }> } }> }
export interface EsoProblem { kind: 'ExternalSecret' | 'ClusterSecretStore'; namespace: string | null; name: string; reason: string; since: string | null }

/** Objects not Ready for longer than the grace. Only the Ready condition's reason is kept: its message can quote Vault paths. */
export function esoProblems(kind: EsoProblem['kind'], raw: string, now: Date, graceMs = ESO_GRACE_MS): EsoProblem[] {
  return ((JSON.parse(raw) as K8sList).items ?? []).flatMap(i => {
    const c = i.status?.conditions?.find(x => x.type === 'Ready')
    if (c?.status === 'True') return []
    const since = Date.parse(c?.lastTransitionTime ?? i.metadata?.creationTimestamp ?? '')
    if (Number.isFinite(since) && now.getTime() - since < graceMs) return []
    return [{ kind, namespace: i.metadata?.namespace ?? null, name: String(i.metadata?.name ?? '').slice(0, 253), reason: String(c?.reason ?? 'NoReadyCondition').replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 64), since: Number.isFinite(since) ? new Date(since).toISOString() : null }]
  }).slice(0, MAX_LISTED)
}

/** The Infrastructure page's message when ORION's own call to the gateway fails (instead of a bare 502). */
export function outageMessage(failure: FailureClass, code: string, url: string, lastSuccessAt: Date | null, lastHeartbeatAt: Date | null, now = new Date()) {
  const ago = (d: Date | null) => {
    if (!d) return 'never'
    const m = Math.max(1, Math.round((now.getTime() - d.getTime()) / 60_000))
    return `${m < 120 ? `${m} min` : m < 2880 ? `${Math.round(m / 60)} h` : `${Math.round(m / 1440)} d`} ago`
  }
  const reverse = lastHeartbeatAt !== null && now.getTime() - lastHeartbeatAt.getTime() <= HEARTBEAT_FRESH_MS
  return {
    error: failure === 'response_timeout' ? `The gateway accepted the connection but did not answer in time (${failure}, ${code})` : `ORION cannot reach the gateway (${failure}, ${code})`,
    detail: [`Target: ${hostOf(url)}`, `Last successful call from ORION: ${ago(lastSuccessAt)}`,
      `Last gateway heartbeat to ORION: ${ago(lastHeartbeatAt)}${reverse ? ' (the gateway → ORION direction works, so the fault is on the ORION → gateway path)' : ''}`, HINTS[failure]].join('\n'),
  }
}

/** Fixed phrases for the Environments header (never the error text, URL or code): what failed, by target kind (diagnose's `targetKind`). */
const TARGET_PHRASE: Record<string, string> = { gateway: 'the gateway', vault: 'Vault', dispatcher: 'the dispatcher', 'git server': 'the Git server' }
const FAILURE_PHRASE: Record<FailureClass, string> = {
  dns: 'name does not resolve', tcp_timeout: 'connection timed out', tcp_refused: 'connection refused', tcp_unreachable: 'host unreachable or connection reset', tls: 'TLS check failed',
  auth: 'credentials rejected', http_4xx: 'request rejected', http_5xx: 'target failing', response_timeout: 'timeout', other: 'unclassified failure',
}

/** "Orion can't reach the gateway (timeout)" for a diagnosis' failure class and target kind; null when either is not one of the known values. */
export function outageReason(failureClass: unknown, targetKind: unknown): string | null {
  const f = typeof failureClass === 'string' && Object.hasOwn(FAILURE_PHRASE, failureClass) ? FAILURE_PHRASE[failureClass as FailureClass] : null
  const t = typeof targetKind === 'string' && Object.hasOwn(TARGET_PHRASE, targetKind) ? TARGET_PHRASE[targetKind] : null
  return f && t ? `Orion can't reach ${t} (${f})` : null
}

/** `outageReason` for each given environment whose gateway outage is open (from the check's stored event); environments without one are left out. */
export async function gatewayOutageReasons(environmentIds: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  if (environmentIds.length === 0) return out
  let events
  try {
    events = await prisma.securityEvent.findMany({
      where: { type: 'dco.integration.down', source: 'gateway_inbound', environmentId: { in: environmentIds } },
      select: { environmentId: true, rawEvent: true }, orderBy: { lastSeen: 'desc' }, take: 5 * environmentIds.length,
    })
  } catch (e) {
    console.error('[dco-integrations] outage reasons:', e instanceof Error ? e.name : 'error')
    return out
  }
  const seen = new Set<string>()
  for (const ev of events) {
    if (!ev.environmentId || seen.has(ev.environmentId)) continue
    seen.add(ev.environmentId) // only the newest event counts; an older open one is an orphan
    const raw = ev.rawEvent as Record<string, unknown> | null
    if (!raw || raw.recoveredAt) continue
    const reason = outageReason(raw.failureClass, raw.targetKind)
    if (reason) out.set(ev.environmentId, reason)
  }
  return out
}

/** Adds `outageReason` to environments in status `error` (one query for all); the rest get null. */
export async function withOutageReasons<T extends { id: string; status: string }>(envs: T[]): Promise<Array<T & { outageReason: string | null }>> {
  const reasons = await gatewayOutageReasons(envs.filter(e => e.status === 'error').map(e => e.id))
  return envs.map(e => ({ ...e, outageReason: reasons.get(e.id) ?? null }))
}
