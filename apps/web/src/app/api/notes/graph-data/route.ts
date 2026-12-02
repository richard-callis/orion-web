/**
 * GET /api/notes/graph-data
 *
 * Returns nodes and links for the knowledge graph visualization.
 * Links include both [[wikilink]] edges and semantic (vector-similarity) edges.
 *
 * Query params:
 *   includeSemantic=true|false — include semantic edges (default: true)
 *   threshold=0.XX — minimum similarity score for semantic edges (default: 0.5)
 *   topK=N — keep each note's N strongest semantic edges; whole number 0..50, 0 = no limit; other values fall back to setting notes.graph.semanticTopK
 *   graph=saved|live — use / ignore the stored layout for this request (default: setting notes.graph.savedLayout)
 */
import { NextRequest, NextResponse } from 'next/server'
import { requireServiceAuth } from '@/lib/auth'
import { getSetting } from '@/lib/settings-registry'
import { attachSavedLayout, DEFAULT_SEMANTIC_THRESHOLD, graphHash, loadGraph, parseTopK, resolveGraphMode } from '@/lib/graph-layout'

export const dynamic = 'force-dynamic'

export async function GET(req: NextRequest) {
  const caller = await requireServiceAuth(req)
  const isService = caller === null
  const { searchParams } = new URL(req.url)
  const includeSemantic = searchParams.get('includeSemantic') !== 'false'
  const threshold = parseFloat(searchParams.get('threshold') ?? '0.5') || 0.5

  const settingTopK = await getSetting<number>('notes.graph.semanticTopK')
  const topK = parseTopK(searchParams.get('topK')) ?? (isService ? 0 : settingTopK)

  // SOC2: scope notes for non-admin session callers to "mine OR shared (null)".
  // Admin and service/gateway callers see all notes.
  const noteWhere = (!isService && caller && caller.role !== 'admin')
    ? { OR: [{ createdBy: caller.id }, { createdBy: null }] }
    : {}

  const { nodes, links, counts } = await loadGraph(noteWhere, includeSemantic, threshold, topK)

  // Saved layout (notes.graph.savedLayout, or ?graph=saved|live for one visit): add the stored x,y; the layout is computed by the worker.
  // Only a caller that sees the whole default graph gets it: the stored layout covers every note, so a scoped subset would sit off-centre,
  // and only the whole graph can tell whether the stored layout is stale. Service callers (the gateway tool) never use positions.
  const wholeGraph = !isService && Object.keys(noteWhere).length === 0 && includeSemantic && threshold === DEFAULT_SEMANTIC_THRESHOLD && topK === settingTopK
  let savedLayout = wholeGraph && resolveGraphMode(searchParams.get('graph'), await getSetting<boolean>('notes.graph.savedLayout').catch(() => false))
  if (savedLayout) {
    // A failure here (database blip, flag on before the migration ran) must not break the live graph.
    try {
      const ticks = await getSetting<number>('notes.graph.layoutTicks')
      await attachSavedLayout(nodes, graphHash(ticks, nodes, links, topK))
    } catch (e) {
      console.error('[graph-data] saved layout unavailable:', e)
      for (const n of nodes) { delete n.x; delete n.y }
      savedLayout = false
    }
  }

  return NextResponse.json({ nodes, links, counts, savedLayout })
}
