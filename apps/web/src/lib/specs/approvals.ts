// SK-W7: approve a spec stage (spec-driven-factory.md §3.4). Records only; SK-W8 dispatches.
// Runs in the web process with no new credential: the reader's deploy key is in the DB it already decrypts.
// Like the worker, it mints the key if none is stored and replaces one that is unusable or refused
// (org token, as the web process already does for environment credentials).
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { NextRequest, NextResponse } from 'next/server'
import type { Prisma } from '@prisma/client'
import { getClientIp, getUserAgent, writeAudit } from '@/lib/audit'
import { requireAdmin } from '@/lib/auth'
import { prisma } from '@/lib/db'
import { fetchSpecRepo, SpecKeyError } from './deploy-key'
import { assertSlug, GitReadError } from './git-reader'
import { parseClarifications, parseTasks } from './parse'
import { boundShas, isStale, planStage } from './planner'
import { deriveSpecStatus, type SpecFacts, type StageName } from './status'

const STAGES: readonly string[] = ['spec', 'plan', 'tasks']
const include = { stages: true, slices: true } as const
type Spec = Prisma.SpecGetPayload<{ include: typeof include }>
class Refused extends Error {
  constructor(message: string, readonly status = 409) { super(message) }
}
const json = (error: string, status: number) => NextResponse.json({ error }, { status })

export async function approveRoute(req: NextRequest, { params }: { params: Promise<{ id: string; stage: string }> }) {
  let userId: string
  try { userId = (await requireAdmin()).id } catch (e) { return json((e as Error).message, (e as Error).message.startsWith('MFA') ? 403 : 401) }
  // Approvals, the UI one above all, record who gave them.
  if (!userId) return json('A signed-in user is required', 403)
  const { id, stage } = await params
  const spec = STAGES.includes(stage) ? await prisma.spec.findUnique({ where: { id }, include }) : null
  if (!spec) return json('Unknown spec or stage', 404)
  const body = (await req.json().catch(() => null)) as { shas?: unknown; uiChange?: unknown } | null
  try {
    return NextResponse.json({ ok: true, status: await approve(req, userId, body ?? {}, spec, stage as StageName) })
  } catch (e) {
    if (e instanceof Refused) return json(e.message, e.status)
    throw e
  }
}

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
      if (file && !files.some(f => f.path === `specs/${dir}/${name}` && f.sha === file.sha)) throw new Refused('the files changed while being read; reload')
      return file?.content.toString()
    }
    const [spec, plan, tasks] = [await text('spec.md'), await text('plan.md'), await text('tasks.md')]
    const clarifications: SpecFacts['clarifications'] = spec === undefined ? { ok: false, errors: [] } : parseClarifications(spec)
    const filesOk = { spec: clarifications.ok, plan: plan !== undefined, tasks: tasks !== undefined && parseTasks(tasks).ok }
    const onMain = ref === 'main' && spec !== undefined && plan !== undefined && tasks !== undefined
    return { files, clarifications, filesOk, onMain }
  } catch (e) {
    if (!(e instanceof Error) || e instanceof Refused) throw e
    const code = e instanceof GitReadError ? e.code : undefined
    if (code === 'ref-not-found' || code === 'too-large' || code === 'invalid-input') throw new Refused('the files cannot be read from the repo')
    // Our own errors' messages are written to be acted on; any other's may quote a secret.
    const why = e instanceof SpecKeyError || e instanceof GitReadError ? e.message : `${e.name}${(e as { code?: string }).code ? ` ${(e as { code?: string }).code}` : ''}`
    console.warn(`[spec-approval] ${repo}: read failed (${why})`)
    throw new Refused('the repo could not be read', 503)
  }
}

async function approve(req: NextRequest, userId: string, { shas, uiChange }: { shas?: unknown; uiChange?: unknown }, spec: Spec, stage: StageName) {
  if (['paused', 'blocked', 'superseded', 'abandoned'].includes(spec.status)) throw new Refused(`the spec is ${spec.status}`)
  if (!shas || typeof shas !== 'object') throw new Refused('Expected shas: {path: blobSha}', 400)
  // Nothing parses whether a spec changes the UI, so the admin says; only true records a UI approval.
  if (stage === 'spec' && typeof uiChange !== 'boolean') throw new Refused('Expected uiChange: true or false', 400)
  const dir = spec.featureDir
  if (!dir) throw new Refused('no feature directory is recorded for this spec yet')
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
  const seen = (s: Spec) => [s.status, Object.fromEntries(s.stages.map(r => [r.stage, [r.state, r.updatedAt.getTime()]]))]
  // The stage, Spec.status and the audit entry are written together, and only if the spec is still as judged.
  return prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT 1 FROM "Spec" WHERE id = ${spec.id} FOR UPDATE` // one approval per spec at a time
    const now = await tx.spec.findUniqueOrThrow({ where: { id: spec.id }, include })
    // spec-sync takes no lock, hence the state in the where clause too.
    const written = isDeepStrictEqual(seen(now), seen(spec)) && await tx.specStage.updateMany({ where: { id: own!.id, state: own!.state }, data })
    if (!written || !written.count) throw new Refused('the spec changed meanwhile; reload')
    const status = deriveSpecStatus({
      stages: now.stages.map(s => (s.stage === stage ? { ...s, state: 'approved' } : s)) as SpecFacts['stages'],
      slices: now.slices as SpecFacts['slices'], clarifications, docsPrMerged: onMain,
      abandoned: false, superseded: false, paused: false, blocked: false, // refused above
    })
    await tx.spec.update({ where: { id: spec.id }, data: { status } })
    const detail = { ref: spec.ref, repo: spec.repo, stage, status, shas: current, ...(stage === 'spec' && { uiChange }) }
    const who = { userId, ipAddress: getClientIp(req), userAgent: getUserAgent(req.headers) }
    await writeAudit({ ...who, action: 'factory.stage.approve', target: `spec:${spec.id}`, detail }, tx)
    return status
  })
}
