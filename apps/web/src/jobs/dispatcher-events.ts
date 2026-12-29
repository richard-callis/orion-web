/**
 * Follows the agent dispatcher's events and keeps them permanently (the dispatcher
 * deletes them after 30 days; nothing here is pruned).
 *
 *   GET {DISPATCHER_EVENTS_URL}/api/v1/events?cursor=<stream:seq>&wait=<0..25>   Authorization: Bearer <observer token>
 *     { cursor, events: [{seq, at, task_id, repo, branch, profile, kind, text, agent_text?}], reset?, missed_events?, busy? }
 *
 * An images_published or images_failed event also records its build in FactoryBuild
 * (GET /api/v1/builds/<task_id>), after the batch is committed and without retry.
 *
 * Off unless DISPATCHER_EVENTS_URL and DISPATCHER_EVENTS_TOKEN are set (worker only).
 * `agent_text` is written by agents: untrusted data, stored and never acted on.
 */
import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db'
import { getBuild } from '@/lib/dispatcher-requests'
import { isStopping } from '@/worker/state'

const WAIT_S = 25
const MAX_BYTES = 16 * 1024 * 1024
const MAX_BATCHES = 50 // per run; the next tick carries on
const MAX_BACKOFF_MS = 5 * 60_000
const CURSOR = /^(.{1,200}):\d{1,18}$/

let notBefore = 0
let failures = 0
let warnedNotConfigured = false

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

async function readJson(res: Response): Promise<unknown> {
  const chunks: Uint8Array[] = []
  let size = 0
  // Cast: the DOM lib that `next build` checks with omits the stream's async iterator.
  for await (const chunk of (res.body ?? []) as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.length
    if (size > MAX_BYTES) throw new Error(`response over ${MAX_BYTES} bytes`)
    chunks.push(chunk)
  }
  // Not JSON.parse's own message: it quotes the body.
  try { return JSON.parse(Buffer.concat(chunks).toString()) } catch { throw new Error('response is not JSON') }
}

/** Upsert: a repeated event leaves one row, with its first seq. Failures are logged, not thrown. */
async function recordBuild(url: string, token: string, buildId: string): Promise<void> {
  const build = await getBuild({ url, token }, buildId)
  if (!build) return
  const data = { ...build, images: build.images ?? Prisma.DbNull }
  try {
    await prisma.factoryBuild.upsert({ where: { buildId }, create: data, update: data })
  } catch (e) {
    console.error(`[dispatcher-events] build ${buildId} not recorded: ${e instanceof Error ? e.message.slice(0, 500) : 'unknown error'}`)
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
  const body = (await readJson(res)) as { cursor?: unknown; events?: unknown; reset?: unknown; missed_events?: unknown; busy?: unknown } | null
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
  // In event order, so FactoryBuild.seq follows it. The task id of an image event is its build id.
  const builds = new Set(data.filter(e => e.kind === 'images_published' || e.kind === 'images_failed').map(e => e.taskId))
  for (const buildId of builds) await recordBuild(url, token, buildId)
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
