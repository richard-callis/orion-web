/**
 * One feature, for the Feature page (SK-W11; docs/design/factory-products.md §10). Admin only, read-only.
 * Never selects or returns pendingComment. File text is untrusted agent output: passed on as JSON strings.
 */
import { NextRequest, NextResponse } from 'next/server'
import { requireAdmin } from '@/lib/auth'
import { prisma } from '@/lib/db'
import { ENDED } from '@/lib/dispatcher-usage'
import { getSetting } from '@/lib/settings-registry'
import { readFeature, Refused } from '@/lib/specs/approvals'
import { GitReadError, LIMITS as GIT_LIMITS } from '@/lib/specs/git-reader'
import { LIMITS as PARSE_LIMITS } from '@/lib/specs/parse'
import { boundShas, isStale } from '@/lib/specs/planner'
import { spendUsd } from '@/lib/specs/spend'
import type { StageName } from '@/lib/specs/status'
import { waitingForOwner } from '@/lib/specs/waiting'

export const dynamic = 'force-dynamic'

const STAGES: readonly StageName[] = ['spec', 'plan', 'tasks']
/** The words the pages use (factory-products.md §10, rule 1). */
const WORDS: Record<string, string> = { spec: 'description', plan: 'plan', tasks: 'task list' }

const select = {
  id: true, ref: true, title: true, repo: true, status: true, source: true, featureDir: true, docsBranch: true, docsPrUrl: true, createdAt: true,
  stages: { select: { stage: true, state: true, gateState: true, prUrl: true, usage: true, approvedAt: true, approvedShas: true, approvedByUserId: true, uiApprovedByUserId: true, pendingAction: true } },
  slices: { select: { key: true, title: true, state: true, gateState: true, dependsOn: true, prUrl: true, usage: true } },
} as const
const find = (id: string) => prisma.spec.findUnique({ where: { id }, select })
type Row = NonNullable<Awaited<ReturnType<typeof find>>>

/** No column stores why a spec is blocked: this says what the rows still show (spec-driven-factory.md §3.1), else null. */
async function blockedReason({ id, repo, featureDir, createdAt, status, stages, slices }: Row) {
  if (status !== 'blocked') return null
  const slice = slices.find(s => s.state === 'blocked')
  if (slice) return `step ${slice.key} is blocked`
  const stuck = stages.find(s => ['requested', 'running'].includes(s.state) && ENDED.includes(s.gateState ?? '') && s.pendingAction === 'none')
  if (stuck) return `the ${WORDS[stuck.stage]} request ended without a result (${stuck.gateState})`
  const number = /^\d+-/.exec(featureDir ?? '')?.[0]
  const first = number && await prisma.spec.count({ where: { repo, id: { not: id }, featureDir: { startsWith: number }, createdAt: { lt: createdAt } } })
  return first ? 'an earlier feature has the same number' : null
}

/** The current docs stage's text and shas, and spec.md's open questions, read as the approve route reads them. */
async function documents({ repo, docsBranch, featureDir, stages }: Row, asked: string | undefined) {
  try {
    if (!featureDir) throw new Refused('no feature directory is recorded for this spec yet')
    const { files, clarifications, text } = await readFeature(repo, docsBranch, featureDir)
    // The first stage still to be approved, or changed since its approval; the last one when there is none.
    const stage = STAGES.find(name => {
      const own = stages.find(s => s.stage === name)
      return own?.state !== 'approved' || name === asked || isStale(own.approvedShas, boundShas(files, featureDir, name))
    }) ?? 'tasks'
    const shas = boundShas(files, featureDir, stage)
    const main = `specs/${featureDir}/${stage}.md`
    // The stage's own file first, so it is the last to be cut.
    const paths = [main, ...Object.keys(shas).filter(path => path !== main)]
    const found: { path: string; sha: string | null; content: string | null; problem: 'missing' | 'cut' | null }[] = []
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
      found.push({ path, sha, content, problem: !sha ? 'missing' : content === null ? 'cut' : null })
    }
    return { documents: { stage, files: found, questions: clarifications.ok ? clarifications.markers : null }, documentsError: null }
  } catch (e) {
    // Only our own errors' messages: another's may quote a secret.
    const ours = e instanceof Refused || e instanceof GitReadError
    console.warn(`[spec-detail] ${repo}: documents not read (${ours ? e.message : (e as Error).name})`)
    return { documents: null, documentsError: e instanceof Refused ? e.message : 'the repo could not be read' }
  }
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
  return NextResponse.json({
    id, ref, title, repo, status, source,
    blockedReason: await blockedReason(row),
    waitingForOwner: waiting,
    stages: Object.fromEntries(STAGES.map(name => {
      const s = stageOf(name)
      return [name, s ? { state: s.state, approvedAt: s.approvedAt, pending: s.pendingAction !== 'none', prUrl: s.prUrl, spendUsd: spendUsd([s]) } : null]
    })),
    slices: slices.map(s => ({ key: s.key, title: s.title, state: s.state, dependsOn: s.dependsOn, prUrl: s.prUrl, spendUsd: spendUsd([s]) })),
    spendUsd: spendUsd([...stages, ...slices]),
    capUsd: await getSetting<number>('factory.usage.perSpecUsd', { cached: false }),
    ...await documents(row, waiting?.kind === 'approve' ? waiting.stage : undefined),
  })
}
