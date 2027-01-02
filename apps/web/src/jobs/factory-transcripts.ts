/**
 * Keeps the coding agents' full transcripts (docs/design/factory-logging.md, L9b):
 *   GET {DISPATCHER_EVENTS_URL}/api/v1/transcripts/<id>   with DISPATCHER_ARCHIVE_TOKEN: gzip bytes; 404 or 410: none kept
 * A row is marked only after its object is stored: a crash leaves it pending, and at most an object nobody points at.
 * A transcript is untrusted data: nothing of it, no token and no address is logged. Failure counts are in memory.
 */
import { createHash } from 'node:crypto'
import { promisify } from 'node:util'
import { gunzip, gzip } from 'node:zlib'
import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db'
import { logStoreMissing, putLogObject, readExactly } from '@/lib/factory-log-store'
import { ownSecrets, scrubSecrets } from '@/lib/redact'
import { getSetting } from '@/lib/settings-registry'
import { isStopping } from '@/worker/state'
import { backoffMs, retryAfterMs } from './dispatcher-events'
import { TRANSCRIPT_ORDER, pace } from './factory-tasks'

const [PER_RUN, TRIES, RETRY_MS] = [5, 8, 5 * 60_000] // a run; faults before 'failed'; first wait, then doubled
const LIVE = { status: 'pending', attempt: { purgedAt: null, task: { purgedAt: null } } }

class Bad extends Error {} // the transcript is at fault: counted. A dispatcher, store or database error is not
class Unavailable extends Error {}
const held = new Map<string, { tries: number; until: number }>()
let [notBefore, failures, saidOff] = [0, 0, '']

/** Line by line: a JSON line stays JSON. Other lines are scrubbed in blocks, so that a key over several lines goes too. */
async function scrubTranscript(raw: Buffer): Promise<{ bytes: Buffer; count: number }> {
  const secrets = ownSecrets()
  let count = 0
  const scrub = (s: string) => { const r = scrubSecrets(s, secrets); count += r.count; return r.text }
  // A value such as a password is only recognisable together with its name.
  const hit = (key: string, v: unknown) => scrubSecrets(JSON.stringify({ [key]: v }), []).count > 0
  const clean = (v: unknown, key: string): unknown => {
    if (Array.isArray(v)) return v.map(x => clean(x, key))
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [scrub(k), clean(x, k)]))
    const value = typeof v === 'string' ? scrub(v) : v
    if ((typeof value !== 'string' && typeof value !== 'number') || !hit(key, 'x') || !hit(key, value)) return value
    count++
    return '[REDACTED]'
  }
  const text = raw.toString()
  let [out, done, lines] = ['', 0, 0]
  // No split into lines: millions of tiny ones would be an array of that size.
  for (const { 0: line, index } of text.matchAll(/^[{[][^\n]*/gm)) {
    if (++lines % 10_000 === 0) await new Promise(setImmediate) // a file of tiny lines must not stall the worker
    let value: unknown
    try { value = JSON.parse(line) } catch { continue }
    out += scrub(text.slice(done, index)) + JSON.stringify(clean(value, ''))
    done = index + line.length
  }
  return { bytes: Buffer.from(out + scrub(text.slice(done))), count }
}

type Row = { id: string; taskId: string; gzBytes: bigint | null; sourceSha256: string | null; truncated: boolean | null }

/** Fetches and stores one transcript; returns what its row becomes. */
async function archive(url: string, token: string, row: Row): Promise<Prisma.FactoryTranscriptUpdateManyMutationInput> {
  const maxBytes = (await getSetting<number>('factory.logs.transcripts.maxMiB')) * 1024 * 1024
  const size = Number(row.gzBytes)
  if (size > maxBytes) return { status: 'too large' }
  await pace()
  const init: RequestInit = { headers: { Authorization: `Bearer ${token}` }, redirect: 'error', signal: AbortSignal.timeout(120_000) }
  const res = await fetch(`${url}/api/v1/transcripts/${encodeURIComponent(row.id)}`, init)
  if (res.status !== 200) {
    await res.body?.cancel()
    if (res.status === 404 || res.status === 410) return { status: 'not kept' }
    if (![401, 403, 429, 502, 503, 504].includes(res.status)) throw new Bad(`HTTP ${res.status}`)
    notBefore = Date.now() + retryAfterMs(res)
    throw new Unavailable(`HTTP ${res.status}`)
  }
  const packed = await readExactly((res.body ?? []) as unknown as AsyncIterable<Uint8Array>, size)
  if (!packed || createHash('sha256').update(packed).digest('hex') !== row.sourceSha256) throw new Bad('size or sha256 is not as announced')
  let clean: { bytes: Buffer; count: number }
  try {
    clean = await scrubTranscript(await promisify(gunzip)(packed, { maxOutputLength: maxBytes }))
  } catch (e) {
    if ((e as { code?: string }).code === 'ERR_BUFFER_TOO_LARGE') return { status: 'too large' }
    throw new Bad('cannot be unpacked or scrubbed')
  }
  const put = await putLogObject(`transcript:${row.id}`, await promisify(gzip)(clean.bytes))
  if (put.status === 'too large') return { status: 'too large' }
  if (put.status !== 'stored') throw new Unavailable('the log store is not configured')
  if (clean.count) console.warn(`[factory-transcripts] scrubbed ${clean.count} secret(s) from transcript ${row.id}`)
  const { objectKey, storedBytes, storedSha256, wrappedKey } = put
  return { status: row.truncated ? 'truncated' : 'captured', objectKey, storedBytes, storedSha256, wrappedKey, bytes: clean.bytes.length, redactionCount: clean.count }
}

/** Brings tasks still listed as pending in line with their rows: after a fetch, a crash, or the task sync writing at the same moment. */
async function relist(): Promise<void> {
  const where = { purgedAt: null, completeness: { path: ['transcripts'], equals: 'pending' },
    attempts: { some: { transcripts: { some: {} } }, every: { transcripts: { none: { status: 'pending' } } } } }
  for (const { id, completeness } of await prisma.factoryTask.findMany({ where, take: 20, select: { id: true, completeness: true } })) {
    const rows = await prisma.factoryTranscript.findMany({ where: { taskId: id }, select: { status: true } })
    const transcripts = TRANSCRIPT_ORDER.find(s => rows.some(r => r.status === s))!
    await prisma.factoryTask.updateMany({ where: { id, purgedAt: null }, data: { completeness: { ...(completeness as Record<string, string>), transcripts } } })
  }
}

/** Why archiving is off, or ''. Names variables and settings, never their values. */
async function offReason(url: string, token: string): Promise<string> {
  if (!url || !token) return 'DISPATCHER_EVENTS_URL and DISPATCHER_ARCHIVE_TOKEN must both be set'
  if (!url.startsWith('https://')) return 'DISPATCHER_EVENTS_URL must use https'
  for (const key of ['factory.logs.enabled', 'factory.logs.transcripts.enabled'])
    if (!(await getSetting<boolean>(key, { cached: false }))) return `the setting ${key} is switched off`
  try {
    const missing = logStoreMissing()
    return missing.length ? `the log store is not configured (${missing.join(', ')})` : ''
  } catch (e) { return (e as Error).message }
}

const label = (e: { name?: string; code?: string; message?: string; cause?: { code?: string } }) => (e instanceof Unavailable ? e.message : `${e.name} ${e.cause?.code ?? e.code ?? ''}`)

export async function runFactoryTranscripts(): Promise<void> {
  if (Date.now() < notBefore) return
  const url = process.env.DISPATCHER_EVENTS_URL?.trim().replace(/\/+$/, '') ?? ''
  const token = process.env.DISPATCHER_ARCHIVE_TOKEN?.trim() ?? ''
  const off = await offReason(url, token)
  if (off && off !== saidOff) console.warn(`[factory-transcripts] off: ${off}`)
  saidOff = off
  if (off) return
  // Not a row that was purged or marked meanwhile; its object then stays unreferenced.
  const mark = (id: string, data: Prisma.FactoryTranscriptUpdateManyMutationInput) => prisma.factoryTranscript.updateMany({ where: { id, ...LIVE }, data })
  try {
    await relist()
    const waiting = [...held].filter(([, h]) => h.until > Date.now()).map(([id]) => id)
    const rows = await prisma.factoryTranscript.findMany({
      where: { ...LIVE, id: { notIn: waiting }, OR: [{ complete: true }, { attempt: { endedAt: { not: null } } }] },
      orderBy: [{ attempt: { startedAt: { sort: 'desc', nulls: 'last' } } }, { firstSeenAt: 'desc' }],
      take: PER_RUN, select: { id: true, taskId: true, gzBytes: true, sourceSha256: true, truncated: true },
    })
    for (const row of rows) {
      if (isStopping() || (await offReason(url, token))) return
      const tries = held.get(row.id)?.tries ?? 0
      try {
        await mark(row.id, await archive(url, token, row))
        failures = 0
      } catch (e) {
        if (!(e instanceof Bad)) {
          held.set(row.id, { tries, until: Date.now() + RETRY_MS }) // so that it does not block the others
          throw e
        }
        console.error(`[factory-transcripts] transcript ${row.id} failed, try ${tries + 1} of ${TRIES}: ${e.message}`)
        if (tries + 1 >= TRIES) await mark(row.id, { status: 'failed' })
        else held.set(row.id, { tries: tries + 1, until: Date.now() + RETRY_MS * 2 ** tries })
      }
    }
  } catch (e) {
    notBefore = Math.max(notBefore, Date.now() + backoffMs(failures++))
    console.error(`[factory-transcripts] stopped: ${label(e as Parameters<typeof label>[0])}`)
  }
}
