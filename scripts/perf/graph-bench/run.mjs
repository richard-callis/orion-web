// Usage: node scripts/perf/graph-bench/run.mjs [runs=5] [variants=current,batch,labels,quick,warm,quickwarm,topk,topkwarm,nopick,sigma] > scripts/perf/graph-bench/last-run.json
// Then: node scripts/perf/graph-bench/table.mjs scripts/perf/graph-bench/last-run.json   (markdown table for the doc)
// Dev-only: needs Chromium for Playwright (npx playwright install chromium) and the repo's node_modules (esbuild, force-graph, d3-force-3d).
// The sigma variant installs sigma/graphology into a temp dir (not the repo) when requested. Extra Chromium flags: BENCH_CHROMIUM_ARGS="--enable-gpu ...".
import { createServer } from 'node:http'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { build } from 'esbuild'
import { forceSimulation, forceLink, forceManyBody, forceCenter } from 'd3-force-3d'
import { makeFixture } from './fixture.mjs'
import { limitSemantic } from './topk.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE ?? 'playwright')
const runs = Number(process.argv[2] ?? 5)
const variants = (process.argv[3] ?? 'current,batch,labels,quick,warm,quickwarm,nopick,sigma').split(',')
const median = (xs) => [...xs].sort((a, b) => a - b)[xs.length >> 1]
const TICKS = 100 // same as cooldownTicks(100) on the client, so warm variants start from the layout the others end with

// Server-side layout precompute (variant "warm" = what a cached-on-note-change layout would serve).
const fx = makeFixture()
const layoutOf = (links) => {
  const ns = fx.nodes.map((n) => ({ ...n }))
  const sim = forceSimulation(ns, 2).force('link', forceLink(links.map((l) => ({ ...l }))).id((n) => n.id)).force('charge', forceManyBody()).force('center', forceCenter()).stop()
  for (let i = 0; i < TICKS; i++) sim.tick()
  return Object.fromEntries(ns.map((n) => [n.id, [n.x, n.y]]))
}
const t = performance.now()
fx.layout = layoutOf(fx.links)
const layoutMs = performance.now() - t
fx.layoutTopk = layoutOf(limitSemantic(fx.links)) // "topkwarm": the saved layout built on the limited edge set

const dir = mkdtempSync(join(tmpdir(), 'graph-bench-'))
const rows = {}
const errors = []
let browser, server, gl = null
try {
  await build({ entryPoints: [join(here, 'page.mjs')], bundle: true, format: 'esm', outfile: join(dir, 'page.js'), minify: true, logLevel: 'error' })
  if (variants.includes('sigma')) {
    execFileSync('npm', ['install', '--prefix', dir, '--no-audit', '--no-fund', '--loglevel=error', '--ignore-scripts', 'sigma@4.0.6', 'graphology@0.26.0', 'graphology-layout-forceatlas2@0.10.1'], { stdio: ['ignore', 2, 2] })
    await build({ entryPoints: [join(here, 'sigma.mjs')], bundle: true, format: 'esm', outfile: join(dir, 'sigma.js'), minify: false, nodePaths: [join(dir, 'node_modules')], logLevel: 'error' })
  }
  server = createServer((req, res) => {
    const [p, q] = req.url.split('?')
    const sigma = new URLSearchParams(q).get('renderer') === 'sigma'
    res.setHeader('content-type', p.endsWith('.js') ? 'text/javascript' : p.endsWith('.json') ? 'application/json' : 'text/html')
    if (p === '/page.js' || p === '/sigma.js') return res.end(readFileSync(join(dir, p)))
    if (p === '/fixture.json') return res.end(JSON.stringify(fx))
    res.end(`<!doctype html><body style="margin:0"><div id="g" style="width:100vw;height:100vh"></div><script type="module" src="/${sigma ? 'sigma' : 'page'}.js"></script>`)
  }).listen(0)
  const base = `http://localhost:${server.address().port}`

  browser = await chromium.launch({ args: ['--enable-precise-memory-info', '--enable-unsafe-swiftshader', ...(process.env.BENCH_CHROMIUM_ARGS?.split(' ').filter(Boolean) ?? [])] })
  { // one discarded warm-up load so browser/JIT cold start does not land in the first variant's runs
    const wctx = await browser.newContext({ viewport: { width: 1280, height: 800 } })
    try {
      const wp = await wctx.newPage()
      await wp.goto(`${base}/?renderer=current`)
      await wp.waitForFunction(() => window.__m?.settledAt, null, { timeout: 60000 })
    } finally { await wctx.close() }
  }
  for (const variant of variants) {
    for (let i = 0; i < runs; i++) {
      let ctx
      try {
        ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } })
        const page = await ctx.newPage()
        await page.addInitScript(() => {
          window.__long = []
          new PerformanceObserver((l) => l.getEntries().forEach((e) => window.__long.push([e.startTime, e.duration]))).observe({ type: 'longtask', buffered: true })
        })
        await page.goto(`${base}/?renderer=${variant}`)
        await page.waitForFunction(() => window.__m?.settledAt || window.__m?.error, null, { timeout: 60000 })
        const pageError = await page.evaluate(() => window.__m.error)
        if (pageError) throw new Error(pageError)
        gl ??= await page.evaluate(() => { const g = document.createElement('canvas').getContext('webgl'); const e = g?.getExtension('WEBGL_debug_renderer_info'); return e ? g.getParameter(e.UNMASKED_RENDERER_WEBGL) : null })
        await page.waitForTimeout(500)
        // pan/zoom phase (~3 s): 5 wheel steps in (~2.3x, labels visible at zoom 0.6-1.5), a 60-step drag, 5 steps out
        const panStart = await page.evaluate(() => performance.now())
        await page.mouse.move(640, 400)
        for (let s = 0; s < 5; s++) { await page.mouse.wheel(0, -120); await page.waitForTimeout(50) }
        await page.mouse.down()
        for (let s = 0; s < 60; s++) { await page.mouse.move(640 + 4 * s, 400 + 2 * s); await page.waitForTimeout(16) }
        await page.mouse.up()
        for (let s = 0; s < 5; s++) { await page.mouse.wheel(0, 120); await page.waitForTimeout(50) }
        const panEnd = await page.evaluate(() => performance.now())
        const cdp = await ctx.newCDPSession(page)
        await cdp.send('HeapProfiler.collectGarbage')
        const r = await page.evaluate(([panStart, panEnd]) => {
          const m = window.__m
          const redraws = (a, b) => m.paint.filter(([x]) => x >= a && x <= b).length
          const fps = (a, b) => redraws(a, b) / ((b - a) / 1000)
          const tbt = (a, b) => window.__long.filter(([s]) => s >= a && s <= b).reduce((x, [, d]) => x + Math.max(0, d - 50), 0)
          const paint = (a, b) => m.paint.filter(([x]) => x >= a && x <= b).reduce((x, [, d]) => x + d, 0)
          const worst = (a, b) => { const f = m.frames.filter((x) => x >= a && x <= b); let w = 0; for (let k = 1; k < f.length; k++) w = Math.max(w, f[k] - f[k - 1]); return w }
          const layout = (a, b) => m.ticks.filter(([x]) => x >= a && x <= b).reduce((x, [, d]) => x + d, 0)
          return { fetchMs: m.fetchMs, links: m.linkCount, firstPaintMs: m.firstPaintAt, settleMs: m.settledAt, settleRedraws: redraws(0, m.settledAt), settleFps: fps(0, m.settledAt), settleTbtMs: tbt(0, m.settledAt), settleJsMs: paint(0, m.settledAt), settleLayoutJsMs: layout(0, m.settledAt), settleWorstFrameMs: worst(0, m.settledAt), panFps: fps(panStart, panEnd), panTbtMs: tbt(panStart, panEnd), panJsMsPerRedraw: paint(panStart, panEnd) / Math.max(1, redraws(panStart, panEnd)), panWorstFrameMs: worst(panStart, panEnd), panEngineTicks: m.ticks.filter(([x]) => x >= panStart && x <= panEnd).length, heapMB: performance.memory.usedJSHeapSize / 1048576 }
        }, [panStart, panEnd])
        if (r.panEngineTicks) throw new Error(`layout ticked ${r.panEngineTicks}x during the pan phase`)
        ;(rows[variant] ??= []).push(r)
      } catch (e) {
        errors.push({ variant, run: i, error: String(e.message ?? e).split('\n')[0] })
      } finally {
        await ctx?.close()
      }
    }
  }
} finally {
  await browser?.close()
  server?.close()
  rmSync(dir, { recursive: true, force: true })
}
const out = { layoutPrecomputeMs: +layoutMs.toFixed(1), layoutPrecomputeTicks: TICKS, runs, webglRenderer: gl, chromiumArgs: process.env.BENCH_CHROMIUM_ARGS ?? '', errors, variants: {} }
for (const [v, rs] of Object.entries(rows)) {
  out.variants[v] = { okRuns: rs.length, median: {}, min: {}, max: {} }
  for (const k of Object.keys(rs[0])) {
    const xs = rs.map((x) => x[k]).filter((x) => typeof x === 'number')
    if (!xs.length) continue
    out.variants[v].median[k] = +median(xs).toFixed(1); out.variants[v].min[k] = +Math.min(...xs).toFixed(1); out.variants[v].max[k] = +Math.max(...xs).toFixed(1)
  }
}
console.log(JSON.stringify(out, null, 2))
