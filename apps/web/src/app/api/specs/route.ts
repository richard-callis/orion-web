/**
 * The factory's list of open specs (SK-W11; docs/design/spec-driven-factory.md §3.2). Admin only.
 * Reads Orion's rows only: no git, no file contents, no pendingComment.
 */
import { NextResponse } from 'next/server'
import { requireAdmin } from '@/lib/auth'
import { prisma } from '@/lib/db'
import { waitingForOwner } from '@/lib/specs/waiting'

export const dynamic = 'force-dynamic'

/** The page size of the response (context/api-routes.md), not a behaviour to tune. */
const LIMIT = 100
const CLOSED = ['done', 'superseded', 'abandoned']

const object = (v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {})
/** Usage is stored as { [task_id]: { cost_usd, ... } }; anything else counts as nothing. */
const cost = (usage: unknown) => Object.values(object(usage)).reduce<number>((sum, u) => {
  const usd = object(u).cost_usd
  return typeof usd === 'number' && Number.isFinite(usd) && usd > 0 ? sum + usd : sum
}, 0)

export async function GET() {
  try { await requireAdmin() } catch (e) {
    const error = (e as Error).message
    return NextResponse.json({ error }, { status: error.startsWith('MFA') ? 403 : 401 })
  }
  // All open specs are read: activity is also in the stage and slice rows, which the database cannot order specs by here.
  const rows = await prisma.spec.findMany({
    where: { status: { notIn: CLOSED } },
    select: {
      id: true, ref: true, title: true, repo: true, status: true, source: true, docsPrUrl: true, updatedAt: true,
      stages: { select: { stage: true, state: true, gateState: true, prUrl: true, usage: true, approvedByUserId: true, uiApprovedByUserId: true, updatedAt: true } },
      slices: { select: { key: true, state: true, gateState: true, prUrl: true, usage: true, updatedAt: true } },
    },
  })
  const active = (row: (typeof rows)[number]) => Math.max(...[row, ...row.stages, ...row.slices].map(r => r.updatedAt.getTime()))
  const specs = rows.sort((a, b) => active(b) - active(a) || a.id.localeCompare(b.id)).slice(0, LIMIT).map(row => {
    const { id, ref, title, repo, status, source, stages } = row
    const slices = [...row.slices].sort((a, b) => a.key.localeCompare(b.key, 'en', { numeric: true }))
    const stageOf = (name: string) => stages.find(s => s.stage === name)
    const links = [
      { from: 'docs', url: row.docsPrUrl },
      ...['spec', 'plan', 'tasks'].map(name => ({ from: name, url: stageOf(name)?.prUrl })),
      ...slices.map(s => ({ from: s.key, url: s.prUrl })),
    ]
    return {
      id, ref, title, repo, status,
      stages: { spec: stageOf('spec')?.state ?? null, plan: stageOf('plan')?.state ?? null, tasks: stageOf('tasks')?.state ?? null },
      slices: { merged: slices.filter(s => s.state === 'merged').length, running: slices.filter(s => s.state === 'running').length, total: slices.length },
      spendUsd: [...stages, ...slices].reduce((sum, r) => sum + cost(r.usage), 0),
      // The docs stages share one PR: each URL is listed once, under its first name.
      prLinks: links.filter((l, i) => l.url && links.findIndex(x => x.url === l.url) === i),
      // Whether spec.md has open questions is only in git, so it is passed as not known.
      waitingForOwner: waitingForOwner({ status, source, stages, slices, docsPrUrl: row.docsPrUrl ?? stageOf('tasks')?.prUrl ?? null, clarifications: null }),
    }
  })
  return NextResponse.json({ specs, total: rows.length })
}
