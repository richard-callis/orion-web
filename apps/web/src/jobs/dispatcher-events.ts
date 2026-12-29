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
 * Off unless DISPATCHER_EVENTS_URL and DISPATCHER_EVENTS_TOKEN are set (worker only).
 * `agent_text` is written by agents: untrusted data, stored and never acted on.
 */
import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db'
import { readJson } from '@/lib/dispatcher-http'
import { getBuild } from '@/lib/dispatcher-requests'
import { isStopping } from '@/worker/state'

const WAIT_S = 25
const MAX_BYTES = 16 * 1024 * 1024
const MAX_BATCHES = 50 // per run; the next tick carries on
const MAX_BACKOFF_MS = 5 * 60_000
const CURSOR = /^(.{1,200}):\d{1,18}$/
const IMAGE_KINDS = ['images_published', 'images_failed']
const BUILDS_BUDGET_MS = 30_000
const CATCH_UP_MS = 60 * 60_000
const CATCH_UP_WINDOW_MS = 30 * 24 * 60 * 60_000
const CATCH_UP_MAX = 20 // builds per pass

let notBefore = 0
let failures = 0
let warnedNotConfigured = false
let nextCatchUp = 0
const lastTried = new Map<string, number>() // build id -> when it was last asked for

// Postgres text takes no NUL and Prisma no lone surrogate: either would block the batch for good.
function clean(v: unknown, max = 500): string {
  const s = typeof v === 'string' ? v : typeof v === 'number' ? String(v) : ''
  return Buffer.from(s.length > max ? `${s.slice(0, max)}…[truncated]` : s).toString().replaceAll('\0', '')
}

/** ISO string or epoch (seconds or ms); null rather than a made-up time. */
function parseTime(v: unknown): Date | null {
  const d = new Date(typeof v === 'number' ? (v < 1e12 ? v * 1000 : v) : typeof v === 'string' ? v : NaN)
  return d.getUTCFullYear() >= 1970 && d.getUTCFullYear() <= 9999 ? d : null
}

function toRow(stream: string, raw: unknown) {
  const e = (raw ?? {}) as Record<string, unknown>
  if (typeof e.seq !== 'number' || !Number.isSafeInteger(e.seq) || e.seq < 0) return null
  return {
    stream, seq: BigInt(e.seq), at: parseTime(e.at),
    taskId: clean(e.task_id), repo: clean(e.repo), branch: clean(e.branch), profile: clean(e.profile), kind: clean(e.kind),
    text: clean(e.text, 64_000),
    agentText: typeof e.agent_text === 'string' ? clean(e.agent_text, 256_000) : null,
  }
}

// A Prisma message ends with the reason, after a code excerpt; for an unreachable database it can be missing, leaving only the code.
function describeDbError(e: unknown): string {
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
  const retryMs = Math.min(Math.max(Number(res.headers.get('retry-after')) || 0, 0) * 1000, MAX_BACKOFF_MS)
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
  const rows = body.reset ? [] : body.events.map(e => toRow(stream, e))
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
  // In event order, so FactoryBuild.seq follows it, except for builds the catch-up records later. The task id of an image event is its build id.
  const builds = [...new Set(data.filter(e => IMAGE_KINDS.includes(e.kind)).map(e => e.taskId))]
  if (!body.busy) await recordBuilds(url, token, builds)
  else if (builds.length) console.warn(`[dispatcher-events] ${builds.length} builds left unrecorded`)
  if (body.busy) notBefore = Date.now() + (retryMs || 10_000)
  return !body.busy && next !== cursor
}

export async function runDispatcherEvents(): Promise<void> {
  const url = process.env.DISPATCHER_EVENTS_URL?.trim().replace(/\/+$/, '')
  const token = process.env.DISPATCHER_EVENTS_TOKEN?.trim()
  if (!url || !token) {
    if ((url || token) && !warnedNotConfigured) {
      warnedNotConfigured = true
      console.warn('[dispatcher-events] off: DISPATCHER_EVENTS_URL and DISPATCHER_EVENTS_TOKEN must both be set')
    }
    return
  }
  if (Date.now() < notBefore) return
  try {
    // Checked here because fetch's own error quotes the URL, password included.
    let parsed: URL | undefined
    try { parsed = new URL(url) } catch { /* reported below, without the value */ }
    if (!parsed || !['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
      throw new Error('DISPATCHER_EVENTS_URL must be an http(s) URL without credentials')
    }
    if (Date.now() >= nextCatchUp) await catchUp(url, token)
    for (let i = 0; i < MAX_BATCHES && !isStopping(); i++) {
      const more = await step(url, token)
      failures = 0
      if (!more) break
    }
  } catch (e) {
    notBefore = Math.max(notBefore, Date.now() + Math.min(5000 * 2 ** failures++, MAX_BACKOFF_MS))
    const cause = e instanceof Error && e.cause instanceof Error ? ` (${(e.cause as { code?: string }).code ?? ''} ${e.cause.message})` : ''
    // Scrub the token before capping, so a cut can't leave part of it.
    console.error(`[dispatcher-events] failed: ${`${e}${cause}`.split(token).join('[REDACTED]').slice(0, 1000)}`)
  }
}
