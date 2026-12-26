/**
 * spec-sync (SK-W6, docs/design/spec-driven-factory.md §3.1, §4.1): reads specs/ on main of the
 * dispatcher client's repo and of each FactoryRepo row and upserts Orion's read model, and copies the
 * dispatcher's state and usage onto it (./spec-sync-dispatcher.ts). It writes only to Orion's DB and runs whether or not factory.enabled is on. Off until the dispatcher client and the
 * git provider are configured. Repo text is untrusted: parsed by lib/specs/parse.ts, never logged.
 *
 * A duplicate NNN needs no column: it is recomputed from featureDir on every sync and shows as status
 * "blocked", unless abandoned, superseded, done or paused takes precedence, on every spec with that
 * number but the one Orion saw first.
 *
 * A spec whose feature dir left main is deleted if nobody acted on it, and blocked otherwise, under the same precedence.
 */
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import cron from 'node-cron'
import type { ScheduledTask } from 'node-cron'
import { prisma } from '@/lib/db'
import { dispatcherConfig } from '@/lib/dispatcher-requests'
import { ENDED } from '@/lib/dispatcher-usage'
import { getGitProviderConfig } from '@/lib/git-provider'
import { getSetting } from '@/lib/settings-registry'
import { fetchSpecRepo, SpecKeyError } from '@/lib/specs/deploy-key'
import { assertSlug, GitReadError, LIMITS as GIT_LIMITS } from '@/lib/specs/git-reader'
import { parseClarifications, parseFeatureDir, parseTasks, parseTitle } from '@/lib/specs/parse'
import { boundShas, isStale } from '@/lib/specs/planner'
import { deriveSpecStatus, type SpecFacts } from '@/lib/specs/status'
import { copyDispatcherState } from './spec-sync-dispatcher'

type Reader = Pick<Awaited<ReturnType<typeof fetchSpecRepo>>, 'listFiles' | 'readFile' | 'history'>

/** All sync may delete: stages in its own two states, and slices nobody has started. */
const SYNCED = { state: { in: ['ready', 'invalid'] }, dispatcherRef: null }
const UNSTARTED = { state: { in: ['waiting', 'ready'] }, dispatcherRef: null }

const openRepo = async (slug: string): Promise<Reader> => {
  assertSlug(slug) // before it becomes a directory name
  return fetchSpecRepo(join(tmpdir(), 'orion-spec-repos', slug.replace('/', '+')), slug)
}

const changed = (row: object, data: object) => Object.entries(data).some(([k, v]) => !isDeepStrictEqual((row as Record<string, unknown>)[k], v))

/** Only our own errors' messages: others (Prisma) can quote a row. */
function describe(e: unknown, token?: string): string {
  if (e instanceof SpecKeyError || e instanceof GitReadError) return token ? e.message.replaceAll(token, '***') : e.message
  const { name, code } = (e ?? {}) as { name?: string; code?: string }
  return `${name ?? 'Error'}${code ? ` ${code}` : ''}`
}

/** A file on main; null when absent; text null when the reader refuses it (too large, a symlink). */
async function readText(reader: Reader, path: string): Promise<{ sha: string | null; text: string | null } | null> {
  try {
    const file = await reader.readFile('main', path)
    return file && { sha: file.sha, text: file.content.toString() }
  } catch (e) {
    if (e instanceof GitReadError && (e.code === 'too-large' || e.code === 'invalid-input')) return { sha: null, text: null }
    throw e
  }
}

/** A repo with .specify/factory.json gets its FactoryRepo row, disabled; `enabled` is never written again. */
async function syncRepoRow(reader: Reader, slug: string, now: Date) {
  const file = await readText(reader, '.specify/factory.json')
  if (!file) return
  let json: { specKit?: { version?: unknown }; constitutionSha?: unknown } | null = null
  try { json = JSON.parse(file.text ?? '') } catch { /* reported below, without the text */ }
  if (!json || typeof json !== 'object' || Array.isArray(json)) return console.warn(`[spec-sync] ${slug}: .specify/factory.json is not a JSON object`)
  const version = json.specKit?.version
  const sha = json.constitutionSha
  const found = {
    specKitVersion: typeof version === 'string' && /^[\w.+-]{1,64}$/.test(version) ? version : null,
    constitutionSha: typeof sha === 'string' && /^[0-9a-f]{40}$/.test(sha) ? sha : null,
  }
  const row = await prisma.factoryRepo.findUnique({ where: { slug } })
  // createMany + skipDuplicates is ON CONFLICT DO NOTHING: an overlapping worker may insert first.
  if (!row) await prisma.factoryRepo.createMany({ data: [{ slug, enabled: false, onboardedAt: now, ...found }], skipDuplicates: true })
  else if (!row.onboardedAt || changed(row, found)) await prisma.factoryRepo.update({ where: { slug }, data: { ...found, onboardedAt: row.onboardedAt ?? now } })
}

/** Upserts one feature dir's Spec, stages and slices. Status is set afterwards, over all of the repo's specs. */
async function syncFeature(reader: Reader, repo: string, dir: string, files: Awaited<ReturnType<Reader['listFiles']>>, listedAt: Date) {
  const read = (name: string) => readText(reader, `specs/${dir}/${name}`)
  const [spec, plan, tasks] = [await read('spec.md'), await read('plan.md'), await read('tasks.md')]
  const clarifications = typeof spec?.text === 'string' ? parseClarifications(spec.text) : { ok: false as const, errors: [] }
  const title = parseTitle(spec?.text ?? '')
  const parsed = typeof tasks?.text === 'string' ? parseTasks(tasks.text) : null
  const lastSyncedSha = (await reader.history('main', `specs/${dir}`, { limit: 1 }))[0]?.sha ?? null

  let row = await prisma.spec.findFirst({ where: { repo, featureDir: dir } })
  if (!row) {
    const id = createHash('sha256').update(`${repo}\0${dir}`).digest('hex').slice(0, 24) // two workers can't both create it
    await prisma.spec.createMany({ data: [{ id, ref: `sk-${id.slice(0, 10)}`, repo, featureDir: dir, title: title || dir }], skipDuplicates: true })
    row = await prisma.spec.findUniqueOrThrow({ where: { id } })
  }
  const specId = row.id
  // Approvals are bound to blob shas (§3.1) until a slice is sent: its ticks then change tasks.md, and
  // the post-merge check of §3.7 (SK-W8) takes over.
  const sent = await prisma.specSlice.findFirst({ where: { specId, dispatcherRef: { not: null } } })

  const stages = [['spec', spec, clarifications.ok], ['plan', plan, typeof plan?.text === 'string'], ['tasks', tasks, parsed?.ok]] as const
  for (const [stage, file, ok] of stages) {
    const old = await prisma.specStage.findUnique({ where: { specId_stage: { specId, stage } } })
    // An approval given since this sync began may be bound to newer blobs than the listing; the next sync judges it.
    if (!sent && old?.state === 'approved' && !(old.approvedAt && old.approvedAt >= listedAt) && isStale(old.approvedShas, boundShas(files, dir, stage))) {
      // Conditional on the approval just read, so one given meanwhile survives.
      await prisma.specStage.updateMany({ where: { id: old.id, state: 'approved', approvedAt: old.approvedAt }, data: { state: 'stale', ...(stage === 'spec' && { uiApprovedByUserId: null, uiApprovedAt: null }) } })
      continue
    }
    // Otherwise only sync's own two states are rewritten or deleted: requests and approvals belong to others.
    // The exception: a requested or running stage whose request merged takes the state of its file.
    // Whoever sends a stage again must clear gateState (§3.1).
    if (!file) {
      if (old) await prisma.specStage.deleteMany({ where: { specId, stage, ...SYNCED } })
      continue
    }
    const state = ok ? 'ready' : 'invalid'
    if (!old) await prisma.specStage.createMany({ data: [{ specId, stage, state }], skipDuplicates: true })
    else if (old.state !== state) {
      const landed = (old.state === 'requested' || old.state === 'running') && old.gateState === 'merged' && old.pendingAction === 'none'
      // Conditional on the state just read, so a request or approval made meanwhile survives.
      if (landed || old.state === 'ready' || old.state === 'invalid') await prisma.specStage.updateMany({ where: { id: old.id, state: old.state, ...(landed && { pendingAction: 'none' }) }, data: { state, ...(landed && stage === 'spec' && { uiApprovedByUserId: null, uiApprovedAt: null }) } })
    }
  }

  if (!tasks) await prisma.specSlice.deleteMany({ where: { specId, ...UNSTARTED } })
  if (parsed?.ok) {
    for (const { key, files, generated, ...s } of parsed.slices) {
      const data = { ...s, paths: [...new Set([...files, ...generated])] }
      const old = await prisma.specSlice.findUnique({ where: { specId_key: { specId, key } } })
      if (!old) await prisma.specSlice.createMany({ data: [{ specId, key, ...data }], skipDuplicates: true })
      else if (changed(old, data)) await prisma.specSlice.update({ where: { id: old.id }, data })
    }
    // A slice that left tasks.md goes, unless work on it has started.
    await prisma.specSlice.deleteMany({ where: { specId, key: { notIn: parsed.slices.map(s => s.key) }, ...UNSTARTED } })
  }
  return { clarifications, title, onMain: !!(spec && plan && tasks), specSha: spec?.sha ?? null, lastSyncedSha }
}

type StatusRow = { status: string; stages: { stage: string; state: string; gateState?: string | null; pendingAction?: string }[]; slices: { state: string }[] }

function statusOf(row: StatusRow, clarifications: SpecFacts['clarifications'], blocked: boolean, docsPrMerged: boolean) {
  // A stage request that ended without a result blocks the spec too (§3.1), until the owner acts on it.
  const stuck = row.stages.some(s => (s.state === 'requested' || s.state === 'running') && ENDED.includes(s.gateState ?? '') && (s.pendingAction ?? 'none') === 'none')
  return deriveSpecStatus({
    stages: row.stages as SpecFacts['stages'], slices: row.slices as SpecFacts['slices'], clarifications, blocked: blocked || stuck,
    docsPrMerged,
    // Spec.status itself stores these between syncs (no column, §3.1): whatever reopens, re-approves or
    // resumes a spec (SK-W7 and later) must reset Spec.status in the same transaction.
    abandoned: row.status === 'abandoned', superseded: row.status === 'superseded', paused: row.status === 'paused',
  })
}

/** Specs whose dir left main: deleted if nobody acted on them, otherwise blocked (same precedence as a duplicate). */
async function syncGone(repo: string, listed: string[]) {
  const rows = await prisma.spec.findMany({ where: { repo, featureDir: { not: null, notIn: listed } }, include: { stages: true, slices: true } })
  for (const row of rows) {
    // The conditions are in the delete itself, not checked on the row read above.
    const { count } = await prisma.spec.deleteMany({ where: {
      id: row.id, source: 'unknown', status: { notIn: ['paused', 'superseded', 'abandoned'] },
      stages: { every: SYNCED }, slices: { every: UNSTARTED },
    } })
    if (count) continue
    const status = statusOf(row, { ok: false, errors: [] }, true, false)
    // Conditional on the status just read, so a pause or abandon made meanwhile survives.
    if (status !== row.status) await prisma.spec.updateMany({ where: { id: row.id, status: row.status }, data: { status } })
  }
}

/** A spec with no feature dir yet (its docs PR has not landed) has only its rows to derive a status from. */
async function syncUnlanded() {
  const rows = await prisma.spec.findMany({ where: { featureDir: null }, include: { stages: true, slices: true } })
  for (const row of rows) {
    const status = statusOf(row, { ok: false, errors: [] }, false, false)
    // Conditional on the status just read, so a pause or abandon made meanwhile survives.
    if (status !== row.status) await prisma.spec.updateMany({ where: { id: row.id, status: row.status }, data: { status } })
  }
}

/** Returns how many feature dirs failed; a failure of the repo itself is thrown. */
async function syncRepo(reader: Reader, slug: string, now: Date, token: string, listedAt: Date): Promise<number> {
  await syncRepoRow(reader, slug, now)
  const dirs = new Map<string, number>()
  const files = await reader.listFiles('main', 'specs')
  for (const f of files) {
    const feature = parseFeatureDir(f.path)
    if (feature && f.path !== `specs/${feature.dir}`) dirs.set(feature.dir, feature.number) // not a plain file
  }
  const read = new Map<string, Awaited<ReturnType<typeof syncFeature>>>()
  for (const dir of [...dirs.keys()].sort()) {
    try { read.set(dir, await syncFeature(reader, slug, dir, files, listedAt)) } catch (e) { console.error(`[spec-sync] ${slug} specs/${dir}: ${describe(e, token)}`) }
  }

  const rows = await prisma.spec.findMany({
    where: { repo: slug, featureDir: { in: [...dirs.keys()] } }, include: { stages: true, slices: true },
    orderBy: [{ createdAt: 'asc' }, { featureDir: 'asc' }],
  })
  const taken = new Set<number>()
  for (const row of rows) {
    const number = dirs.get(row.featureDir!)!
    const blocked = taken.has(number)
    taken.add(number)
    const found = read.get(row.featureDir!)
    if (!found) continue
    const { clarifications, title, onMain, ...shas } = found
    // A requested spec keeps the title it was requested with.
    const data = { status: statusOf(row, clarifications, blocked, onMain), ...shas, ...(title && row.source === 'unknown' && { title }) }
    // Conditional on the status just read, so a pause or abandon made meanwhile survives.
    if (changed(row, data)) await prisma.spec.updateMany({ where: { id: row.id, status: row.status }, data })
  }
  await syncGone(slug, [...dirs.keys()])
  return dirs.size - read.size
}

/** lastSeenAt moves only when everything was read, so a lasting failure shows as stale, then down. */
async function reportHealth(ok: boolean, now: Date) {
  const staleAfterMs = 3 * await getSetting<number>('factory.sync.minutes') * 60_000 + GIT_LIMITS.fetchMs
  // A new row starts at now even after a failed run: a null lastSeenAt is "down" at once.
  await prisma.sourceHealth.upsert({
    where: { source: 'factory' },
    update: { staleAfterMs, ...(ok && { lastSeenAt: now }) },
    create: { source: 'factory', staleAfterMs, lastSeenAt: now },
  })
}

export async function runSpecSync(now = new Date(), open = openRepo): Promise<'off' | 'ok' | 'failed'> {
  const dispatcher = dispatcherConfig()
  let git
  try {
    git = dispatcher && await getGitProviderConfig()
  } catch {
    console.error('[spec-sync] git provider config could not be read (wrong encryption key?)')
    await reportHealth(false, now)
    return 'failed'
  }
  if (!dispatcher || !git) {
    await prisma.sourceHealth.deleteMany({ where: { source: 'factory' } }) // not configured
    return 'off'
  }
  const rows = await prisma.factoryRepo.findMany({ select: { slug: true } })
  // Before the repos are read, so each Spec.status below is derived from the copied states.
  let failed = 0
  try { await copyDispatcherState() } catch (e) {
    failed++
    console.error(`[spec-sync] dispatcher copy: ${describe(e, git.token)}`)
  }
  for (const slug of new Set([dispatcher.repo, ...rows.map(r => r.slug)])) {
    let name = 'configured repo or FactoryRepo row' // a bad value may be a URL with credentials
    try {
      assertSlug(slug)
      name = slug
      const listedAt = new Date() // before the fetch, and not `now`: approval times are real ones
      failed += await syncRepo(await open(slug), slug, now, git.token, listedAt)
    } catch (e) {
      failed++
      console.error(`[spec-sync] ${name}: ${describe(e, git.token)}`)
    }
  }
  await syncUnlanded()
  await reportHealth(!failed, now)
  return failed ? 'failed' : 'ok'
}

let lastRun = 0
let lastMinutes = 0
let running = false

/** Ticks every minute; runs every factory.sync.minutes, never two at once. */
export async function specSyncTick(now = Date.now(), run: () => Promise<unknown> = runSpecSync): Promise<void> {
  if (running) return
  running = true
  try {
    const minutes = await getSetting<number>('factory.sync.minutes')
    // Half a tick of slack: cron does not fire to the millisecond. A changed interval runs at once,
    // so the health threshold follows it.
    if (minutes === lastMinutes && now - lastRun < minutes * 60_000 - 30_000) return
    lastMinutes = minutes
    lastRun = now
    await run()
  } catch (e) {
    console.error(`[spec-sync] run failed: ${describe(e)}`)
  } finally {
    running = false
  }
}

export function ensureSpecSyncScheduled(): ScheduledTask {
  return cron.schedule('* * * * *', () => { void specSyncTick() })
}
