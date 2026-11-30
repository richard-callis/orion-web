// Server-side cost of GET /api/notes/graph-data minus the DB: wikilink parsing of ~1.1 MB of note content,
// a cached-edge lookup for comparison, and JSON serialisation of the response. Needs Node >= 23 (runs the .ts import).
import { computeOutgoingEdges } from '../../../apps/web/src/lib/wiki-links.ts'
import { makeFixture, makeContents } from './fixture.mjs'

const fx = makeFixture()
const notes = makeContents(fx)
const bytes = notes.reduce((a, n) => a + n.content.length, 0)
const median = (xs) => [...xs].sort((a, b) => a - b)[xs.length >> 1]
const time = (fn, runs = 15) => median(Array.from({ length: runs }, () => { const t = performance.now(); fn(); return performance.now() - t }))

let edges
const parseMs = time(() => { edges = computeOutgoingEdges(notes) })
const cached = new Map(notes.map((n) => [n.id, edges.filter((e) => e.source === n.id)])) // what a per-note edge cache would hold
const cachedMs = time(() => { for (const n of notes) cached.get(n.id) })
const jsonMs = time(() => JSON.stringify(fx))
console.log(JSON.stringify({ contentBytes: bytes, wikilinkEdges: edges.length, computeOutgoingEdgesMs: +parseMs.toFixed(2), cachedLookupMs: +cachedMs.toFixed(3), jsonStringifyMs: +jsonMs.toFixed(2), responseBytes: JSON.stringify(fx).length }))
