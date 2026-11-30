// Standalone harness page for ?renderer=sigma: graphology + sigma (WebGL), ForceAtlas2 in its Web Worker.
// Same fixture, same __m metrics as page.mjs. "Settled" has its own signal: the FA2 worker never stops by itself, so we sample
// positions every 250 ms and stop the worker once the mean node displacement per sample falls under 0.05% of the layout extent
// (or after a 15 s cap, recorded as m.settleCapped).
import Graph from 'graphology'
import Sigma from 'sigma'
import FA2Layout from 'graphology-layout-forceatlas2/worker'
import forceAtlas2 from 'graphology-layout-forceatlas2'

const COLORS = { wiki: '#60a5fa', runbook: '#f59e0b', 'llm-context': '#a78bfa', note: '#94a3b8' }
const m = (window.__m = { variant: 'sigma', frames: [], paint: [], ticks: [], settledAt: null, firstPaintAt: null, settleCapped: false })

if (!document.createElement('canvas').getContext('webgl')) { m.error = 'no WebGL context in this browser'; throw new Error(m.error) }

const t0 = performance.now()
const raw = await (await fetch('/fixture.json')).json()
m.fetchMs = performance.now() - t0

const graph = new Graph({ multi: false, type: 'undirected' })
raw.nodes.forEach((n, i) => graph.addNode(n.id, { label: n.title, size: 4, color: COLORS[n.type] || COLORS.note, x: Math.cos(i) * 100 * Math.sqrt(i + 1), y: Math.sin(i) * 100 * Math.sqrt(i + 1) }))
for (const l of raw.links) {
  if (l.source === l.target || graph.hasEdge(l.source, l.target)) continue
  graph.addEdge(l.source, l.target, { size: l.type === 'semantic' ? 1.2 : 1.5, color: l.type === 'semantic' ? '#00A7E1' : '#475569' })
}
m.linkCount = graph.size

const renderer = new Sigma(graph, document.getElementById('g'), { labelRenderedSizeThreshold: 6 })
renderer.on('beforeRender', () => { m.preAt = performance.now() })
renderer.on('afterRender', () => { const n = performance.now(); m.firstPaintAt ??= n; m.paint.push([m.preAt ?? n, n - (m.preAt ?? n)]) })

const layout = new FA2Layout(graph, { settings: { ...forceAtlas2.inferSettings(graph), barnesHutOptimize: true } })
layout.start()
const snapshot = () => graph.mapNodes((_, a) => [a.x, a.y])
let prev = snapshot()
let moved = false
const timer = setInterval(() => {
  const cur = snapshot()
  let minX = Infinity, maxX = -Infinity, d = 0
  cur.forEach(([x, y], i) => { minX = Math.min(minX, x); maxX = Math.max(maxX, x); d += Math.hypot(x - prev[i][0], y - prev[i][1]) })
  if (d > 0) moved = true
  prev = cur
  m.settleCapped = performance.now() > 15000
  if ((moved && d / cur.length < 0.0005 * (maxX - minX)) || m.settleCapped) { clearInterval(timer); layout.stop(); m.settledAt ??= performance.now() }
}, 250)

const loop = (t) => { m.frames.push(t); requestAnimationFrame(loop) }
requestAnimationFrame(loop)
