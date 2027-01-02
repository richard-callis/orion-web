/**
 * Keeps the coding agents' full transcripts (docs/design/factory-logging.md, L9b):
 *   GET {DISPATCHER_EVENTS_URL}/api/v1/transcripts/<id>   with DISPATCHER_ARCHIVE_TOKEN: gzip bytes; 410 or unknown_id: none kept
 * A row is marked only after its object is stored: a crash leaves it pending, and at most one object nobody points at
 * per try (L9d reports them).
 * A transcript is untrusted data: nothing of it, no token and no address is logged. Failure counts are in memory.
 */
import { createHash } from 'node:crypto'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createGunzip, createGzip } from 'node:zlib'
import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db'
import { readJson } from '@/lib/dispatcher-http'
import { logStoreMissing, putLogObject, readExactly } from '@/lib/factory-log-store'
import { ownSecrets, scrubSecrets } from '@/lib/redact'
import { getSetting } from '@/lib/settings-registry'
import { isStopping } from '@/worker/state'
import { backoffMs, checkUrl, retryAfterMs } from './dispatcher-events'
import { TRANSCRIPT_ORDER, pace } from './factory-tasks'

const [PER_RUN, TRIES, RETRY_MS] = [5, 8, 5 * 60_000] // a run; faults before 'failed'; first wait, then doubled
// Memory limits: a longer line makes the transcript too large; other text is scrubbed in blocks, not cut inside a key.
const [MAX_LINE, BLOCK, KEY_SPAN] = [16 * 1024 * 1024, 1024 * 1024, 64 * 1024]
const LIVE = { status: 'pending', attempt: { purgedAt: null, task: { purgedAt: null } } }

class Bad extends Error {} // the transcript is at fault: counted. A dispatcher, store or database error is not
class Unavailable extends Error {}
class TooLarge extends Error {}
const held = new Map<string, { tries: number; until: number; sha: string | null }>()
const triesOf = ({ id, sourceSha256 }: Row) => (held.get(id)?.sha === sourceSha256 ? held.get(id)!.tries : 0) // of this file
let [notBefore, failures, saidOff] = [0, 0, '']
let [stage, saidUnserved] = ['database', false] // what a run was talking to, for its error line
let served = false // a transcript came, so the endpoint exists

/** Unpacks, scrubs and packs in pieces: only packed bytes are held whole. A JSON line stays JSON; other lines are
 *  scrubbed in blocks, so that a key over several lines goes too. */
async function scrubTranscript(packed: Buffer, maxBytes: number): Promise<{ bytes: Buffer; length: number; count: number }> {
  const secrets = ownSecrets()
  let count = 0
  const scrub = (s: string) => { const r = scrubSecrets(s, secrets); count += r.count; return r.text }
  // A value such as a password is only recognisable together with its name.
  const hit = (key: string, v: unknown) => scrubSecrets(JSON.stringify({ [key]: v }), []).count > 0
  const named = new Map<string, boolean>() // per key: a line can hold millions of values
  const isNamed = (key: string) => {
    const known = named.get(key) ?? hit(key, 'x')
    if (named.size < 10_000) named.set(key, known)
    return known
  }
  const clean = (v: unknown, key: string): unknown => {
    if (Array.isArray(v)) return v.map(x => clean(x, key))
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [scrub(k), clean(x, k)]))
    const value = typeof v === 'string' ? scrub(v) : v
    if ((typeof value !== 'string' && typeof value !== 'number') || !isNamed(key) || !hit(key, value)) return value
    count++
    return '[REDACTED]'
  }
  let [block, out, length] = ['', '', 0]
  const take = (line: string) => {
    const start = line.search(/[^ \t\r\uFEFF]/)
    if (line[start] === '{' || line[start] === '[') {
      const before = count
      try {
        const body = line.slice(start).replace(/\n$/, '')
        const json = JSON.stringify(clean(JSON.parse(body), ''))
        // As it was, unless something was redacted, here or in what parsing drops (a repeated key).
        const redacted = count > before || (json !== body && scrubSecrets(body, secrets).count > 0)
        out += (block && scrub(block)) + (redacted ? line.slice(0, start) + json + (line.endsWith('\n') ? '\n' : '') : line)
        block = ''
        return
      } catch { count = before } // not JSON, or nested too deeply: text
    }
    block += line
    if (block.length < BLOCK) return
    const begin = block.lastIndexOf('-----BEGIN ')
    const open = begin >= 0 && block.length - begin < KEY_SPAN && !block.includes('-----END ', begin)
    const cut = open ? block.lastIndexOf('\n', begin) + 1 || begin : block.length
    out += scrub(block.slice(0, cut))
    block = block.slice(cut)
  }
  const parts: Buffer[] = []
  await pipeline(Readable.from([packed]), createGunzip(), async function* (chunks: AsyncIterable<Buffer>) {
    let line: Buffer[] = []
    let [carried, total, since] = [0, 0, 0]
    for await (const chunk of chunks) {
      if ((total += chunk.length) > maxBytes) throw new TooLarge()
      let at = 0
      for (let nl = chunk.indexOf(10); nl >= 0; at = nl + 1, nl = chunk.indexOf(10, at)) {
        const end = chunk.subarray(at, nl + 1)
        take((line.length ? Buffer.concat([...line, end]) : end).toString())
        ;[line, carried] = [[], 0]
      }
      line.push(chunk.subarray(at))
      if ((carried += chunk.length - at) > MAX_LINE) throw new TooLarge()
      if ((since += chunk.length) >= BLOCK) {
        since = 0
        await new Promise(setImmediate) // between chunks; one line is scrubbed without a pause
      }
      if (out) { length += Buffer.byteLength(out); yield out; out = '' }
    }
    if (carried) take(Buffer.concat(line).toString())
    out += scrub(block)
    length += Buffer.byteLength(out)
    yield out
  }, createGzip(), async (chunks: AsyncIterable<Buffer>) => { for await (const c of chunks) parts.push(c) })
  return { bytes: Buffer.concat(parts), length, count }
}

type Row = { id: string; taskId: string; gzBytes: bigint | null; sourceSha256: string | null; truncated: boolean | null }

/** Fetches and stores one transcript; returns what its row becomes, or null to stop the run and leave it. */
async function archive(url: string, token: string, row: Row, off: () => Promise<boolean>, others: boolean): Promise<Prisma.FactoryTranscriptUpdateManyMutationInput | null> {
  stage = 'database'
  const maxBytes = (await getSetting<number>('factory.logs.transcripts.maxMiB')) * 1024 * 1024
  const size = Number(row.gzBytes)
  if (size > maxBytes) return { status: 'too large' }
  await pace()
  if (await off()) return null
  stage = 'dispatcher'
  const headers = { Authorization: `Bearer ${token}`, 'Accept-Encoding': 'identity' } // the stored bytes, not unpacked by fetch
  const init: RequestInit = { headers, redirect: 'error', signal: AbortSignal.timeout(120_000) }
  const res = await fetch(`${url}/api/v1/transcripts/${encodeURIComponent(row.id)}`, init)
  if (res.status === 404) {
    // Any other 404: before a transcript came, the dispatcher does not serve them yet; after, this one is at fault.
    const body = (await readJson(res, 1024).catch(() => null)) as { error?: unknown } | null
    if (body?.error === 'unknown_id') return { status: 'not kept' }
    if (served) throw new Bad('HTTP 404')
    if (!saidUnserved) console.warn('[factory-transcripts] the dispatcher does not serve transcripts yet; trying again in a day')
    saidUnserved = true
    notBefore = Date.now() + 24 * 60 * 60_000
    // Another row goes first next time, in case the 404 is this one's own.
    if (others) held.set(row.id, { tries: triesOf(row), until: notBefore + 24 * 60 * 60_000, sha: row.sourceSha256 })
    return null
  }
  if (res.status !== 200) {
    await res.body?.cancel()
    if (res.status === 410) return { status: 'not kept' }
    if (res.status !== 408 && res.status < 500 && ![401, 403, 429].includes(res.status)) throw new Bad(`HTTP ${res.status}`)
    notBefore = Date.now() + retryAfterMs(res)
    throw new Unavailable([401, 403].includes(res.status) ? `the dispatcher refused DISPATCHER_ARCHIVE_TOKEN (HTTP ${res.status})` : `dispatcher: HTTP ${res.status}`)
  }
  ;[saidUnserved, served] = [false, true]
  if ((res.headers.get('content-encoding') ?? 'identity') !== 'identity') {
    await res.body?.cancel()
    throw new Unavailable('dispatcher: a Content-Encoding is set, but the stored bytes are needed')
  }
  let packed: Buffer | null
  try {
    packed = await readExactly((res.body ?? []) as unknown as AsyncIterable<Uint8Array>, size)
  } catch { throw new Bad('the download broke off') }
  if (!packed || createHash('sha256').update(packed).digest('hex') !== row.sourceSha256) throw new Bad('size or sha256 is not as announced')
  let clean: Awaited<ReturnType<typeof scrubTranscript>>
  try {
    clean = await scrubTranscript(packed, maxBytes)
  } catch (e) {
    if (e instanceof TooLarge) return { status: 'too large' }
    throw new Bad('cannot be unpacked or scrubbed')
  }
  if (await off()) return null
  stage = 'log store'
  const put = await putLogObject(`transcript:${row.id}`, clean.bytes)
  if (put.status === 'too large') return { status: 'too large' }
  if (put.status !== 'stored') throw new Unavailable('the log store is not configured')
  if (clean.count) console.warn(`[factory-transcripts] scrubbed ${clean.count} secret(s) from transcript ${row.id}`)
  const { objectKey, storedBytes, storedSha256, wrappedKey } = put
  return { status: row.truncated ? 'truncated' : 'captured', objectKey, storedBytes, storedSha256, wrappedKey, bytes: clean.length, redactionCount: clean.count }
}

/** Brings tasks still listed as pending in line with their rows: after a fetch, a crash, or the task sync writing at the same moment. */
async function relist(): Promise<void> {
  const where = { purgedAt: null, completeness: { path: ['transcripts'], equals: 'pending' },
    attempts: { some: { transcripts: { some: {} } }, every: { transcripts: { none: { status: 'pending' } } } } }
  for (const { id, completeness } of await prisma.factoryTask.findMany({ where, take: 20, select: { id: true, completeness: true } })) {
    const rows = await prisma.factoryTranscript.findMany({ where: { taskId: id }, select: { status: true } })
    const transcripts = TRANSCRIPT_ORDER.find(s => rows.some(r => r.status === s))!
    // Only over the value read: the task sync writes this column too, and the next run tries again.
    const where = { id, purgedAt: null, completeness: { equals: completeness as Prisma.InputJsonValue } }
    await prisma.factoryTask.updateMany({ where, data: { completeness: { ...(completeness as Record<string, string>), transcripts } } })
  }
}

/** Why archiving is off, or ''. Names variables and settings, never their values. */
async function offReason(url: string, token: string): Promise<string> {
  if (!url || !token) return 'DISPATCHER_EVENTS_URL and DISPATCHER_ARCHIVE_TOKEN must both be set'
  try { checkUrl(url) } catch (e) { return (e as Error).message }
  if (!url.startsWith('https://')) return 'DISPATCHER_EVENTS_URL must use https'
  for (const key of ['factory.logs.enabled', 'factory.logs.transcripts.enabled'])
    if (!(await getSetting<boolean>(key, { cached: false }))) return `the setting ${key} is switched off`
  try {
    const missing = logStoreMissing()
    return missing.length ? `the log store is not configured (${missing.join(', ')})` : ''
  } catch (e) { return (e as Error).message }
}

const label = (e: { name?: string; code?: string; message?: string; cause?: { code?: string } }) =>
  (e instanceof Unavailable ? e.message : `${stage}: ${e.name} ${e.cause?.code ?? e.code ?? ''}`.trim())

export async function runFactoryTranscripts(): Promise<void> {
  if (Date.now() < notBefore) return
  const url = process.env.DISPATCHER_EVENTS_URL?.trim().replace(/\/+$/, '') ?? ''
  const token = process.env.DISPATCHER_ARCHIVE_TOKEN?.trim() ?? ''
  const off = await offReason(url, token)
  if (off && off !== saidOff) console.warn(`[factory-transcripts] off: ${off}`)
  saidOff = off
  if (off) return
  // Not a row that was purged or marked meanwhile; its object then stays unreferenced.
  // Nor one whose announced file changed meanwhile.
  const mark = ({ id, sourceSha256 }: Row, data: Prisma.FactoryTranscriptUpdateManyMutationInput) => {
    stage = 'database'
    return prisma.factoryTranscript.updateMany({ where: { id, sourceSha256, ...LIVE }, data })
  }
  const stop = async () => isStopping() || !!(await offReason(url, token))
  try {
    stage = 'database'
    await relist()
    const waiting = [...held].filter(([, h]) => h.until > Date.now())
    const rows = await prisma.factoryTranscript.findMany({
      where: { ...LIVE, NOT: waiting.map(([id, h]) => ({ id, sourceSha256: h.sha })), gzBytes: { not: null }, sourceSha256: { not: null }, OR: [{ complete: true }, { attempt: { endedAt: { not: null } } }] },
      orderBy: [{ attempt: { startedAt: { sort: 'desc', nulls: 'last' } } }, { firstSeenAt: 'desc' }],
      take: PER_RUN, select: { id: true, taskId: true, gzBytes: true, sourceSha256: true, truncated: true },
    })
    for (const row of rows) {
      if (await stop()) return
      const tries = triesOf(row)
      try {
        const data = await archive(url, token, row, stop, rows.length > 1)
        if (!data) return
        await mark(row, data)
        held.delete(row.id)
        failures = 0
      } catch (e) {
        if (!(e instanceof Bad)) {
          held.set(row.id, { tries, until: Date.now() + RETRY_MS, sha: row.sourceSha256 }) // so that it does not block the others
          throw e
        }
        console.error(`[factory-transcripts] transcript ${row.id} failed, try ${tries + 1} of ${TRIES}: ${e.message}`)
        if (tries + 1 >= TRIES) {
          await mark(row, { status: 'failed' })
          held.delete(row.id)
        } else held.set(row.id, { tries: tries + 1, until: Date.now() + RETRY_MS * 2 ** tries, sha: row.sourceSha256 })
      }
    }
    failures = 0
  } catch (e) {
    notBefore = Math.max(notBefore, Date.now() + backoffMs(failures++))
    console.error(`[factory-transcripts] ${label(e as Parameters<typeof label>[0])}; trying again in ${Math.ceil((notBefore - Date.now()) / 1000)} s`)
  }
}
