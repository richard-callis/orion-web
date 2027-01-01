// SK-W7: approve a spec stage or request changes to it (spec-driven-factory.md §3.4). Records only; SK-W8 dispatches.
// Runs in the web process with no new credential: the reader's deploy key is in the DB it already decrypts.
// Like the worker, it mints the key if none is stored and replaces one that is unusable or refused
// (org token, as the web process already does for environment credentials).
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { NextRequest, NextResponse } from 'next/server'
import { Prisma } from '@prisma/client'
import { getClientIp, getUserAgent, writeAudit } from '@/lib/audit'
import { requireAdmin } from '@/lib/auth'
import { prisma } from '@/lib/db'
import { fetchSpecRepo, SpecKeyError } from './deploy-key'
import { assertSlug, GitReadError } from './git-reader'
import { parseClarifications, parseTasks } from './parse'
import { boundShas, isStale, planStage } from './planner'
import { deriveSpecStatus, type SpecFacts, type StageName, type StageState } from './status'

const STAGES: readonly string[] = ['spec', 'plan', 'tasks']
const include = { stages: true, slices: true } as const
type Spec = Prisma.SpecGetPayload<{ include: typeof include }>
class Refused extends Error {
  constructor(message: string, readonly status = 409) { super(message) }
}
/** The one refusal of a read whose message the pages may show as it is. */
class FilesChanged extends Refused {}
const json = (error: string, status: number) => NextResponse.json({ error }, { status })

type Act = (req: NextRequest, userId: string, body: Record<string, unknown>, spec: Spec, stage: StageName) => Promise<string>
const stageRoute = (act: Act) => async (req: NextRequest, { params }: { params: Promise<{ id: string; stage: string }> }) => {
  let userId: string
  try { userId = (await requireAdmin()).id } catch (e) { return json((e as Error).message, (e as Error).message.startsWith('MFA') ? 403 : 401) }
  // Approvals, the UI one above all, record who gave them.
  if (!userId) return json('A signed-in user is required', 403)
  const { id, stage } = await params
  const spec = STAGES.includes(stage) ? await prisma.spec.findUnique({ where: { id }, include }) : null
  if (!spec) return json('Unknown spec or stage', 404)
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null
  try {
    return NextResponse.json({ ok: true, status: await act(req, userId, body ?? {}, spec, stage as StageName) })
  } catch (e) {
    if (e instanceof Refused) return json(e.message, e.status)
    throw e
  }
}
export const approveRoute = stageRoute(approve)
export const requestChangesRoute = stageRoute(requestChanges)

/** The feature's files on main, or on the docs branch while main has none of them (docs PR not merged). */
// Nothing sets docsBranch yet; SK-W8 does, and must first stop spec-sync blocking specs that are not on main.
async function readFeature(repo: string, docsBranch: string | null, dir: string) {
  try {
    assertSlug(repo)
    // Not the worker's cache dir: with an embedded worker both processes share /tmp.
    const reader = await fetchSpecRepo(join(tmpdir(), 'orion-spec-repos-web', repo.replace('/', '+')), repo)
    let ref = 'main'
    let files = await reader.listFiles(ref, `specs/${dir}`)
    if (!files.length && docsBranch) files = await reader.listFiles(ref = docsBranch, `specs/${dir}`)
    const text = async (name: string) => {
      const file = await reader.readFile(ref, `specs/${dir}/${name}`)
      // Another request's fetch may have moved the ref since the listing.
      if (file && !files.some(f => f.path === `specs/${dir}/${name}` && f.sha === file.sha)) throw new FilesChanged('the files changed while being read; reload')
      return file?.content.toString()
    }
    // An unreadable file counts as missing: the others are still read, and the planner refuses what needs it.
    const main = (name: string) => text(name).catch((e: unknown) => {
      if (e instanceof GitReadError && (e.code === 'too-large' || e.code === 'invalid-input')) return undefined
      throw e
    })
    const [spec, plan, tasks] = [await main('spec.md'), await main('plan.md'), await main('tasks.md')]
    const clarifications = spec === undefined ? { ok: false as const, errors: [] } : parseClarifications(spec)
    const parsed = tasks === undefined ? undefined : parseTasks(tasks)
    const filesOk = { spec: clarifications.ok, plan: plan !== undefined, tasks: !!parsed?.ok }
    // The parsers' messages hold line numbers and validated ids, never file text.
    const errors = { spec: clarifications.ok ? [] : clarifications.errors, plan: [], tasks: parsed && !parsed.ok ? parsed.errors : [] }
    const onMain = ref === 'main' && spec !== undefined && plan !== undefined && tasks !== undefined
    const mainHas = async (other: string) => (await reader.listFiles('main', `specs/${other}`)).length > 0
    return { files, clarifications, filesOk, errors, onMain, text, mainHas }
  } catch (e) {
    if (!(e instanceof Error) || e instanceof Refused) throw e
    // Our own errors' messages are written to be acted on; any other's may quote a secret.
    const why = e instanceof SpecKeyError || e instanceof GitReadError ? e.message : `${e.name}${(e as { code?: string }).code ? ` ${(e as { code?: string }).code}` : ''}`
    console.warn(`[spec-read] ${repo}: read failed (${why})`)
    const code = e instanceof GitReadError ? e.code : undefined
    if (code === 'ref-not-found' || code === 'too-large' || code === 'invalid-input') throw new Refused('the files cannot be read from the repo')
    throw new Refused('the repo could not be read', 503)
  }
}

function assertOpen({ status }: Spec) {
  if (['paused', 'blocked', 'superseded', 'abandoned'].includes(status)) throw new Refused(`the spec is ${status}`)
}
function featureDirOf({ featureDir }: Spec) {
  if (!featureDir) throw new Refused('no feature directory is recorded for this spec yet')
  return featureDir
}
const movedOn = () => new Refused('the spec changed meanwhile; reload')

/** Runs `write` with the spec row locked, and only if the spec and its stages are still as judged. */
function underLock<T>(spec: Spec, write: (tx: Prisma.TransactionClient, now: Spec) => Promise<T>) {
  const seen = (s: Spec) => [s.status, Object.fromEntries(s.stages.map(r => [r.stage, [r.state, r.updatedAt.getTime()]]))]
  return prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT 1 FROM "Spec" WHERE id = ${spec.id} FOR UPDATE` // one change per spec at a time
    const now = await tx.spec.findUniqueOrThrow({ where: { id: spec.id }, include })
    if (!isDeepStrictEqual(seen(now), seen(spec))) throw movedOn()
    return write(tx, now)
  })
}

/** Stores the status that follows from `stage` now being `state`, and audits it, in the same transaction. */
async function settle(
  tx: Prisma.TransactionClient, req: NextRequest, userId: string, now: Spec, stage: StageName, state: StageState,
  facts: Pick<SpecFacts, 'clarifications' | 'docsPrMerged'>, action: 'factory.stage.approve' | 'factory.stage.request_changes', detail: (status: string) => Record<string, unknown>,
) {
  const status = deriveSpecStatus({
    ...facts, stages: now.stages.map(s => (s.stage === stage ? { ...s, state } : s)) as SpecFacts['stages'],
    slices: now.slices as SpecFacts['slices'],
    abandoned: false, superseded: false, paused: false, blocked: false, // refused by assertOpen
  })
  await tx.spec.update({ where: { id: now.id }, data: { status } })
  const who = { userId, ipAddress: getClientIp(req), userAgent: getUserAgent(req.headers) }
  await writeAudit({ ...who, action, target: `spec:${now.id}`, detail: detail(status) }, tx)
  return status
}

async function approve(req: NextRequest, userId: string, { shas, uiChange }: { shas?: unknown; uiChange?: unknown }, spec: Spec, stage: StageName) {
  assertOpen(spec)
  if (!shas || typeof shas !== 'object') throw new Refused('Expected shas: {path: blobSha}', 400)
  // Nothing parses whether a spec changes the UI, so the admin says; only true records a UI approval.
  if (stage === 'spec' && typeof uiChange !== 'boolean') throw new Refused('Expected uiChange: true or false', 400)
  const dir = featureDirOf(spec)
  const { files, clarifications, filesOk, onMain } = await readFeature(spec.repo, spec.docsBranch, dir)
  const current = boundShas(files, dir, stage)
  if (!Object.keys(current).length) throw new Refused(`the ${stage} files are not in the repo`)
  if (!isDeepStrictEqual(shas, current)) {
    const shown = shas as Record<string, unknown>
    const differ = Object.keys({ ...current, ...shown }).filter(p => shown[p] !== current[p]).slice(0, 10)
    throw new Refused(`the files differ from the ones shown: ${differ.join(', ')}; reload`)
  }

  // Sync marks stale from main only, so a change on the docs branch shows up here.
  const changed = (s: Spec['stages'][number]) => isStale(s.approvedShas, boundShas(files, dir, s.stage as StageName))
  const own = spec.stages.find(s => s.stage === stage)
  // An approved stage is open again if it was skipped (no person) or its files changed.
  const open = own?.state === 'ready' || own?.state === 'stale' || (own?.state === 'approved' && (!own.approvedByUserId || changed(own)))
  if (!open) throw new Refused(`the ${stage} stage is ${own?.state ?? 'missing'}`)
  const earlier = spec.stages.find(s => STAGES.indexOf(s.stage) < STAGES.indexOf(stage) && s.state === 'approved' && changed(s))
  if (earlier) throw new Refused(`files changed since the ${earlier.stage} stage was approved`)

  const first = spec.stages.find(s => s.stage === 'spec')
  // Later stages take the answer given at the spec approval; a skipped spec stage has none.
  const ui = stage === 'spec' ? uiChange as boolean : first?.uiApprovedByUserId ? true : first?.approvedByUserId ? false : null
  if (ui === null && first?.state === 'approved') throw new Refused('the spec stage was skipped: approve it first, with uiChange')
  // A person is approving, so only "wait" refuses; approvalOn, addsResource and paths just decide skipping.
  const facts = { source: spec.source, approvalOn: true, stages: spec.stages as SpecFacts['stages'], clarifications, filesOk }
  const decision = planStage(stage, { ...facts, uiChange: ui, addsResource: null, paths: null })
  if (decision.action === 'wait') throw new Refused(decision.reason)

  const at = new Date()
  const uiApproval = stage === 'spec' && { uiApprovedByUserId: uiChange ? userId : null, uiApprovedAt: uiChange ? at : null }
  const data = { state: 'approved', approvedByUserId: userId, approvedAt: at, approvedShas: current, ...uiApproval }
  // The stage, Spec.status and the audit entry are written together, and only if the spec is still as judged.
  return underLock(spec, async (tx, now) => {
    // spec-sync takes no lock, hence the state in the where clause too.
    const { count } = await tx.specStage.updateMany({ where: { id: own!.id, state: own!.state }, data })
    if (!count) throw movedOn()
    const detail = (status: string) => ({ ref: spec.ref, repo: spec.repo, stage, status, shas: current, ...(stage === 'spec' && { uiChange }) })
    return settle(tx, req, userId, now, stage, 'approved', { clarifications, docsPrMerged: onMain }, 'factory.stage.approve', detail)
  })
}

// Validation ranges (constitution Article I), not settings.
const MAX = { comment: 4000, answers: 10, question: 500, answer: 1000 }
// Postgres text cannot hold NUL.
const isText = (v: unknown, max: number): v is string => typeof v === 'string' && !!v.trim() && v.length <= max && !v.includes('\0')

/** The stage to change. Refused while a request is out or queued for it, or once work on a slice has started. */
function changeable(spec: Spec, stage: StageName) {
  assertOpen(spec)
  if (spec.slices.some(s => !['waiting', 'ready'].includes(s.state) || s.dispatcherRef)) throw new Refused('work has started on a slice')
  const own = spec.stages.find(s => s.stage === stage)
  if (!own || own.state === 'requested' || own.state === 'running') throw new Refused(`the ${stage} stage is ${own?.state ?? 'missing'}`)
  if (own.pendingAction !== 'none') throw new Refused(`the ${stage} stage already has a pending action`)
  return own
}

/** What to record: the comment, or answers to questions that are open in spec.md now. */
async function pendingFrom({ comment, answers }: Record<string, unknown>, spec: Spec, stage: StageName) {
  if ((comment === undefined) === (answers === undefined)) throw new Refused('Expected either comment or answers', 400)
  if (answers === undefined) {
    if (!isText(comment, MAX.comment)) throw new Refused(`Expected comment: 1 to ${MAX.comment} characters`, 400)
    return { pendingAction: 'request_changes', pendingComment: comment, lengths: { commentLength: comment.length } }
  }
  if (stage !== 'spec') throw new Refused('answers are for the spec stage', 400)
  const valid = Array.isArray(answers) && answers.length > 0 && answers.length <= MAX.answers &&
    // A bare marker's question is '', and the parser caps by code points; only an open marker passes below.
    answers.every(a => typeof a?.question === 'string' && Array.from(a.question).length <= MAX.question && isText(a?.answer, MAX.answer))
  if (!valid) {
    throw new Refused(`Expected answers: 1 to ${MAX.answers} of {question, answer}, at most ${MAX.question} and ${MAX.answer} characters`, 400)
  }
  const list = answers as { question: string; answer: string }[]
  if (new Set(list.map(a => a.question)).size !== list.length) throw new Refused('each question may be answered once', 400)
  const { clarifications } = await readFeature(spec.repo, spec.docsBranch, featureDirOf(spec))
  if (!clarifications.ok) throw new Refused('spec.md is missing or cannot be read')
  const open = new Set(clarifications.markers.map(m => m.question))
  if (!list.every(a => open.has(a.question))) throw new Refused('a question is not open in spec.md; reload')
  return {
    pendingAction: 'answer', pendingComment: list.map(a => `Q: ${a.question || '(marker without a question)'}\nA: ${a.answer}`).join('\n\n'),
    lengths: { answerLengths: list.map(a => a.answer.length) },
  }
}

async function requestChanges(req: NextRequest, userId: string, body: Record<string, unknown>, spec: Spec, stage: StageName) {
  const own = changeable(spec, stage)
  const { lengths, ...pending } = await pendingFrom(body, spec, stage)
  return underLock(spec, async (tx, now) => {
    changeable(now, stage) // slices are not part of what underLock compares
    const uiApproval = stage === 'spec' && { uiApprovedByUserId: null, uiApprovedAt: null }
    const data = { ...pending, state: 'requested', approvedByUserId: null, approvedAt: null, approvedShas: Prisma.DbNull, ...uiApproval }
    const { count } = await tx.specStage.updateMany({ where: { id: own.id, state: own.state, pendingAction: 'none' }, data })
    if (!count) throw movedOn()
    const later = STAGES.slice(STAGES.indexOf(stage) + 1)
    await tx.specStage.updateMany({ where: { specId: spec.id, stage: { in: later }, state: 'approved' }, data: { state: 'stale' } })
    // An approved spec stage has no open question, and with this stage requested the status stops before the docs PR matters.
    const facts = { clarifications: { ok: true as const, markers: [] }, docsPrMerged: false }
    return settle(tx, req, userId, now, stage, 'requested', facts, 'factory.stage.request_changes', () => ({ stage, ...lengths }))
  })
}

// The detail API reads through these, so the shas it shows are the ones approve accepts.
export { FilesChanged, readFeature, Refused }
