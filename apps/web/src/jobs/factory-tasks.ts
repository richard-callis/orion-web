/**
 * Keeps every dispatcher task with its brief, attempts, transcript rows, gate entries and findings
 * (docs/design/factory-logging.md, L6a and L6b). Log tails are not read yet.
 *
 *   GET {DISPATCHER_EVENTS_URL}/api/v1/tasks?cursor=<c>&limit=<n>   { next, more, reset?, tasks }
 *   GET {DISPATCHER_EVENTS_URL}/api/v1/tasks/<id>/attempts          { brief, attempts }
 *   GET {DISPATCHER_EVENTS_URL}/api/v1/tasks/<id>/gate              { state, note?, rounds }
 *
 * The cursor moves only after every task of a page is stored or skipped, and every write can be repeated.
 * A skipped task, or one whose attempts are not served yet, is marked `reread` and read again later.
 * A task with a gate is marked `gate: pending` until its gate is read, a few tasks a run, newest first.
 * The row `tasks-connection` says whether the two variables are set (never what they hold), for the web container.
 * All text is written by agents: untrusted data, scrubbed and capped, never acted on.
 */
import { setTimeout as sleep } from 'node:timers/promises'
import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db'
import { readJson } from '@/lib/dispatcher-http'
import { ownSecrets, scrubSecrets } from '@/lib/redact'
import { getSetting } from '@/lib/settings-registry'
import { isStopping } from '@/worker/state'
import { MAX_BYTES, backoffMs, checkUrl, describeDbError, failureText, parseTime, retryAfterMs, scrubber } from './dispatcher-events'

const PAGE = 20 // tasks: small, so a retried page is cheap
const TRIES = 3 // of one task before it is skipped
const REREAD = 5 // marked tasks read again in one run
const GATES = 20 // gates read in one run
const RETRY_SKIPPED_MS = 60 * 60_000
const RETRY_BUSY_MS = 5 * 60_000 // of a gate the dispatcher was too busy for
const RETRY_UNAVAILABLE_MS = 24 * 60 * 60_000
const MODELS_MAX = 16_000 // characters of usage.models
const ID = /^\w[\w.:-]{0,199}$/ // no leading dot: '.' and '..' would change the request's path
const SETTLED = ['captured', 'truncated', 'too large', 'not kept', 'failed', 'purged'] // statuses a later failure must not replace
// Least complete first: a task's transcripts item is the first that any of its rows has.
export const TRANSCRIPT_ORDER = ['pending', 'off', 'failed', 'lost', 'too large', 'not kept', 'not available', 'purged', 'truncated', 'captured']

/** The dispatcher as a whole can't answer: never a reason to skip a task. */
class Unavailable extends Error {}

type Json = Record<string, unknown>
type Found = { count: number; record?: boolean } // record: the task's own fields are stored
let notBefore = 0
let lastDone = 0
let lastRequest = 0
let failures = 0
let saidOff = ''
let storedLink = '' // what this process last wrote to `tasks-connection`
const tries = new Map<string, number>()
const done = new Set<string>() // list entries of the current page that are stored or skipped
let doneAt = '' // the cursor of that page
const reread = new Map<string, number>() // task id -> when it was last read in vain
let rereadFrom = '' // re-reading goes round the marked tasks by id
let gateAskAt = 0 // later than now while the dispatcher does not serve gates
const gateFailed = new Map<string, number>() // task id -> when its gate may be asked for again

const count = (v: unknown) => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null)
// For the INT4 columns: a larger number would make the whole insert fail.
const int = (v: unknown) => { const n = count(v); return n !== null && n <= 2_147_483_647 ? n : null }
const captureOn = () => getSetting<boolean>('factory.logs.enabled', { cached: false })
const transcriptsOn = () => getSetting<boolean>('factory.logs.transcripts.enabled')
// Prisma's full message quotes the values it was given.
const why = (e: unknown, token: string) =>
  scrubSecrets(e instanceof Error && e.name.startsWith('Prisma') ? describeDbError(e).split(token).join('[REDACTED]') : failureText(e, token)).text.trim()

/** Waits for a request slot: factory.logs.backfill.perMinute covers this sync and the transcript archive together. */
export async function pace(): Promise<void> {
  const perMinute = await getSetting<number>('factory.logs.backfill.perMinute')
  const at = Math.max(Date.now(), lastRequest + 60_000 / perMinute)
  lastRequest = at // taken before the wait, so the two jobs can't get the same slot
  await sleep(at - Date.now())
}

async function get(url: string, token: string, path: string): Promise<{ status: number; body: Json | null }> {
  await pace()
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
    throw new Unavailable(`HTTP ${res.status} from /api/v1/tasks${path}`)
  }
  throw new Error(`HTTP ${res.status} from /api/v1/tasks${path}`)
}

/** A task's stored completeness with `items` put in, except over a settled status (a captured or purged gate can still get new entries). The re-read mark is dropped. */
async function merged(id: string, items: Record<string, string>): Promise<Record<string, string>> {
  const row = await prisma.factoryTask.findUnique({ where: { id }, select: { completeness: true } })
  const { reread: _, ...kept } = (row?.completeness ?? {}) as Record<string, string>
  for (const [item, status] of Object.entries(items)) if (!SETTLED.includes(kept[item]) || (item === 'gate' && ['captured', 'purged'].includes(kept[item]))) kept[item] = status
  return kept
}

/** usage.models, whatever its shape, with every string and key scrubbed. */
function scrubModels(v: unknown, scrub: (s: string) => string): Prisma.InputJsonValue | typeof Prisma.DbNull {
  if (v === undefined || v === null) return Prisma.DbNull
  if (JSON.stringify(v).length > MODELS_MAX) return '[too large]'
  const walk = (x: unknown): unknown =>
    typeof x === 'string' ? scrub(x)
      : Array.isArray(x) ? x.map(walk)
      : x && typeof x === 'object' ? Object.fromEntries(Object.entries(x).map(([k, y]) => [scrub(k), walk(y)]))
      : x
  return walk(v) as Prisma.InputJsonValue
}

/** Runs one store, then logs how many secrets it removed, also when it failed. */
async function counted(id: string, store: (found: Found) => Promise<void>, found: Found = { count: 0 }): Promise<void> {
  try {
    await store(found)
  } finally {
    // The number and the place only, never what was found.
    if (found.count) console.warn(`[factory-tasks] scrubbed ${found.count} secret(s) from task ${id}`)
  }
}

/** Stores one task, then its attempts. A purged task or attempt is left as it is. */
async function storeTask(url: string, token: string, id: string, task: Json, found: Found): Promise<void> {
  const scrub = scrubber(ownSecrets(), found)
  const text = (v: unknown, max?: number) => (typeof v === 'string' ? scrub(v, max) : null)
  const repo = scrub(task.repo)
  const gateState = text(task.gate_state)

  await prisma.factoryTask.createMany({ data: [{ id, repo }], skipDuplicates: true })
  const stored = await prisma.factoryTask.updateMany({ where: { id, purgedAt: null }, data: {
    repo, ref: text(task.ref), branch: text(task.branch), profile: text(task.profile), role: text(task.role),
    state: text(task.state) ?? 'unknown', summary: text(task.summary, 64_000), error: text(task.error, 64_000),
    prUrl: text(task.pr_url), originTask: text(task.origin_task), gateState, gateRound: count(task.gate_round) ?? 0,
    createdAt: parseTime(task.created_at), updatedAt: parseTime(task.updated_at), finishedAt: parseTime(task.finished_at),
  } })
  found.record = stored.count > 0
  gateFailed.delete(id) // the list sent it again: its gate may have changed
  if (found.record) await storeAttempts(url, token, id, gateState, found, { record: 'captured' })
}

/** Reads and stores a task's brief, attempts and transcript rows, and what of them is complete. */
async function storeAttempts(url: string, token: string, id: string, gateState: string | null, found: Found, items: Record<string, string>): Promise<void> {
  const scrub = scrubber(ownSecrets(), found)
  const text = (v: unknown, max?: number) => (typeof v === 'string' ? scrub(v, max) : null)
  const live = { id, purgedAt: null }
  const gate: Record<string, string> = gateState ? { gate: 'pending' } : {}

  const res = await get(url, token, `/${encodeURIComponent(id)}/attempts`)
  // It may have been purged while the request waited or ran.
  if (!(await prisma.factoryTask.findFirst({ where: live, select: { id: true } }))) return
  if (res.status === 404) {
    const unknown = res.body?.error === 'unknown_id'
    const status = unknown ? 'lost' : 'not available'
    const completeness = await merged(id, { ...items, ...gate, brief: status, attempts: status, transcripts: status })
    // Any other 404: the dispatcher does not serve attempts yet.
    if (!unknown) {
      completeness.reread = status
      reread.set(id, Date.now())
    }
    await prisma.factoryTask.updateMany({ where: live, data: { completeness } })
    return
  }
  const attempts = res.body?.attempts
  if (!Array.isArray(attempts)) throw new Error(`malformed attempts of task ${id}`)
  const status = (await transcriptsOn()) ? 'pending' : 'off'
  let purged = 0

  for (const a of attempts as Json[]) {
    const n = count(a?.n)
    if (n === null) throw new Error(`attempt without a number in task ${id}`)
    const usage = (a.usage ?? {}) as Json
    const key = { taskId: id, n }
    const kind = scrub(a.kind)
    await prisma.factoryAttempt.createMany({ data: [{ ...key, kind }], skipDuplicates: true })
    const attempt = await prisma.factoryAttempt.updateMany({ where: { ...key, purgedAt: null }, data: {
      kind, runner: text(a.runner), substrate: text(a.substrate), model: text(a.model), state: text(a.state), outcome: text(a.outcome),
      startedAt: parseTime(a.started_at), endedAt: parseTime(a.ended_at),
      costUsd: typeof usage.cost_usd === 'number' ? usage.cost_usd : null,
      inputTokens: count(usage.input_tokens), outputTokens: count(usage.output_tokens),
      cacheCreationTokens: count(usage.cache_creation_input_tokens), cacheReadTokens: count(usage.cache_read_input_tokens),
      usageTruncated: typeof usage.truncated === 'boolean' ? usage.truncated : null, usageModels: scrubModels(usage.models, scrub),
    } })
    if (!attempt.count) {
      purged++
      continue
    }
    for (const t of (Array.isArray(a.transcripts) ? a.transcripts : []) as Json[]) {
      if (typeof t?.id !== 'string' || !ID.test(t.id)) throw new Error(`transcript without a usable id in task ${id}`)
      await prisma.factoryTranscript.createMany({ data: [{ id: t.id, taskId: id, attemptN: n, status }], skipDuplicates: true })
      // Never one purged; one the archive job has settled only when the announced file changed: it is fetched again.
      const sha = text(t.sha256)
      const waiting = { status: { in: ['pending', 'off'] } }
      const where = sha ? { OR: [waiting, { status: { not: 'purged' }, sourceSha256: { not: sha } }] } : waiting
      await prisma.factoryTranscript.updateMany({ where: { id: t.id, ...where }, data: {
        status, complete: t.complete === true, gzBytes: count(t.gz_bytes), sourceSha256: sha,
        truncated: typeof t.truncated === 'boolean' ? t.truncated : null,
      } })
    }
  }

  const rows = await prisma.factoryTranscript.findMany({ where: { taskId: id }, select: { status: true } })
  const brief = text(res.body?.brief, 256_000)
  const completeness = await merged(id, { ...items, ...gate, brief: 'not available' })
  if (brief !== null) completeness.brief = brief.endsWith('…[truncated]') ? 'too large' : 'captured'
  completeness.attempts = purged && purged === attempts.length ? 'purged' : 'captured'
  completeness.transcripts = TRANSCRIPT_ORDER.find(s => rows.some(r => r.status === s)) ?? (purged ? 'purged' : 'not available')
  await prisma.factoryTask.updateMany({ where: live, data: { ...(brief !== null && { brief }), attemptCount: attempts.length, completeness } })
}

/** Inserts a task's gate entries and findings. Entries are only ever added, so a stored row, purged or not, is never written again. True when there are stored entries and all are purged. */
async function storeRounds(taskId: string, rounds: unknown, found: Found): Promise<boolean> {
  if (!Array.isArray(rounds)) throw new Error(`malformed gate of task ${taskId}`)
  const scrub = scrubber(ownSecrets(), found)
  const text = (v: unknown, max?: number) => (typeof v === 'string' ? scrub(v, max) : null)
  const seen = new Map<string, number>()
  let purged = 0, live = 0
  for (const r of rounds as Json[]) {
    const round = int(r?.round)
    if (round === null) {
      console.error(`[factory-tasks] left out a gate entry without a usable round in task ${taskId}`)
      continue
    }
    const base = scrub([round, r.kind, r.at, r.task_id].join(':'))
    const repeat = (seen.get(base) ?? 0) + 1
    seen.set(base, repeat)
    const entry = repeat > 1 ? `${base}:${repeat}` : base
    await prisma.factoryGateRound.createMany({ data: [{
      taskId, entry, round, kind: text(r.kind), reviewTaskId: text(r.task_id), at: parseTime(r.at),
      verdict: text(r.verdict), model: text(r.model), high: int(r.high), medium: int(r.medium), low: int(r.low),
    }], skipDuplicates: true })
    // A purged entry gets no findings either.
    if (!(await prisma.factoryGateRound.findFirst({ where: { taskId, entry, purgedAt: null }, select: { id: true } }))) {
      purged++
      continue
    }
    live++
    const findings = (Array.isArray(r.findings) ? r.findings : []) as Json[]
    const usable = findings.filter(f => count(f?.id) !== null)
    if (usable.length < findings.length) console.error(`[factory-tasks] left out a finding without a usable id in task ${taskId}, entry ${entry}`)
    await prisma.factoryFinding.createMany({ data: usable.map(f => ({
      taskId, entry, round, findingId: String(f.id), severity: text(f.severity),
      file: text(f.file), line: int(f.line), title: text(f.title), body: text(f.body, 64_000),
    })), skipDuplicates: true })
  }
  return purged > 0 && live === 0
}

/** Reads one task's gate. While the dispatcher serves none, the task is only marked. */
async function storeGate(url: string, token: string, id: string, found: Found): Promise<void> {
  const res = Date.now() < gateAskAt ? null : await get(url, token, `/${encodeURIComponent(id)}/gate`)
  const live = { id, purgedAt: null }
  const row = await prisma.factoryTask.findFirst({ where: live, select: { completeness: true } })
  if (!row) return // purged while the request waited or ran
  let gate = 'captured'
  if (res?.status === 200) {
    if (await storeRounds(id, res.body?.rounds, found)) gate = 'purged'
  } else if (res?.body?.error === 'unknown_id') {
    // What was stored before the dispatcher forgot the task is still here, unless purged.
    const stored = (where: Prisma.FactoryGateRoundWhereInput) => prisma.factoryGateRound.findFirst({ where, select: { id: true } })
    gate = (await stored({ taskId: id, purgedAt: null })) ? 'captured' : (await stored({ taskId: id })) ? 'purged' : 'lost'
  } else {
    gate = 'not available'
    if (res) {
      gateAskAt = Date.now() + RETRY_UNAVAILABLE_MS
      console.warn('[factory-tasks] the dispatcher does not serve gates yet; trying again in a day')
    }
  }
  // Not merged(): a re-read mark must stay.
  await prisma.factoryTask.updateMany({ where: live, data: { completeness: { ...(row.completeness as Record<string, string>), gate } } })
}

/** Reads a few gates a run: pending ones first, then, once served, those that were not available; each newest first. */
async function readGates(url: string, token: string): Promise<void> {
  for (const [id, until] of gateFailed) if (Date.now() >= until) gateFailed.delete(id)
  const queue = (equals: string, take: number) => prisma.factoryTask.findMany({
    where: { purgedAt: null, id: { notIn: [...gateFailed.keys()] }, completeness: { path: ['gate'], equals } },
    orderBy: [{ createdAt: { sort: 'desc', nulls: 'last' } }, { id: 'desc' }], take, select: { id: true },
  })
  const rows = await queue('pending', GATES)
  if (Date.now() >= gateAskAt && rows.length < GATES) rows.push(...(await queue('not available', GATES - rows.length)))
  for (const { id } of rows) {
    if (isStopping() || !(await captureOn())) return
    try {
      await counted(id, found => storeGate(url, token, id, found))
    } catch (e) {
      // Held back for a while, so it does not hold up the others.
      gateFailed.set(id, Date.now() + (e instanceof Unavailable ? RETRY_BUSY_MS : RETRY_SKIPPED_MS))
      if (e instanceof Unavailable) throw e
      console.error(`[factory-tasks] gate of task ${id} not read: ${why(e, token)}`)
    }
  }
}

/** A task that keeps failing is marked and skipped. If the mark can't be written either, the database is the problem: the page is retried. */
async function syncTask(url: string, token: string, task: Json): Promise<void> {
  const id = task?.id
  if (typeof id !== 'string' || !ID.test(id)) {
    console.error('[factory-tasks] skipped a task without a usable id')
    return
  }
  const found: Found = { count: 0 }
  try {
    await counted(id, f => storeTask(url, token, id, task, f), found)
    tries.delete(id)
  } catch (e) {
    if (e instanceof Unavailable) throw e
    const tried = (tries.get(id) ?? 0) + 1
    tries.set(id, tried)
    if (tried < TRIES) throw e
    await prisma.factoryTask.createMany({ data: [{ id, repo: '' }], skipDuplicates: true })
    const gate: Record<string, string> = found.record && typeof task.gate_state === 'string' && task.gate_state ? { gate: 'pending' } : {}
    const completeness = await merged(id, { ...gate, brief: 'pending', attempts: 'pending', transcripts: (await transcriptsOn()) ? 'pending' : 'off' })
    completeness.record = found.record ? 'captured' : 'lost' // a re-read only fetches the attempts
    await prisma.factoryTask.updateMany({ where: { id, purgedAt: null }, data: { completeness: { ...completeness, reread: 'pending' } } })
    reread.set(id, Date.now())
    console.error(`[factory-tasks] task ${id} skipped after ${tried} tries: ${why(e, token)}`)
    failures = 0 // a skip is progress: the next failing task starts with a short backoff
  }
}

/** Reads the attempts of marked tasks again, a few a run. A failure leaves the task as it is. */
async function rereadTasks(url: string, token: string): Promise<void> {
  const rows = await prisma.factoryTask.findMany({
    where: { purgedAt: null, id: { gt: rereadFrom }, OR: ['pending', 'not available'].map(equals => ({ completeness: { path: ['reread'], equals } })) },
    orderBy: { id: 'asc' }, take: REREAD, select: { id: true, gateState: true, completeness: true },
  })
  for (const { id, gateState, completeness } of rows) {
    if (isStopping() || !(await captureOn())) return
    const wait = (completeness as Json).reread === 'pending' ? RETRY_SKIPPED_MS : RETRY_UNAVAILABLE_MS
    if (Date.now() >= (reread.get(id) ?? 0) + wait) {
      try {
        await counted(id, found => storeAttempts(url, token, id, (completeness as Json).reread === 'pending' ? gateState : null, found, {}))
      } catch (e) {
        if (e instanceof Unavailable) {
          rereadFrom = id // the next run starts after it, so it does not hold up the others
          throw e
        }
        reread.set(id, Date.now())
        console.error(`[factory-tasks] task ${id} still not read: ${why(e, token)}`)
      }
    }
    rereadFrom = id
  }
  if (rows.length < REREAD) rereadFrom = ''
}

/** Transcripts listed as off while their setting was off are pending again once it is on. */
async function reopenTranscripts(): Promise<void> {
  if (!(await transcriptsOn())) return
  await prisma.factoryTranscript.updateMany({ where: { status: 'off' }, data: { status: 'pending' } })
  const tasks = await prisma.factoryTask.findMany({
    where: { purgedAt: null, completeness: { path: ['transcripts'], equals: 'off' } }, select: { id: true, completeness: true },
  })
  for (const { id, completeness } of tasks) {
    await prisma.factoryTask.updateMany({ where: { id, purgedAt: null }, data: { completeness: { ...(completeness as Record<string, string>), transcripts: 'pending' } } })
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
  if (typeof body?.next !== 'string' || !Array.isArray(body.tasks)) throw new Error('malformed response from /api/v1/tasks')
  if (body.reset && cursor) console.warn('[factory-tasks] the task list started again from the beginning')
  if (doneAt !== cursor) done.clear()
  doneAt = cursor
  for (const task of body.tasks as Json[]) {
    if (isStopping() || !(await captureOn())) return false
    // The whole entry, not the id: a task that changed while its page was retried is read again.
    const entry = JSON.stringify(task)
    if (done.has(entry)) continue
    await syncTask(url, token, task)
    done.add(entry)
  }
  if (body.reset && cursor) {
    await prisma.dispatcherGap.createMany({ data: [{ reason: 'task_list_reset', after: cursor, before: body.next }], skipDuplicates: true })
  }
  await prisma.dispatcherCursor.upsert({ where: { id: 'tasks' }, create: { id: 'tasks', cursor: body.next }, update: { cursor: body.next } })
  done.clear()
  tries.clear()
  failures = 0
  return body.more === true && body.next !== cursor
}

export async function runFactoryTasks(): Promise<void> {
  if (Date.now() < notBefore) return
  const url = process.env.DISPATCHER_EVENTS_URL?.trim().replace(/\/+$/, '')
  const token = process.env.DISPATCHER_EVENTS_TOKEN?.trim()
  const link = url && token ? 'set' : 'unset'
  if (link !== storedLink) {
    try {
      await prisma.dispatcherCursor.upsert({ where: { id: 'tasks-connection' }, create: { id: 'tasks-connection', cursor: link }, update: { cursor: link } })
      storedLink = link
    } catch (e) {
      console.error(`[factory-tasks] connection state not stored: ${describeDbError(e)}`)
    }
  }
  const off = !url || !token ? 'DISPATCHER_EVENTS_URL and DISPATCHER_EVENTS_TOKEN must both be set'
    : !(await captureOn()) ? 'the setting factory.logs.enabled is switched off' : ''
  if (off && off !== saidOff) console.warn(`[factory-tasks] off: ${off}`)
  saidOff = off
  if (off || !url || !token) return
  if (Date.now() < lastDone + 1000 * (await getSetting<number>('factory.logs.syncSeconds'))) return
  try {
    checkUrl(url)
    await reopenTranscripts()
    while (!isStopping() && (await captureOn()) && (await page(url, token)));
    lastDone = Date.now()
    // Only once the list is caught up, and not when it has just turned out to be unavailable.
    if (Date.now() >= notBefore) {
      await rereadTasks(url, token)
      await readGates(url, token)
    }
  } catch (e) {
    notBefore = Math.max(notBefore, Date.now() + backoffMs(failures++))
    console.error(`[factory-tasks] failed: ${why(e, token)}`)
  }
}
