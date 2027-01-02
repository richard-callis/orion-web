/**
 * One feature, for the Feature page (SK-W11; docs/design/factory-products.md §10). Admin only, changes no spec rows.
 * Never selects or returns pendingComment. File text is untrusted agent output: passed on as JSON strings.
 */
import { NextRequest, NextResponse } from 'next/server'
import { requireAdmin } from '@/lib/auth'
import { prisma } from '@/lib/db'
import { ENDED } from '@/lib/dispatcher-usage'
import { getSetting } from '@/lib/settings-registry'
import { FilesChanged, readFeature, Refused } from '@/lib/specs/approvals'
import { GitReadError, LIMITS as GIT_LIMITS } from '@/lib/specs/git-reader'
import { LIMITS as PARSE_LIMITS, parseFeatureDir } from '@/lib/specs/parse'
import { boundShas, isStale } from '@/lib/specs/planner'
import { isRunning } from '@/lib/specs/running'
import { spendUsd } from '@/lib/specs/spend'
import type { StageName } from '@/lib/specs/status'
import { waitingForOwner, type WaitingForOwner } from '@/lib/specs/waiting'

export const dynamic = 'force-dynamic'

const STAGES: readonly StageName[] = ['spec', 'plan', 'tasks']
/** The words the pages use (factory-products.md §10, rule 1). */
const WORDS: Record<string, string> = { spec: 'description', plan: 'plan', tasks: 'task list' }
const UNREADABLE = "the project's files could not be read; try again later"
/** How long the rows wait for git. A protocol limit (the request must be answered), not a setting. */
const GIT_DEADLINE_MS = 15_000

const select = {
  id: true, ref: true, title: true, repo: true, status: true, source: true, featureDir: true, docsBranch: true, docsPrUrl: true, createdAt: true,
  stages: { select: { stage: true, state: true, gateState: true, prUrl: true, usage: true, approvedAt: true, approvedShas: true, approvedByUserId: true, uiApprovedByUserId: true, pendingAction: true } },
  slices: { select: { key: true, title: true, state: true, gateState: true, dependsOn: true, prUrl: true, usage: true, dispatcherRef: true } },
} as const
const find = (id: string) => prisma.spec.findUnique({ where: { id }, select })
type Row = NonNullable<Awaited<ReturnType<typeof find>>>

const numberOf = (dir: string | null) => parseFeatureDir(`specs/${dir ?? ''}`)?.number
/** What git showed, when it was read: how many files the feature has, and whether main has another's directory. */
type Git = { files: number; mainHas: (dir: string) => Promise<boolean> }

/** No column stores why a spec is blocked: this says what the rows and git still show (spec-driven-factory.md §3.1), else null. */
async function blockedReason({ id, repo, featureDir, createdAt, stages, slices }: Row, waiting: WaitingForOwner, git?: Git) {
  if (waiting?.kind !== 'blocked') return null
  const slice = slices.find(s => s.state === 'blocked')
  if (slice) return `step ${slice.key} is blocked` + (ENDED.includes(slice.gateState ?? '') ? `: its request ended without a result (${slice.gateState})` : '')
  const stuck = stages.find(s => ['requested', 'running'].includes(s.state) && ENDED.includes(s.gateState ?? '') && s.pendingAction === 'none')
  if (stuck) return `the ${WORDS[stuck.stage]} request ended without a result (${stuck.gateState})`
  if (!git) return null
  if (!git.files) return 'its files are no longer in the project'
  const number = numberOf(featureDir)
  if (number === undefined) return null
  const earlier = await prisma.spec.findMany({ where: { repo, id: { not: id }, createdAt: { lt: createdAt } }, select: { featureDir: true } })
  for (const { featureDir: other } of earlier) {
    // spec-sync counts only directories still on main.
    if (other && numberOf(other) === number && await git.mainHas(other).catch(() => false)) return 'an earlier feature has the same number'
  }
  return null
}

/** The current docs stage's text and shas, and spec.md's open questions, read as the approve route reads them. */
async function documents({ repo, docsBranch, featureDir, stages, slices }: Row, asked: string | undefined) {
  // Nothing has been written yet: not a failure.
  if (!featureDir) return { documents: null, documentsError: null }
  try {
    const { files, clarifications, errors, text, mainHas } = await readFeature(repo, docsBranch, featureDir)
    // The first stage still to be approved, skipped but still waiting for a person, or changed since its approval;
    // the last one when there is none.
    const stage = STAGES.find(name => {
      const own = stages.find(s => s.stage === name)
      return own?.state !== 'approved' || name === asked || isStale(own.approvedShas, boundShas(files, featureDir, name))
    }) ?? 'tasks'
    const shas = boundShas(files, featureDir, stage)
    const own = stages.find(s => s.stage === stage)
    // Once a slice was sent its ticks change tasks.md, as spec-sync has it; an edit to the other files still needs approval.
    const changed = own?.state === 'approved' && isStale(own.approvedShas, shas) && !(stage === 'tasks' && slices.some(s => s.dispatcherRef))
    const main = `specs/${featureDir}/${stage}.md`
    // The stage's own file first, so it is the last to be cut.
    const paths = [main, ...Object.keys(shas).filter(path => path !== main)]
    const found: { path: string; sha: string | null; content: string | null; problem: 'missing' | 'not_shown' | null }[] = []
    let bytes = 0
    for (const [i, path] of paths.entries()) {
      const sha = shas[path] ?? null
      let content: string | null = null
      // Every sha is listed, as approve wants them all; text stops at the reader's output limit.
      if (sha && i < PARSE_LIMITS.files && bytes <= GIT_LIMITS.outputBytes) {
        try { content = await text(path.slice(`specs/${featureDir}/`.length)) ?? null } catch (e) {
          if (!(e instanceof GitReadError && (e.code === 'too-large' || e.code === 'invalid-input'))) throw e
        }
        bytes += Buffer.byteLength(content ?? '')
        if (bytes > GIT_LIMITS.outputBytes) content = null
      }
      found.push({ path, sha, content, problem: !sha ? 'missing' : content === null ? 'not_shown' : null })
    }
    const questions = clarifications.ok ? clarifications.markers : null
    return { documents: { stage, changed, files: found, questions, errors: errors[stage] }, documentsError: null, git: { files: files.length, mainHas } }
  } catch (e) {
    // readFeature has logged the cause of its own refusals. Of the rest, only our own errors' messages: another's may quote a secret.
    if (!(e instanceof Refused)) console.warn(`[spec-detail] ${repo}: documents not read (${e instanceof GitReadError ? e.message : (e as Error).name})`)
    return { documents: null, documentsError: e instanceof FilesChanged ? e.message : UNREADABLE }
  }
}

/** documents(), or its error once git has taken too long. The fetch goes on, and the next request shares it. */
async function documentsInTime(row: Row, asked: string | undefined) {
  let timer: NodeJS.Timeout | undefined
  const late = new Promise<Awaited<ReturnType<typeof documents>>>(done => {
    timer = setTimeout(() => {
      console.warn(`[spec-detail] ${row.repo}: documents not read (timed out)`)
      done({ documents: null, documentsError: UNREADABLE })
    }, GIT_DEADLINE_MS)
  })
  // race() also handles a rejection that comes after the deadline.
  try { return await Promise.race([documents(row, asked), late]) } finally { clearTimeout(timer) }
}

export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try { await requireAdmin() } catch (e) {
    const error = (e as Error).message
    return NextResponse.json({ error }, { status: error.startsWith('MFA') ? 403 : 401 })
  }
  const row = await find((await params).id)
  if (!row) return NextResponse.json({ error: 'Unknown spec' }, { status: 404 })
  const { id, ref, title, repo, status, source, stages } = row
  const slices = [...row.slices].sort((a, b) => a.key.localeCompare(b.key, 'en', { numeric: true }))
  const stageOf = (name: string) => stages.find(s => s.stage === name)
  // As the list decides it (../route.ts).
  const waiting = waitingForOwner({ status, source, stages, slices, docsPrUrl: row.docsPrUrl ?? stageOf('tasks')?.prUrl ?? null, clarifications: null })
  const { git, ...read } = await documentsInTime(row, waiting?.kind === 'approve' ? waiting.stage : undefined)
  return NextResponse.json({
    id, ref, title, repo, status, source,
    blockedReason: await blockedReason({ ...row, slices }, waiting, git),
    // A stage changed since its approval is the one to approve, whatever the rows still say.
    waitingForOwner: waiting?.kind === 'approve' && read.documents?.changed ? { kind: 'approve', stage: read.documents.stage } : waiting,
    stages: Object.fromEntries(STAGES.map(name => {
      const s = stageOf(name)
      const pending = ['request_changes', 'answer'].includes(s?.pendingAction ?? '')
      return [name, s ? { state: s.state, running: isRunning(s), approvedAt: s.approvedAt, pending, prUrl: s.prUrl, spendUsd: spendUsd([s]) } : null]
    })),
    slices: slices.map(s => ({ key: s.key, title: s.title, state: s.state, running: isRunning(s), dependsOn: s.dependsOn, prUrl: s.prUrl, spendUsd: spendUsd([s]) })),
    spendUsd: spendUsd([...stages, ...slices]),
    capUsd: await getSetting<number>('factory.usage.perSpecUsd', { cached: false }),
    ...read,
  })
}
