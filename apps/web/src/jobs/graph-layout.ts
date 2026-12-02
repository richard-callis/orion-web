/**
 * Notes graph layout job (worker only). Every 15 s it looks for a reason to recompute the saved layout: a request row set by
 * graph-data (stale layout, or "now" from an on-demand call) or, with notes.graph.savedLayout on, a change in the notes or semantic
 * edges (count + latest updatedAt: cheap, no hooks on the many note writers). It recomputes once nothing has changed for
 * notes.graph.layoutDebounceSeconds, so a burst of edits costs one layout. The layout is CPU work on the worker (about
 * 1 s per 100 ticks at 950 nodes in the benchmark) but yields to the event loop every 5 ticks.
 */
import cron from 'node-cron'
import type { ScheduledTask } from 'node-cron'
import { prisma } from '@/lib/db'
import { getSetting } from '@/lib/settings-registry'
import { periodKey, startJobOnce } from '@/lib/job-runner'
import { computeLayout, DEFAULT_SEMANTIC_THRESHOLD, graphHash, LAYOUT_REQUEST_KEY, loadGraph, saveLayout } from '@/lib/graph-layout'

/** A change keeps being pushed back by the debounce, so a layout is also forced once the first unprocessed change is this many debounces old. */
const MAX_WAIT_DEBOUNCES = 10

const state: { fingerprint: string | null; changedAt: number | null; firstChangeAt: number | null } = { fingerprint: null, changedAt: null, firstChangeAt: null }

async function fingerprint(): Promise<string> {
  const [n, s] = await Promise.all([
    prisma.note.aggregate({ _count: true, _max: { updatedAt: true } }),
    prisma.semanticConnection.aggregate({ _count: true, _max: { updatedAt: true } }),
  ])
  return [await getSetting<number>('notes.graph.layoutTicks'), await getSetting<number>('notes.graph.semanticTopK'), n._count, n._max.updatedAt?.getTime(), s._count, s._max.updatedAt?.getTime()].join('|')
}

/** Recompute now unless the stored layout already matches. Returns the job id, or null when nothing was queued. */
export async function runGraphLayout(): Promise<string | null> {
  const ticks = await getSetting<number>('notes.graph.layoutTicks')
  const topK = await getSetting<number>('notes.graph.semanticTopK')
  const { nodes, links } = await loadGraph({}, true, DEFAULT_SEMANTIC_THRESHOLD, topK)
  const hash = graphHash(ticks, nodes, links, topK)
  if ((await prisma.noteGraphLayout.findFirst({ select: { layoutHash: true } }))?.layoutHash === hash && (await prisma.noteGraphLayout.count()) === nodes.length) return null
  return startJobOnce('graph-layout', 'Notes graph layout', `graph-layout:${hash}:${periodKey(60_000)}`, {}, async log => {
    await saveLayout(await computeLayout(nodes, links, ticks), hash)
    await log(`Laid out ${nodes.length} nodes, ${links.length} links, ${ticks} ticks`)
  })
}

export async function graphLayoutTick(now = Date.now()): Promise<void> {
  const request = await prisma.systemSetting.findUnique({ where: { key: LAYOUT_REQUEST_KEY } })
  const enabled = await getSetting<boolean>('notes.graph.savedLayout')
  if (!request && !enabled) return
  if (enabled) {
    const fp = await fingerprint()
    if (fp !== state.fingerprint) { state.fingerprint = fp; state.changedAt = now; state.firstChangeAt ??= now } // first look after a restart counts as a change
  }
  if (request && state.changedAt === null) { state.changedAt = now; state.firstChangeAt ??= now }
  if (state.changedAt === null) return
  const debounceMs = (await getSetting<number>('notes.graph.layoutDebounceSeconds')) * 1000
  if (request?.value !== 'now' && now - state.changedAt < debounceMs && now - (state.firstChangeAt ?? now) < MAX_WAIT_DEBOUNCES * debounceMs) return
  // Clear the request only once the layout has been started, so a failure is retried on the next tick.
  await runGraphLayout()
  state.changedAt = null
  state.firstChangeAt = null
  await prisma.systemSetting.deleteMany({ where: { key: LAYOUT_REQUEST_KEY } })
}

export function ensureGraphLayoutScheduled(): ScheduledTask {
  return cron.schedule('*/15 * * * * *', () => { graphLayoutTick().catch(e => console.error('[graph-layout] tick failed:', e)) })
}

/** Test hook. */
export const resetGraphLayoutState = () => { state.fingerprint = null; state.changedAt = null; state.firstChangeAt = null }
