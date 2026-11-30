// Standalone harness page (bundled by run.mjs). ?renderer=current|quick|warm|quickwarm|nopick|batch
// "batch" = current but links drawn as two batched canvas paths (one stroke per edge type) instead of one stroke per link.
// "nopick" = current with pointer hit-testing off (diagnostic only: shows what hover picking costs).
// "current" mirrors GraphView.tsx (same force-graph config + callbacks, minus React state). Others are the flagged variants.
import ForceGraph from 'force-graph'

const variant = new URLSearchParams(location.search).get('renderer') || 'current'
const quick = variant.startsWith('quick') // top-k semantic edges + label threshold + font cached per frame
const warm = variant.endsWith('warm') // precomputed layout, no client simulation
const K = 3
const COLORS = { wiki: '#60a5fa', runbook: '#f59e0b', 'llm-context': '#a78bfa', note: '#94a3b8' }
const m = (window.__m = { variant, frames: [], paint: [], settledAt: null, firstPaintAt: null })

const t0 = performance.now()
const raw = await (await fetch('/fixture.json')).json()
m.fetchMs = performance.now() - t0

let links = raw.links
if (quick) {
  const per = new Map()
  links = links.filter((l) => {
    if (l.type !== 'semantic') return true
    // links arrive sorted by score desc within type from the API; fixture is unsorted so sort once below
    return true
  })
  const sem = links.filter((l) => l.type === 'semantic').sort((a, b) => b.score - a.score)
  const keep = new Set()
  for (const l of sem) {
    const a = per.get(l.source) ?? 0, b = per.get(l.target) ?? 0
    if (a < K || b < K) { keep.add(l); per.set(l.source, a + 1); per.set(l.target, b + 1) }
  }
  links = links.filter((l) => l.type !== 'semantic' || keep.has(l))
}
const nodes = raw.nodes.map((n) => (warm ? { ...n, x: raw.layout[n.id][0], y: raw.layout[n.id][1] } : { ...n }))
m.linkCount = links.length

let lastFont = ''
const paintNode = (node, ctx, scale) => {
  ctx.beginPath()
  ctx.arc(node.x ?? 0, node.y ?? 0, 4, 0, 2 * Math.PI)
  ctx.fillStyle = COLORS[node.type] || COLORS.note
  ctx.fill()
  if (scale < (quick ? 1.5 : 0.6)) return
  const label = node.title.length > 28 ? node.title.slice(0, 26) + '…' : node.title
  const font = `${Math.max(10 / scale, 3)}px Inter, sans-serif`
  if (!quick || font !== lastFont) { ctx.font = font; lastFont = font }
  ctx.textAlign = 'left'
  ctx.textBaseline = 'middle'
  ctx.fillStyle = `rgba(226, 232, 240, ${Math.min(1, (scale - 0.6) / 0.4)})`
  ctx.fillText(label, (node.x ?? 0) + 6, node.y ?? 0)
}

const el = document.getElementById('g')
const g = new ForceGraph(el)
  .width(innerWidth).height(innerHeight)
  .backgroundColor('#0f172a')
  .nodeRelSize(4)
  .nodeLabel(() => '')
  .nodeCanvasObject(paintNode)
  .nodeCanvasObjectMode(() => 'replace')
  .linkColor((l) => (l.type === 'semantic' ? '#00A7E1' : '#475569'))
  .linkWidth((l) => (l.type === 'semantic' ? 1.2 : 1.5))
  .enablePointerInteraction(variant !== 'nopick')
  .cooldownTicks(warm ? 0 : 100)
  .linkVisibility(variant !== 'batch')
  .onRenderFramePre((ctx) => {
    m.preAt = performance.now()
    if (variant !== 'batch') return
    for (const [type, color, width] of [['wikilink', '#475569', 1.5], ['semantic', '#00A7E1', 1.2]]) {
      ctx.beginPath()
      for (const l of links) if (l.type === type && l.source.x !== undefined) { ctx.moveTo(l.source.x, l.source.y); ctx.lineTo(l.target.x, l.target.y) }
      ctx.strokeStyle = color
      ctx.lineWidth = width
      ctx.stroke()
    }
  })
  .onRenderFramePost(() => { const n = performance.now(); m.firstPaintAt ??= n; m.paint.push([m.preAt, n - m.preAt]) })
  .onEngineStop(() => { m.settledAt ??= performance.now() })
  .graphData({ nodes, links })
window.__g = g
const loop = (t) => { m.frames.push(t); requestAnimationFrame(loop) }
requestAnimationFrame(loop)
