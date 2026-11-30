// Usage: node scripts/perf/graph-bench/table.mjs scripts/perf/graph-bench/last-run.json  -> markdown results table (median [min–max])
import { readFileSync } from 'node:fs'
const d = JSON.parse(readFileSync(process.argv[2], 'utf8'))
const cols = [['links', 'Links'], ['firstPaintMs', 'First paint ms'], ['settleMs', 'Settle ms'], ['settleJsMs', 'Settle JS ms'], ['settleLayoutJsMs', 'Settle layout JS ms'], ['settleTbtMs', 'Settle TBT ms'], ['panFps', 'Pan redraws/s'], ['panJsMsPerRedraw', 'Pan JS ms/redraw'], ['panTbtMs', 'Pan TBT ms'], ['panWorstFrameMs', 'Worst pan frame ms'], ['heapMB', 'Heap MB']]
const cell = (v, k) => { const x = d.variants[v]; const med = x.median[k]; if (med === undefined) return 'n/a'; return k === 'links' ? String(med) : `${med} [${x.min[k]}–${x.max[k]}]` }
console.log(`| Variant (ok runs) | ${cols.map((c) => c[1]).join(' | ')} |\n|${'---|'.repeat(cols.length + 1)}`)
for (const v of Object.keys(d.variants)) console.log(`| ${v} (${d.variants[v].okRuns}) | ${cols.map(([k]) => cell(v, k)).join(' | ')} |`)
