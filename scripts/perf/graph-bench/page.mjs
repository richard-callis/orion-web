// Standalone harness page (bundled by run.mjs). ?renderer=current|batch|labels|quick|warm|quickwarm|topk|topkwarm|nopick (sigma.mjs handles ?renderer=sigma)
// "current" mirrors GraphView.tsx's force-graph config and paint callbacks, minus React state and the hover/click/highlight path
//   (onNodeHover/onNodeClick, highlighted linkColor/linkWidth/paintNode); that cost is not measured. Node drag is off so panning never reheats the layout.
// "batch" = control: links hidden from force-graph and redrawn as two canvas paths at the same width.
// "labels" = current with labels only above zoom 1.5 (nothing else changed).
// "nopick" = current with pointer hit-testing off (diagnostic only).
import ForceGraph from 'force-graph'
import { limitSemantic } from './topk.mjs'

const variant = new URLSearchParams(location.search).get('renderer') || 'current'
const quick = variant.startsWith('quick') // top-k semantic edges + label threshold
const topk = variant.startsWith('topk') // the production limit (topk.mjs): top 5 semantic edges per note, union rule, no other change
const warm = variant.endsWith('warm') // precomputed layout, no client simulation
const labelMin = quick || variant === 'labels' ? 1.5 : 0.6
const K = 3
const COLORS = { wiki: '#60a5fa', runbook: '#f59e0b', 'llm-context': '#a78bfa', note: '#94a3b8' }
const m = (window.__m = { variant, frames: [], paint: [], ticks: [], settledAt: null, firstPaintAt: null })

const t0 = performance.now()
const raw = await (await fetch('/fixture.json')).json()
m.fetchMs = performance.now() - t0

let links = raw.links
if (quick) {
  const per = new Map()
  const keep = new Set()
  const sem = links.filter((l) => l.type === 'semantic').sort((a, b) => b.score - a.score)
  for (const l of sem) {
    const a = per.get(l.source) ?? 0, b = per.get(l.target) ?? 0
    if (a < K && b < K) { keep.add(l); per.set(l.source, a + 1); per.set(l.target, b + 1) } // hard cap: at most K semantic edges per node
  }
  links = links.filter((l) => l.type !== 'semantic' || keep.has(l))
}
if (topk) links = limitSemantic(links)
const layout = topk ? raw.layoutTopk : raw.layout
const nodes = raw.nodes.map((n) => (warm ? { ...n, x: layout[n.id][0], y: layout[n.id][1] } : { ...n }))
m.linkCount = links.length

const paintNode = (node, ctx, scale) => {
  ctx.beginPath()
  ctx.arc(node.x ?? 0, node.y ?? 0, 4, 0, 2 * Math.PI)
  ctx.fillStyle = COLORS[node.type] || COLORS.note
  ctx.fill()
  if (scale < labelMin) return
  const label = node.title.length > 28 ? node.title.slice(0, 26) + '…' : node.title
  ctx.font = `${Math.max(10 / scale, 3)}px Inter, sans-serif` // force-graph restores ctx after each node, so the font must be set every time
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
  .enableNodeDrag(false)
  .enablePointerInteraction(variant !== 'nopick')
  .cooldownTicks(warm ? 0 : 100)
  .linkVisibility(variant !== 'batch')
  .onRenderFramePre((ctx, globalScale) => {
    m.preAt = performance.now()
    if (variant === 'batch') {
      for (const [type, color, width] of [['wikilink', '#475569', 1.5], ['semantic', '#00A7E1', 1.2]]) {
        ctx.beginPath()
        for (const l of links) if (l.type === type && l.source.x !== undefined) { ctx.moveTo(l.source.x, l.source.y); ctx.lineTo(l.target.x, l.target.y) }
        ctx.strokeStyle = color
        ctx.lineWidth = width / globalScale
        ctx.stroke()
      }
    }
    m.tickStart = performance.now() // force-graph's layout tick is the first thing tickFrame() does after this callback
  })
  .onEngineTick(() => { const n = performance.now(); m.ticks.push([n, n - m.tickStart]) })
  .onRenderFramePost(() => { const n = performance.now(); m.firstPaintAt ??= n; m.paint.push([m.preAt, n - m.preAt]) })
  .onEngineStop(() => { m.settledAt ??= performance.now() })
  .graphData({ nodes, links })
window.__g = g
const loop = (t) => { m.frames.push(t); requestAnimationFrame(loop) }
requestAnimationFrame(loop)
