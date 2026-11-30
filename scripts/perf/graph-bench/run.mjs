// Usage: [PLAYWRIGHT_MODULE=/usr/lib/node_modules/playwright] node scripts/perf/graph-bench/run.mjs [runs=3] [variants=current,batch,quick,warm,quickwarm,nopick]
// Dev-only: needs a Playwright with Chromium (global or devDependency) and the repo's node_modules (esbuild, force-graph, d3-force-3d).
import { createServer } from 'node:http'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { build } from 'esbuild'
import { forceSimulation, forceLink, forceManyBody, forceCenter } from 'd3-force-3d'
import { makeFixture } from './fixture.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE ?? 'playwright')
const runs = Number(process.argv[2] ?? 3)
const variants = (process.argv[3] ?? 'current,batch,quick,warm,quickwarm,nopick').split(',')
const median = (xs) => [...xs].sort((a, b) => a - b)[xs.length >> 1]

// Server-side layout precompute (variant "warm" = what a cached-on-note-change layout would serve).
const fx = makeFixture()
const nodes = fx.nodes.map((n) => ({ ...n }))
const t = performance.now()
const sim = forceSimulation(nodes, 2).force('link', forceLink(fx.links.map((l) => ({ ...l }))).id((n) => n.id)).force('charge', forceManyBody()).force('center', forceCenter()).stop()
for (let i = 0; i < 300; i++) sim.tick()
const layoutMs = performance.now() - t
fx.layout = Object.fromEntries(nodes.map((n) => [n.id, [n.x, n.y]]))

const dir = mkdtempSync(join(tmpdir(), 'graph-bench-'))
await build({ entryPoints: [join(here, 'page.mjs')], bundle: true, format: 'esm', outfile: join(dir, 'page.js'), minify: true, logLevel: 'error' })
const html = '<!doctype html><body style="margin:0"><div id="g"></div><script type="module" src="/page.js"></script>'
const server = createServer((req, res) => {
  const p = req.url.split('?')[0]
  res.setHeader('content-type', p.endsWith('.js') ? 'text/javascript' : p.endsWith('.json') ? 'application/json' : 'text/html')
  res.end(p === '/page.js' ? readFileSync(join(dir, 'page.js')) : p === '/fixture.json' ? JSON.stringify(fx) : html)
}).listen(0)
const base = `http://localhost:${server.address().port}`

const browser = await chromium.launch({ args: ['--enable-precise-memory-info'] })
const rows = {}
for (const variant of variants) {
  for (let i = 0; i < runs; i++) {
    const page = await (await browser.newContext({ viewport: { width: 1280, height: 800 } })).newPage()
    await page.addInitScript(() => {
      window.__long = []
      new PerformanceObserver((l) => l.getEntries().forEach((e) => window.__long.push([e.startTime, e.duration]))).observe({ type: 'longtask', buffered: true })
    })
    await page.goto(`${base}/?renderer=${variant}`)
    await page.waitForFunction(() => window.__m?.settledAt, null, { timeout: 60000 })
    const settleEnd = await page.evaluate(() => performance.now())
    await page.waitForTimeout(500)
    // pan/zoom phase: wheel zoom in/out + drag, ~3 s
    const panStart = await page.evaluate(() => performance.now())
    await page.mouse.move(640, 400)
    for (let s = 0; s < 20; s++) { await page.mouse.wheel(0, s < 10 ? -120 : 120); await page.waitForTimeout(50) }
    await page.mouse.down()
    for (let s = 0; s < 60; s++) { await page.mouse.move(640 + 4 * s, 400 + 2 * s); await page.waitForTimeout(16) }
    await page.mouse.up()
    const panEnd = await page.evaluate(() => performance.now())
    const r = await page.evaluate(([panStart, panEnd]) => {
      const m = window.__m
      const fps = (a, b) => { const f = m.frames.filter((x) => x >= a && x <= b); return f.length > 1 ? (f.length - 1) / ((f.at(-1) - f[0]) / 1000) : 0 }
      const tbt = (a, b) => window.__long.filter(([s]) => s >= a && s <= b).reduce((x, [, d]) => x + Math.max(0, d - 50), 0)
      const paint = (a, b) => m.paint.filter(([x]) => x >= a && x <= b).reduce((x, [, d]) => x + d, 0)
      const worst = (a, b) => { const f = m.frames.filter((x) => x >= a && x <= b); let w = 0; for (let k = 1; k < f.length; k++) w = Math.max(w, f[k] - f[k - 1]); return w }
      return { fetchMs: m.fetchMs, links: m.linkCount, firstPaintMs: m.firstPaintAt, settleMs: m.settledAt, settleFps: fps(0, m.settledAt), settleTbtMs: tbt(0, m.settledAt), settlePaintMs: paint(0, m.settledAt), settleWorstFrameMs: worst(0, m.settledAt), panFps: fps(panStart, panEnd), panTbtMs: tbt(panStart, panEnd), panPaintMsPerFrame: paint(panStart, panEnd) / Math.max(1, m.paint.filter(([x]) => x >= panStart && x <= panEnd).length), panWorstFrameMs: worst(panStart, panEnd), heapMB: performance.memory.usedJSHeapSize / 1048576 }
    }, [panStart, panEnd])
    ;(rows[variant] ??= []).push(r)
    await page.context().close()
  }
}
await browser.close()
server.close()
const out = { layoutPrecomputeMs: +layoutMs.toFixed(1), runs, medians: {} }
for (const [v, rs] of Object.entries(rows)) out.medians[v] = Object.fromEntries(Object.keys(rs[0]).map((k) => [k, +median(rs.map((x) => x[k])).toFixed(1)]))
console.log(JSON.stringify(out, null, 2))
