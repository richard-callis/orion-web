/** Client side of the saved graph layout: turns graph-data (nodes with stored x,y) into what force-graph starts from. */

interface PositionedNode { id: string; x?: number; y?: number; fx?: number; fy?: number }
// force-graph replaces link endpoints with node objects once it has run, so an endpoint is an id or a node.
interface Edge { source: string | { id: string }; target: string | { id: string } }
const endId = (e: Edge['source']) => (typeof e === 'string' ? e : e.id)

/** More than this fraction of nodes without a stored position: the layout is too old to trust, so use the live simulation. */
export const MAX_MISSING_FRACTION = 0.2
/** Ticks the simulation runs when only a few nodes are new (the stored ones are pinned meanwhile). */
export const PARTIAL_TICKS = 30

const hasPos = (n: PositionedNode) => Number.isFinite(n.x) && Number.isFinite(n.y)

export type SavedLayoutPlan =
  | { mode: 'live' }                              // today's behaviour: simulate 100 ticks on load
  | { mode: 'settled' }                           // every node has a position: draw it, no simulation
  | { mode: 'partial'; pinned: PositionedNode[] } // a few nodes are new: placed beside a neighbour, short simulation for them only

/**
 * Mutates `nodes`: nodes without a position get one beside a positioned neighbour (or the origin), offset deterministically so
 * they do not stack. Returns what to do about the simulation. `enabled` is the API's `savedLayout` answer.
 */
export function planSavedLayout(nodes: PositionedNode[], links: Edge[], enabled: boolean): SavedLayoutPlan {
  if (!enabled || nodes.length === 0) return { mode: 'live' }
  const missing = nodes.filter(n => !hasPos(n))
  if (missing.length === nodes.length || missing.length / nodes.length > MAX_MISSING_FRACTION) {
    for (const n of nodes) { delete n.x; delete n.y } // exactly today's start: no positions, the engine places them
    return { mode: 'live' }
  }
  if (missing.length === 0) return { mode: 'settled' }
  const byId = new Map(nodes.map(n => [n.id, n]))
  const neighbour = (id: string) => {
    for (const l of links) {
      const a = endId(l.source), b = endId(l.target)
      const other = a === id ? byId.get(b) : b === id ? byId.get(a) : undefined
      if (other && hasPos(other)) return other
    }
  }
  missing.forEach((n, i) => {
    const near = neighbour(n.id)
    const angle = i * 2.399963 // golden angle
    n.x = (near?.x ?? 0) + 12 * Math.cos(angle)
    n.y = (near?.y ?? 0) + 12 * Math.sin(angle)
  })
  const placed = new Set(missing)
  const pinned = nodes.filter(n => !placed.has(n))
  for (const n of pinned) { n.fx = n.x; n.fy = n.y }
  return { mode: 'partial', pinned }
}

/** Releases the pins once the short simulation has finished, so dragging works as before. */
export function unpin(pinned: PositionedNode[]): void {
  for (const n of pinned) { delete n.fx; delete n.fy }
}
