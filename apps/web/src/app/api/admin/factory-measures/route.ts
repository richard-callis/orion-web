/**
 * The measures of coding work (docs/design/factory-logging.md §13, M3). Admin only, audited.
 * Figures and counts only: no brief, output, finding or error text is read.
 */
import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { requireAdmin } from '@/lib/auth'
import { getClientIp, getUserAgent, logAudit } from '@/lib/audit'
import { prisma } from '@/lib/db'
import { readFactoryMeasures } from '@/lib/factory-measures-read'
import { getSetting } from '@/lib/settings-registry'

export const dynamic = 'force-dynamic'

/** Validation ranges, not behaviour to tune. 365 is also the most factory.learning.compareDays can be. */
const QUERY = z.strictObject({
  days: z.string().regex(/^[1-9]\d{0,2}$/).transform(Number).pipe(z.number().max(365)).optional(),
  repo: z.string().min(1).max(200).optional(),
  kind: z.enum(['spec', 'plan', 'tasks', 'slice', 'bug fix', 'other']).optional(),
  profile: z.string().min(1).max(200).optional(),
})

/** One result per figure, and the number only with 'ok', so a screen has nothing to show in its place. */
const result = (key: 'percent' | 'median' | 'usd', value: number | null, of: number, unknown = 0) =>
  value !== null ? { result: 'ok', [key]: value } : { result: of ? 'too few' : unknown ? 'unknown' : 'no data' }

/** Whether the dispatcher is connected comes from the worker's task sync: only the worker has the variables. */
async function records() {
  const [on, link, sync, oldest, notFullyRecorded] = await Promise.all([
    getSetting<boolean>('factory.logs.enabled', { cached: false }),
    prisma.dispatcherCursor.findUnique({ where: { id: 'tasks-connection' } }),
    prisma.dispatcherCursor.findUnique({ where: { id: 'tasks' } }),
    prisma.factoryTask.aggregate({ _min: { createdAt: true, firstSeenAt: true } }),
    // Still to be read: a task without any status yet, one marked to be read again, or a gate not read.
    prisma.factoryTask.count({ where: { purgedAt: null, OR: [
      { completeness: { equals: {} } },
      ...['reread', 'gate'].flatMap(item => ['pending', 'not available'].map(equals => ({ completeness: { path: [item], equals } }))),
    ] } }),
  ])
  // No row yet (the worker has not run since an upgrade): a stored place in the task list shows a connection.
  const connected = link ? link.cursor === 'set' : !!sync
  const offBecause = !connected ? 'no dispatcher connection' : !on ? 'setting off' : null
  return {
    recording: { on: !offBecause, offBecause },
    records: { since: oldest._min.createdAt ?? oldest._min.firstSeenAt, lastSyncAt: sync?.updatedAt ?? null, notFullyRecorded },
  }
}

export async function GET(req: NextRequest) {
  let admin
  try { admin = await requireAdmin() } catch (e) {
    const error = (e as Error).message
    return NextResponse.json({ error }, { status: error.startsWith('MFA') ? 403 : 401 })
  }
  const params = req.nextUrl.searchParams
  const query = QUERY.safeParse(Object.fromEntries(params))
  if (!query.success || new Set(params.keys()).size !== params.size) {
    return NextResponse.json({ error: 'Invalid query: days (1-365), repo, kind, profile, each at most once' }, { status: 400 })
  }
  const { days, repo, kind, profile } = query.data
  const [found, state] = await Promise.all([readFactoryMeasures(new Date(), days), records()])
  await logAudit({
    userId: admin.id, action: 'factory.logs.measures.read', target: 'factory-measures',
    detail: { days: found.days, repo, kind, profile }, ipAddress: getClientIp(req), userAgent: getUserAgent(req.headers),
  })
  const measures = found.measures
    .filter(m => (!repo || m.repo === repo) && (!kind || m.kind === kind) && (!profile || m.profile === profile))
    .map(({ firstPass: { percent, ...first }, rounds, costPerMergedPr: cost, hoursPerMergedPr: hours, neverMerged, ...cell }) => ({
      ...cell,
      firstPass: { ...first, ...result('percent', percent, first.of, first.unknown) },
      rounds: { of: rounds.of, noData: rounds.noData, ...result('median', rounds.median, rounds.of) },
      costPerMergedPr: { of: cost.of, noData: cost.noData, ...result('median', cost.median, cost.of) },
      hoursPerMergedPr: { of: hours.of, noData: hours.noData, ...result('median', hours.median, hours.of) },
      neverMerged: { of: neverMerged.of, noData: neverMerged.noData, ...result('usd', neverMerged.usd, neverMerged.of) },
    }))
  return NextResponse.json({ ...state, period: { days: found.days, from: found.from, to: found.to }, minTasks: found.minTasks, measures })
}
