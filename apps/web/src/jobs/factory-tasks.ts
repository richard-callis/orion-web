/**
 * Keeps every dispatcher task with its brief, attempts and transcript rows
 * (docs/design/factory-logging.md, L5a/L6). Gate rounds are not read yet.
 *
 *   GET {DISPATCHER_EVENTS_URL}/api/v1/tasks?cursor=<c>&limit=<n>   { next, more, reset?, tasks }
 *   GET {DISPATCHER_EVENTS_URL}/api/v1/tasks/<id>/attempts          { brief, attempts }
 *
 * The cursor moves only after every task of a page is stored, and every write can be repeated.
 * All text is written by agents: untrusted data, scrubbed and capped, never acted on.
 */
import { setTimeout as sleep } from 'node:timers/promises'
import { prisma } from '@/lib/db'
import { readJson } from '@/lib/dispatcher-http'
import { ownSecrets, scrubSecrets } from '@/lib/redact'
import { getSetting } from '@/lib/settings-registry'
import { isStopping } from '@/worker/state'
import { MAX_BYTES, backoffMs, checkUrl, describeDbError, failureText, parseTime, retryAfterMs, scrubber } from './dispatcher-events'

const PAGE = 20 // tasks: small, so a retried page is cheap
const TRIES = 3 // of one task before it is skipped
const RETRY_UNAVAILABLE_MS = 24 * 60 * 60_000
const ID = /^[\w.:-]{1,200}$/

/** The dispatcher as a whole can't answer: never a reason to skip a task. */
class Unavailable extends Error {}

type Json = Record<string, unknown>
let notBefore = 0
let lastDone = 0
let lastRequest = 0
let failures = 0
let saidOff = ''
const tries = new Map<string, number>()

const count = (v: unknown) => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null)
const captureOn = () => getSetting<boolean>('factory.logs.enabled', { cached: false })

async function get(url: string, token: string, path: string): Promise<{ status: number; body: Json | null }> {
  const perMinute = await getSetting<number>('factory.logs.backfill.perMinute')
  await sleep(Math.max(0, lastRequest + 60_000 / perMinute - Date.now()))
  lastRequest = Date.now()
  const res = await fetch(`${url}/api/v1/tasks${path}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
    redirect: 'error',
    signal: AbortSignal.timeout(30_000),
  })
  if (res.status === 200 || res.status === 404) {
    // An older dispatcher's 404 need not be JSON.
    const body = await readJson(res, MAX_BYTES).catch(e => { if (res.status === 200) throw e; return null })
    return { status: res.status, body: body as Json | null }
  }
  await res.body?.cancel()
  if ([401, 429, 503].includes(res.status)) {
    notBefore = Date.now() + retryAfterMs(res)
    throw new Unavailable(`HTTP ${res.status}`)
  }
  throw new Error(`HTTP ${res.status}`)
}

/** Stores one task, then its attempts. A purged task or attempt is left as it is. */
async function storeTask(url: string, token: string, id: string, task: Json): Promise<void> {
  const found = { count: 0 }
  const scrub = scrubber(ownSecrets(), found)
  const text = (v: unknown, max?: number) => (typeof v === 'string' ? scrub(v, max) : null)
  const live = { id, purgedAt: null }

  await prisma.factoryTask.createMany({ data: [{ id, repo: scrub(task.repo) }], skipDuplicates: true })
  const stored = await prisma.factoryTask.updateMany({ where: live, data: {
    repo: scrub(task.repo), ref: text(task.ref), branch: text(task.branch), profile: text(task.profile), role: text(task.role),
    state: text(task.state) ?? 'unknown', summary: text(task.summary, 64_000), error: text(task.error, 64_000),
    prUrl: text(task.pr_url), originTask: text(task.origin_task), gateState: text(task.gate_state), gateRound: count(task.gate_round) ?? 0,
    createdAt: parseTime(task.created_at), updatedAt: parseTime(task.updated_at), finishedAt: parseTime(task.finished_at),
  } })
  if (!stored.count) return

  // Gate rounds are not read yet.
  const completeness: Record<string, string> = task.gate_state ? { gate: 'pending' } : {}
  const res = await get(url, token, `/${encodeURIComponent(id)}/attempts`)
  if (res.status === 404) {
    const status = res.body?.error === 'unknown_id' ? 'lost' : 'not available'
    await prisma.factoryTask.updateMany({ where: live, data: { completeness: { ...completeness, brief: status, attempts: status, transcripts: status } } })
    return
  }
  const attempts = res.body?.attempts
  if (!Array.isArray(attempts)) throw new Error('malformed attempts')
  const status = (await getSetting<boolean>('factory.logs.transcripts.enabled')) ? 'pending' : 'off'
  let transcripts = 0

  for (const a of attempts as Json[]) {
    const n = count(a?.n)
    if (n === null) throw new Error('attempt without a number')
    const usage = (a.usage ?? {}) as Json
    const key = { taskId: id, n }
    await prisma.factoryAttempt.createMany({ data: [{ ...key, kind: scrub(a.kind) }], skipDuplicates: true })
    const attempt = await prisma.factoryAttempt.updateMany({ where: { ...key, purgedAt: null }, data: {
      kind: scrub(a.kind), runner: text(a.runner), substrate: text(a.substrate), model: text(a.model), state: text(a.state), outcome: text(a.outcome),
      startedAt: parseTime(a.started_at), endedAt: parseTime(a.ended_at),
      costUsd: typeof usage.cost_usd === 'number' ? usage.cost_usd : null,
      inputTokens: count(usage.input_tokens), outputTokens: count(usage.output_tokens),
      cacheCreationTokens: count(usage.cache_creation_input_tokens), cacheReadTokens: count(usage.cache_read_input_tokens),
    } })
    if (!attempt.count) continue
    for (const t of (Array.isArray(a.transcripts) ? a.transcripts : []) as Json[]) {
      if (typeof t?.id !== 'string' || !ID.test(t.id)) throw new Error('transcript without a usable id')
      transcripts++
      await prisma.factoryTranscript.createMany({ data: [{ id: t.id, taskId: id, attemptN: n, status }], skipDuplicates: true })
      // Never one already fetched, purged or marked by the archive job.
      await prisma.factoryTranscript.updateMany({ where: { id: t.id, status: { in: ['pending', 'off'] } }, data: {
        status, complete: t.complete === true, gzBytes: count(t.gz_bytes), sourceSha256: text(t.sha256),
      } })
    }
  }

  const brief = text(res.body?.brief, 256_000)
  completeness.brief = brief === null ? 'not available' : brief.endsWith('…[truncated]') ? 'too large' : 'captured'
  completeness.attempts = 'captured'
  completeness.transcripts = transcripts ? status : 'not available'
  await prisma.factoryTask.updateMany({ where: live, data: { ...(brief !== null && { brief }), attemptCount: attempts.length, completeness } })
  // The number and the place only, never what was found.
  if (found.count) console.warn(`[factory-tasks] scrubbed ${found.count} secret(s) from task ${id}`)
}

/** A task that keeps failing is marked and skipped. If the mark can't be written either, the database is the problem: the page is retried. */
async function syncTask(url: string, token: string, task: Json): Promise<void> {
  const id = task?.id
  if (typeof id !== 'string' || !ID.test(id)) {
    console.error('[factory-tasks] skipped a task without a usable id')
    return
  }
  try {
    await storeTask(url, token, id, task)
    tries.delete(id)
  } catch (e) {
    if (e instanceof Unavailable) throw e
    // Kept after a skip: a retried page must not start this task's count again.
    const tried = (tries.get(id) ?? 0) + 1
    tries.set(id, tried)
    if (tried < TRIES) throw e
    await prisma.factoryTask.createMany({ data: [{ id, repo: '' }], skipDuplicates: true })
    await prisma.factoryTask.updateMany({ where: { id, purgedAt: null }, data: { completeness: { brief: 'pending', attempts: 'pending', transcripts: 'pending' } } })
    console.error(`[factory-tasks] task ${id} skipped after ${tried} tries: ${scrubSecrets(describeDbError(e).split(token).join('[REDACTED]')).text}`)
  }
}

/** One page of the task list. True when more is waiting. */
async function page(url: string, token: string): Promise<boolean> {
  const cursor = (await prisma.dispatcherCursor.findUnique({ where: { id: 'tasks' } }))?.cursor ?? ''
  const { status, body } = await get(url, token, `?cursor=${encodeURIComponent(cursor)}&limit=${PAGE}`)
  if (status === 404 || (Array.isArray(body?.tasks) && body.next === undefined)) {
    notBefore = Date.now() + RETRY_UNAVAILABLE_MS
    console.warn('[factory-tasks] the dispatcher does not serve the task list yet; trying again in a day')
    return false
  }
  if (typeof body?.next !== 'string' || !Array.isArray(body.tasks)) throw new Error('malformed response')
  if (body.reset && cursor) console.warn('[factory-tasks] the task list started again from the beginning')
  for (const task of body.tasks as Json[]) {
    if (isStopping()) return false
    await syncTask(url, token, task)
  }
  await prisma.dispatcherCursor.upsert({ where: { id: 'tasks' }, create: { id: 'tasks', cursor: body.next }, update: { cursor: body.next } })
  failures = 0
  return body.more === true && body.next !== cursor
}

export async function runFactoryTasks(): Promise<void> {
  if (Date.now() < notBefore) return
  const url = process.env.DISPATCHER_EVENTS_URL?.trim().replace(/\/+$/, '')
  const token = process.env.DISPATCHER_EVENTS_TOKEN?.trim()
  const off = !url || !token ? 'DISPATCHER_EVENTS_URL and DISPATCHER_EVENTS_TOKEN must both be set'
    : !(await captureOn()) ? 'the setting factory.logs.enabled is switched off' : ''
  if (off && off !== saidOff) console.warn(`[factory-tasks] off: ${off}`)
  saidOff = off
  if (off || !url || !token) return
  if (Date.now() < lastDone + 1000 * (await getSetting<number>('factory.logs.syncSeconds'))) return
  try {
    checkUrl(url)
    while (!isStopping() && (await captureOn()) && (await page(url, token)));
    lastDone = Date.now()
  } catch (e) {
    notBefore = Math.max(notBefore, Date.now() + backoffMs(failures++))
    // Prisma's full message quotes the values it was given.
    console.error(`[factory-tasks] failed: ${e instanceof Error && e.name.startsWith('Prisma') ? describeDbError(e) : failureText(e, token)}`)
  }
}
