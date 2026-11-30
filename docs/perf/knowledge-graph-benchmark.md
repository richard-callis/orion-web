# Knowledge-graph rendering benchmark

Question: Notes → Graph is the one slow screen. Where does the time go, what fixes it, and would Rust help?

## Method

- `scripts/perf/graph-bench/fixture.mjs` — seeded fixture with the live shape: 950 nodes, 4,760 semantic + 600 wikilink edges, preferential-attachment degrees, 25 clusters, ~1.1 MB of generated note bodies. Titles are `Note 0001`-style; no real data.
- `scripts/perf/graph-bench/run.mjs` — bundles `page.mjs` with esbuild, serves it, drives headless Chromium (Playwright, dev-only, not a runtime dependency) at 1280×800. Per variant: 3 runs, medians. `?renderer=` selects the variant. "Settled" is `onEngineStop` (the force-graph signal; a sigma variant would need its own).
- Phases: **settle** (page load → engine stops) and **pan/zoom** (20 wheel steps + a 60-step drag, ~3 s). Reported: first paint, settle time, FPS and long-task blocking time (TBT = sum of long-task time over 50 ms) per phase, worst frame, JS heap.
- `scripts/perf/graph-bench/api-bench.mjs` — server-side wikilink parsing and JSON cost (Node ≥ 23, runs the `.ts` import).
- The harness uses vanilla `force-graph`, which `react-force-graph-2d` wraps; the `current` variant copies GraphView's config and callbacks (React state excluded).
- **Caveat:** headless Chromium with software rasterisation on a shared VM. Absolute numbers will be better on a real GPU; compare variants with each other, not with a laptop. Run-to-run noise is about ±20%. This PR's scripts exceed the usual size guidance (benchmark code, not runtime code).

Reproduce: `npm ci`, then `PLAYWRIGHT_MODULE=/path/to/playwright node scripts/perf/graph-bench/run.mjs 3` and `node scripts/perf/graph-bench/api-bench.mjs`.

## Results (medians of 3)

| Variant | Links | Settle ms | Settle FPS | Settle TBT ms | Pan FPS | Pan TBT ms | Worst pan frame ms | Heap MB |
|---|---|---|---|---|---|---|---|---|
| current (as GraphView) | 5360 | 7409 | 13.8 | 1930 | 23.6 | 4059 | 467 | 12.7 |
| batch: links drawn as 2 canvas paths | 5360 | 2949 | 38.8 | 72 | 38.1 | 1511 | 217 | 14.3 |
| quick: top-3 semantic edges per node, labels at zoom ≥ 1.5, font set once | 2508 | 4234 | 24.3 | 95 | 40.1 | 776 | 133 | 9.2 |
| warm: layout precomputed server-side | 5360 | 96 | 60 | 4 | 26.2 | 2873 | 333 | 4.3 |
| quick + warm | 2508 | 82 | 60 | 0 | 41.9 | 842 | 200 | 5.6 |
| nopick (diagnostic: hover hit-testing off) | 5360 | 6364 | 16.1 | 1176 | 28.1 | 2311 | 267 | 16.4 |

First paint is 70–240 ms in every variant, so the screen shows something quickly; the cost is that it stays janky for several seconds and pans at ~24 FPS.

API (`api-bench.mjs`, 1.1 MB of content, 600 wikilink edges): `computeOutgoingEdges` ≈ 1 ms, JSON.stringify of the 440 KB response ≈ 1 ms. A per-note edge cache would save about 1 ms. **The server is not the problem.**

## What dominates

1. **Per-link canvas strokes.** force-graph strokes every link separately (5,360 `stroke()` calls per frame, each with `linkColor`/`linkWidth` callbacks). Batching them into one path per edge type cut settle time from 7.4 s to 2.9 s and settle blocking from 1.9 s to 72 ms with the same edges and layout. Hover hit-testing is not the cost (`nopick` ≈ `current`).
2. **Layout on the main thread.** d3-force costs ~12 ms/tick in JS (3.7 s for 300 ticks, measured in Node), so ~1.2 s of the 100-tick cooldown. That is what remains once links are batched.
3. **Edge count.** Dropping semantic edges to top-3 per node (4,760 → ~1,900) roughly halves per-frame cost and gives the best pan FPS without changing the layout code.
4. Label drawing and font churn are minor (≈ 1 ms/frame here).

## Recommendation

Do all three, in this order, behind a query flag first (visual change: needs owner approval):

1. Batch link drawing (a `linkVisibility(false)` plus `onRenderFramePre` path per edge type, and a third path for highlighted links). Expected: settle ~2.5× shorter, long tasks nearly gone, pan 24 → ~38 FPS.
2. Store a computed layout (`x`,`y` per note) next to the note edges, recompute when notes or edges change, and have the client start with `cooldownTicks(0)`. Expected: settle drops from seconds to ~0.1 s and the graph no longer rearranges on every visit. The precompute (≈3.7 s for 300 ticks) runs once per change, off the request path.
3. Top-k semantic edges per node (k≈3–5) as the default, with the full set on demand.

Combined (quick + warm) is the target: ~0.1 s to settled, ~42 FPS panning in this software-rendered environment.

## Would Rust help?

**Not for the rendering, and not as a language move.** The measured time is in canvas stroke calls and the browser's rasteriser, not in JavaScript compute; the API is ~2 ms. The one JS-compute piece is the force layout (~12 ms/tick). A Rust/WASM layout could plausibly make that 2–3× faster (an estimate, not measured here: no WASM build was done), which would save at most ~0.7 s of a 1.2 s cost, and caching the layout (variant `warm`) removes that cost entirely for free. Rust would only matter at much larger graphs (tens of thousands of nodes) or if layouts had to be recomputed live; neither applies at 950 nodes.

## Not done (follow-up)

- WebGL variants (sigma.js + graphology/ForceAtlas2 worker, cosmos): not built or measured. The `batch` result suggests canvas can reach 38+ FPS; WebGL is only worth trying if that is still not enough on real hardware.
- Layout in a Web Worker (superseded by the cached-layout result, but untested).
- WASM layout build: estimate above is unmeasured.
- Production changes and the flag: none made; the default UI is unchanged.
