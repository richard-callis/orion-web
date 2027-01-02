/**
 * Follows the agent dispatcher's events and keeps them permanently (the dispatcher
 * deletes them after 30 days; nothing here is pruned).
 *
 *   GET {DISPATCHER_EVENTS_URL}/api/v1/events?cursor=<stream:seq>&wait=<0..25>   Authorization: Bearer <observer token>
 *     { cursor, events: [{seq, at, task_id, repo, branch, profile, kind, text, agent_text?}], reset?, missed_events?, busy? }
 *
 * An images_published or images_failed event also records its build in FactoryBuild
 * (GET /api/v1/builds/<task_id>), after the batch is committed. A build that isn't
 * recorded then (failed read, restart, busy dispatcher, time budget) is picked up by a
 * catch-up over the stored events of the last 30 days: at the first run, then hourly, at most 20 builds a pass.
 *
 * Ingest is off unless DISPATCHER_EVENTS_URL and DISPATCHER_EVENTS_TOKEN are set, and while the setting
 * factory.logs.enabled is off (the cursor stays where it is); the one-time rewrite of stored events and
 * build errors always runs (worker only).
 * `agent_text` is written by agents: untrusted data, stored and never acted on.
 * Text is scrubbed of secrets before it is stored; rows stored before that are rewritten once.
 * The cursor and stream name are protocol values and are kept as sent.
 */
import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db'
import { readJson } from '@/lib/dispatcher-http'
import { getBuild } from '@/lib/dispatcher-requests'
import { ownSecrets, scrubSecrets } from '@/lib/redact'
import { getSetting } from '@/lib/settings-registry'
import { isStopping } from '@/worker/state'

const WAIT_S = 25
export const MAX_BYTES = 16 * 1024 * 1024
const MAX_BATCHES = 50 // per run; the next tick carries on
const MAX_BACKOFF_MS = 5 * 60_000
const CURSOR = /^(.{1,200}):\d{1,18}$/
const IMAGE_KINDS = ['images_published', 'images_failed']
const BUILDS_BUDGET_MS = 30_000
const CATCH_UP_MS = 60 * 60_000
const CATCH_UP_WINDOW_MS = 30 * 24 * 60 * 60_000
const CATCH_UP_MAX = 20 // builds per pass

const SCRUB_ID = 'scrub-v1' // DispatcherCursor row holding the last rewritten event id, then 'done'
const SCRUB_BATCH = 50
const SCRUB_FIELDS = ['taskId', 'repo', 'branch', 'profile', 'kind', 'text', 'agentText'] as const

let scrubDone = false
let scrubNotBefore = 0
let notBefore = 0
let failures = 0
let warnedNotConfigured = false
let saidSwitchedOff = false
let nextCatchUp = 0
const lastTried = new Map<string, number>() // build id -> when it was last asked for

// Postgres text takes no NUL and Prisma no lone surrogate: either would block the batch for good.
function clean(v: unknown): string {
  return Buffer.from(typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '').toString().replaceAll('\0', '')
}

/** ISO string or epoch (seconds or ms); null rather than a made-up time. */
export function parseTime(v: unknown): Date | null {
  const d = new Date(typeof v === 'number' ? (v < 1e12 ? v * 1000 : v) : typeof v === 'string' ? v : NaN)
  return d.getUTCFullYear() >= 1970 && d.getUTCFullYear() <= 9999 ? d : null
}

/** Cleaned, then scrubbed, then capped: dropping a NUL or cutting first could hide a secret from the patterns. */
export const scrubber = (secrets: string[], found: { count: number }) => (v: unknown, max = 500): string => {
  const { text, count } = scrubSecrets(clean(v), secrets)
  found.count += count
  return text.length > max ? clean(`${text.slice(0, max)}…[truncated]`) : text
}

export const retryAfterMs = (res: Response) => Math.min(Math.max(Number(res.headers.get('retry-after')) || 0, 0) * 1000, MAX_BACKOFF_MS)
export const backoffMs = (failures: number) => Math.min(5000 * 2 ** failures, MAX_BACKOFF_MS)

/** Checked here because fetch's own error quotes the URL, password included. */
export function checkUrl(url: string): void {
  let parsed: URL | undefined
  try { parsed = new URL(url) } catch { /* reported below, without the value */ }
  if (!parsed || !['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw new Error('DISPATCHER_EVENTS_URL must be an http(s) URL without credentials')
  }
}

export function failureText(e: unknown, token: string): string {
  const cause = e instanceof Error && e.cause instanceof Error ? ` (${(e.cause as { code?: string }).code ?? ''} ${e.cause.message})` : ''
  // Scrub the token before capping, so a cut can't leave part of it.
  return `${e}${cause}`.split(token).join('[REDACTED]').slice(0, 1000)
}

function toRow(stream: string, raw: unknown, secrets: string[], found: { count: number }) {
  const e = (raw ?? {}) as Record<string, unknown>
  if (typeof e.seq !== 'number' || !Number.isSafeInteger(e.seq) || e.seq < 0) return null
  const scrubbed = scrubber(secrets, found)
  return {
    stream, seq: BigInt(e.seq), at: parseTime(e.at),
    taskId: scrubbed(e.task_id), repo: scrubbed(e.repo), branch: scrubbed(e.branch), profile: scrubbed(e.profile), kind: scrubbed(e.kind),
    text: scrubbed(e.text, 64_000),
    agentText: typeof e.agent_text === 'string' ? scrubbed(e.agent_text, 256_000) : null,
  }
}

// A Prisma message ends with the reason, after a code excerpt; for an unreachable database it can be missing, leaving only the code.
export function describeDbError(e: unknown): string {
  if (!(e instanceof Error)) return 'unknown error'
  const code = (e as { code?: string }).code ?? ''
  return `${code} ${e.message.trim().split('\n').at(-1)}`.slice(0, 500)
}

/** Upsert: a repeated event leaves one row, with its first seq. Failures are logged, not thrown. */
async function recordBuild(url: string, token: string, buildId: string): Promise<void> {
  const build = await getBuild({ url, token }, buildId)
  if (!build) return
  const data = { ...build, images: build.images ?? Prisma.DbNull }
  try {
    await prisma.factoryBuild.upsert({ where: { buildId }, create: data, update: data })
  } catch (e) {
    console.error(`[dispatcher-events] build ${buildId} not recorded: ${describeDbError(e)}`)
  }
}

/** Within a time budget, so a slow builds endpoint can't hold up the events; the catch-up takes the rest. */
async function recordBuilds(url: string, token: string, buildIds: string[]): Promise<void> {
  const until = Date.now() + BUILDS_BUDGET_MS
  for (const [i, buildId] of buildIds.entries()) {
    if (isStopping() || Date.now() > until) {
      console.warn(`[dispatcher-events] ${buildIds.length - i} builds left unrecorded`)
      break
    }
    lastTried.set(buildId, Date.now())
    await recordBuild(url, token, buildId)
  }
}

/** Records builds of stored image events that have no row. Logs, never throws, leaves the cursor alone. */
async function catchUp(url: string, token: string): Promise<void> {
  nextCatchUp = Date.now() + CATCH_UP_MS
  try {
    const events = await prisma.dispatcherEvent.findMany({
      where: { kind: { in: IMAGE_KINDS }, createdAt: { gte: new Date(Date.now() - CATCH_UP_WINDOW_MS) } },
      orderBy: [{ createdAt: 'asc' }, { seq: 'asc' }],
      distinct: ['taskId'],
      select: { taskId: true },
    })
    const ids = events.map(e => e.taskId)
    const rows = await prisma.factoryBuild.findMany({ where: { buildId: { in: ids } }, select: { buildId: true } })
    const known = new Set(rows.map(r => r.buildId))
    // Oldest first, but never-tried before tried, so unreadable builds can't keep the others out of the cap.
    const missing = ids.filter(id => !known.has(id)).sort((a, b) => (lastTried.get(a) ?? 0) - (lastTried.get(b) ?? 0))
    await recordBuilds(url, token, missing.slice(0, CATCH_UP_MAX))
  } catch (e) {
    console.error(`[dispatcher-events] build catch-up failed: ${describeDbError(e)}`)
  }
}

/** One request and its commit. True when the cursor moved, so more may be waiting. */
async function step(url: string, token: string): Promise<boolean> {
  const cursor = (await prisma.dispatcherCursor.findUnique({ where: { id: 'events' } }))?.cursor ?? ''
  const res = await fetch(`${url}/api/v1/events?cursor=${encodeURIComponent(cursor)}&wait=${WAIT_S}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
    redirect: 'error',
    signal: AbortSignal.timeout((WAIT_S + 15) * 1000),
  })
  const retryMs = retryAfterMs(res)
  if (res.status !== 200) {
    notBefore = Date.now() + retryMs
    await res.body?.cancel()
    throw new Error(`HTTP ${res.status}`)
  }
  const body = (await readJson(res, MAX_BYTES)) as { cursor?: unknown; events?: unknown; reset?: unknown; missed_events?: unknown; busy?: unknown } | null
  const stream = typeof body?.cursor === 'string' ? CURSOR.exec(body.cursor)?.[1] : undefined
  if (!body || !stream || !Array.isArray(body.events)) throw new Error('malformed response')

  // A reset (first run, or a new stream) carries no events: ask again from the stream's start.
  const next = body.reset ? `${stream}:0` : (body.cursor as string)
  const secrets = ownSecrets()
  const found = { count: 0 }
  const rows = body.reset ? [] : body.events.map(e => toRow(stream, e, secrets, found))
  const data = rows.filter(r => r !== null)
  const oldStream = CURSOR.exec(cursor)?.[1]
  const gaps: string[] = []
  if (body.missed_events) gaps.push('missed_events')
  if (body.reset && oldStream && oldStream !== stream) gaps.push('stream_change')
  if (data.length < rows.length) gaps.push('malformed_event')

  await prisma.$transaction([
    prisma.dispatcherEvent.createMany({ data, skipDuplicates: true }),
    prisma.dispatcherGap.createMany({ data: gaps.map(reason => ({ reason, after: cursor, before: next })), skipDuplicates: true }),
    prisma.dispatcherCursor.upsert({ where: { id: 'events' }, create: { id: 'events', cursor: next }, update: { cursor: next } }),
  ])
  if (gaps.length) console.warn(`[dispatcher-events] events may be missing between ${cursor || 'the start'} and ${next} (${gaps.join(', ')}); recorded in DispatcherGap`)
  // The number and the place only, never what was found.
  if (found.count) console.warn(`[dispatcher-events] scrubbed ${found.count} secret(s) from events between ${cursor || 'the start'} and ${next}`)
  // In event order, so FactoryBuild.seq follows it, except for builds the catch-up records later. The task id of an image event is its build id.
  const builds = [...new Set(data.filter(e => IMAGE_KINDS.includes(e.kind)).map(e => e.taskId))]
  if (!body.busy) await recordBuilds(url, token, builds)
  else if (builds.length) console.warn(`[dispatcher-events] ${builds.length} builds left unrecorded`)
  if (body.busy) notBefore = Date.now() + (retryMs || 10_000)
  return !body.busy && next !== cursor
}

/**
 * Rewrites events and build errors stored before scrubbing. Each batch commits together with its
 * position, so it can be stopped anywhere and carries on from there. Build errors are few and
 * short (one per failed build, about 4,000 characters), so they go in one step, with 'done'.
 */
async function scrubStoredEvents(): Promise<void> {
  const secrets = ownSecrets()
  for (let i = 0; i < MAX_BATCHES && !scrubDone && !isStopping(); i++) {
    const after = (await prisma.dispatcherCursor.findUnique({ where: { id: SCRUB_ID } }))?.cursor ?? ''
    if (after === 'done') { scrubDone = true; return }
    const rows = await prisma.dispatcherEvent.findMany({ where: { id: { gt: after } }, orderBy: { id: 'asc' }, take: SCRUB_BATCH })
    let found = 0
    const updates: Prisma.PrismaPromise<unknown>[] = rows.flatMap(row => {
      const data: Partial<Record<(typeof SCRUB_FIELDS)[number], string>> = {}
      for (const field of SCRUB_FIELDS) {
        const { text, count } = scrubSecrets(row[field] ?? '', secrets)
        if (count) { data[field] = text; found += count }
      }
      return Object.keys(data).length ? [prisma.dispatcherEvent.update({ where: { id: row.id }, data })] : []
    })
    if (!rows.length) {
      const builds = await prisma.factoryBuild.findMany({ where: { error: { not: null } }, select: { id: true, error: true } })
      for (const build of builds) {
        const { text, count } = scrubSecrets(build.error ?? '', secrets)
        if (count) { updates.push(prisma.factoryBuild.update({ where: { id: build.id }, data: { error: text } })); found += count }
      }
    }
    const position = rows.at(-1)?.id ?? 'done'
    await prisma.$transaction([
      ...updates,
      prisma.dispatcherCursor.upsert({ where: { id: SCRUB_ID }, create: { id: SCRUB_ID, cursor: position }, update: { cursor: position } }),
    ])
    if (!rows.length) console.log('[dispatcher-events] rewrite of stored events and build errors finished')
    if (found) console.warn(`[dispatcher-events] scrubbed ${found} secret(s) from ${rows.length ? `stored events up to id ${position}` : 'stored build errors'}`)
  }
}

/** Read at the start of a run and before every events request, so switching it applies without a restart. A failed read gives the default, on. */
async function captureOn(): Promise<boolean> {
  const on = await getSetting<boolean>('factory.logs.enabled', { cached: false })
  if (!on && !saidSwitchedOff) console.warn('[dispatcher-events] off: the setting factory.logs.enabled is switched off')
  saidSwitchedOff = !on
  return on
}

export async function runDispatcherEvents(): Promise<void> {
  // Also when ingest is off: what is already stored still needs it. A failure does not stop ingest.
  if (Date.now() >= scrubNotBefore) await scrubStoredEvents().catch(e => {
    scrubNotBefore = Date.now() + MAX_BACKOFF_MS
    console.error(`[dispatcher-events] rewrite of stored events and build errors failed: ${scrubSecrets(String(e)).text.slice(0, 1000)}`)
  })
  const url = process.env.DISPATCHER_EVENTS_URL?.trim().replace(/\/+$/, '')
  const token = process.env.DISPATCHER_EVENTS_TOKEN?.trim()
  if (!url || !token) {
    if ((url || token) && !warnedNotConfigured) {
      warnedNotConfigured = true
      console.warn('[dispatcher-events] off: DISPATCHER_EVENTS_URL and DISPATCHER_EVENTS_TOKEN must both be set')
    }
    return
  }
  if (!(await captureOn()) || Date.now() < notBefore) return
  try {
    checkUrl(url)
    if (Date.now() >= nextCatchUp) await catchUp(url, token)
    for (let i = 0; i < MAX_BATCHES && !isStopping() && await captureOn(); i++) {
      const more = await step(url, token)
      failures = 0
      if (!more) break
    }
  } catch (e) {
    notBefore = Math.max(notBefore, Date.now() + backoffMs(failures++))
    console.error(`[dispatcher-events] failed: ${failureText(e, token)}`)
  }
}
