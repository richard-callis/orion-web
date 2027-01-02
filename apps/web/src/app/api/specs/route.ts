/**
 * The factory's list of open specs (SK-W11; docs/design/spec-driven-factory.md §3.2). Admin only.
 * Reads Orion's rows only: no git, no file contents, no pendingComment.
 */
import { NextResponse } from 'next/server'
import { requireAdmin } from '@/lib/auth'
import { lastChange, openSpecs, specWaiting } from '@/lib/needs-you/sources'
import { isRunning } from '@/lib/specs/running'
import { spendUsd } from '@/lib/specs/spend'

export const dynamic = 'force-dynamic'

/** The page size of the response (context/api-routes.md), not a behaviour to tune. */
const LIMIT = 100

export async function GET() {
  try { await requireAdmin() } catch (e) {
    const error = (e as Error).message
    return NextResponse.json({ error }, { status: error.startsWith('MFA') ? 403 : 401 })
  }
  // All open specs are read: activity is also in the stage and slice rows, which the database cannot order specs by here.
  const rows = await openSpecs()
  // Waiting rows are the idle ones, so they sort first: the limit must not drop what the owner is counted on to do.
  const specs = rows.map(row => {
    const { id, ref, title, repo, status, stages } = row
    const slices = [...row.slices].sort((a, b) => a.key.localeCompare(b.key, 'en', { numeric: true }))
    const stageOf = (name: string) => stages.find(s => s.stage === name)
    const links = [
      { from: 'docs', url: row.docsPrUrl },
      ...['spec', 'plan', 'tasks'].map(name => ({ from: name, url: stageOf(name)?.prUrl })),
      ...slices.map(s => ({ from: s.key, url: s.prUrl })),
    ]
    const found = {
      id, ref, title, repo, status,
      stages: { spec: stageOf('spec')?.state ?? null, plan: stageOf('plan')?.state ?? null, tasks: stageOf('tasks')?.state ?? null },
      runningStage: ['spec', 'plan', 'tasks'].find(name => { const s = stageOf(name); return s && isRunning(s) }) ?? null,
      slices: { merged: slices.filter(s => s.state === 'merged').length, running: slices.filter(isRunning).length, total: slices.filter(s => s.state !== 'skipped').length },
      spendUsd: spendUsd([...stages, ...slices]),
      // The docs stages share one PR: each URL is listed once, under its first name.
      prLinks: links.filter((l, i) => l.url && links.findIndex(x => x.url === l.url) === i),
      waitingForOwner: specWaiting({ ...row, slices }),
    }
    return { found, at: lastChange(row) }
  }).sort((a, b) => Number(!!b.found.waitingForOwner) - Number(!!a.found.waitingForOwner) || b.at - a.at || a.found.id.localeCompare(b.found.id))
    .slice(0, LIMIT).map(s => s.found)
  return NextResponse.json({ specs, total: rows.length })
}
