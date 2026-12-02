# Knowledge-graph rendering benchmark

Question: Notes → Graph is the one slow screen. Where does the time go, what fixes it, and would Rust help?

## Method

- `scripts/perf/graph-bench/fixture.mjs` — seeded fixture with the live shape: 950 nodes, 4,760 semantic + 600 wikilink edges, preferential-attachment degrees, 25 clusters, ~1.1 MB of generated note bodies. Titles are `Note 0001`-style; no real data.
- `scripts/perf/graph-bench/run.mjs` — bundles `page.mjs` (force-graph variants) and `sigma.mjs` (sigma variant) with esbuild, serves them, drives headless Chromium (Playwright, dev-only, not a runtime dependency) at 1280×800. One discarded warm-up load, then per variant: 5 runs, median with [min–max] per cell. `?renderer=` selects the variant. `table.mjs` turns `last-run.json` into the table below.
- Phases: **settle** (page load → engine stops; `onEngineStop` for force-graph, a displacement-based signal for sigma) and **pan/zoom** (5 wheel steps in, a 60-step drag at ~2.3× zoom, 5 steps out). Reported: first frame (end of the first force-graph/sigma render callback, a proxy for first paint), settle time, per-frame JS (`onRenderFramePre` → `onRenderFramePost`, which includes the layout tick and all draw callbacks), layout-tick JS on its own (timed in `onEngineTick`), long-task blocking time (TBT = sum of long-task time over 50 ms), redraws per second during pan (actual force-graph redraws, not rAF callbacks), worst rAF gap, JS heap after a forced GC. The run fails if the layout ticks during the pan phase.
- `scripts/perf/graph-bench/api-bench.mjs` — server-side wikilink parsing and JSON cost (Node ≥ 23, runs the `.ts` import).
- The harness uses vanilla `force-graph`, which `react-force-graph-2d` wraps; `current` copies GraphView's config and paint callbacks. Not measured: GraphView's hover/click/highlight path (`onNodeHover`/`onNodeClick`, the highlighted `linkColor`/`linkWidth`/`paintNode` branches, `linkKey` string building) and React re-renders. Node drag is turned off in the harness so the pan gesture cannot reheat the layout.
- Variants: `current`; `batch` (control: links hidden from force-graph and redrawn as two canvas paths at the same width); `labels` (current, labels only above zoom 1.5, nothing else); `quick` (hard cap of 3 semantic edges per node + labels above zoom 1.5); `warm` (layout precomputed in Node with 100 ticks, the same count the client runs, client does no simulation); `quickwarm`; `nopick` (pointer hit-testing off, diagnostic); `sigma` (graphology + sigma, ForceAtlas2 in its worker).
- **Caveat:** headless Chromium with software rasterisation on a shared VM, no GPU (WebGL is not available in this sandbox's headless Chromium either). Absolute numbers will be different on real hardware; compare variants with each other, and treat any ranking as unconfirmed until it is re-run on a machine with a GPU (`BENCH_CHROMIUM_ARGS="--enable-gpu ..."` passes extra flags).

Reproduce (Node 26): `npm ci && npx playwright install chromium && node scripts/perf/graph-bench/run.mjs 5 > scripts/perf/graph-bench/last-run.json && node scripts/perf/graph-bench/table.mjs scripts/perf/graph-bench/last-run.json`, and `node scripts/perf/graph-bench/api-bench.mjs`. The `sigma` variant installs sigma/graphology into a temp directory (not the repo).

## Results (median [min–max] of 5)

| Variant (ok runs) | Links | First paint ms | Settle ms | Settle JS ms | Settle layout JS ms | Settle TBT ms | Pan redraws/s | Pan JS ms/redraw | Pan TBT ms | Worst pan frame ms | Heap MB |
|---|---|---|---|---|---|---|---|---|---|---|---|
| current (5) | 5360 | 79.6 [66.5–89] | 6792.7 [6317–8229.8] | 692.2 [652.7–952.7] | 467.9 [443.3–648.8] | 1436 [1033–2784] | 5.2 [5–6] | 5 [4.4–6.4] | 6679 [5752–7554] | 383.3 [199.9–433.3] | 3.8 [3.4–5.8] |
| batch (5) | 5360 | 81.3 [77.1–86.7] | 7123.4 [6939.4–7348.8] | 679 [655.4–720.1] | 566.7 [538.7–601.1] | 1941 [1764–3688] | 5.8 [5.6–6.1] | 3 [2.8–3.3] | 6513 [6030–6868] | 166.6 [150.1–166.7] | 3.3 [3.3–3.9] |
| labels (5) | 5360 | 72 [55.3–155.7] | 6174.4 [6016.2–8228] | 622.8 [610.5–1035.8] | 431.1 [420.8–723.8] | 842 [748–2752] | 5.4 [4.7–6.5] | 2.5 [2.4–3.8] | 5897 [5085–7965] | 166.7 [150–350] | 3.7 [3.5–3.9] |
| quick (5) | 1838 | 98.1 [60.7–128.9] | 3642.4 [3207.2–4658.1] | 722.8 [599.3–1041.1] | 602.5 [502–869.6] | 70 [6–111] | 12.7 [10–14] | 1.6 [0.9–2.2] | 289 [58–1103] | 66.7 [66.7–116.6] | 3.4 [3.2–3.5] |
| warm (5) | 5360 | 66.2 [61.1–119.5] | 85.5 [78–137.7] | 17.5 [13.3–61.7] | 0 [0–0] | 2 [0–16] | 6 [5.8–6.4] | 5.1 [4.3–7.4] | 5912 [5308–6115] | 316.7 [166.7–849.9] | 3.3 [3.3–3.3] |
| quickwarm (5) | 1838 | 61.2 [56.5–75.3] | 70.4 [65.7–89.6] | 4.2 [4–5.7] | 0 [0–0] | 0 [0–0] | 11.8 [11.5–11.9] | 1 [0.9–1.6] | 189 [106–464] | 66.6 [50.1–133.4] | 3 [3–3.3] |
| nopick (5) | 5360 | 74.5 [69.8–103.9] | 6726.1 [5724.3–24168] | 712.6 [593.5–767.9] | 492.2 [403.5–517] | 1573 [582–18986] | 6.2 [4.5–6.4] | 4.8 [4.4–7.3] | 5954 [5541–7246] | 166.7 [166.6–1349.9] | 3.5 [3.4–3.8] |

Notes: The table above was recorded before the warm-up load was added, so the first `current` run includes browser/JIT cold start (visible in its max values). Layout precompute for `warm` took 1131.7 ms in Node for 100 ticks (`last-run.json`, `layoutPrecomputeMs`). Every non-warm variant redraws ~100 times while settling (100 ticks = 100 frames), so settle FPS is just 100 / settle time and is not reported; for the warm variants settle covers only a handful of frames. "Pan redraws/s" is force-graph redraws in the pan window, not the display refresh rate. The `sigma` variant produced no numbers: all 5 runs failed with "no WebGL context in this browser" (see Not done). The `nopick` settle maximum (24 s) is an outlier from a noisy run.

API (`api-bench.mjs`, 1.1 MB of content, 600 wikilink edges): `computeOutgoingEdges` ≈ 1 ms, JSON.stringify of the 440 KB response ≈ 1 ms. A per-note edge cache would save about 1 ms. That is wikilink parsing plus serialisation only: the DB time is not measured here (the owner measured < 1 ms for the queries) and the harness's `fetchMs` times a static fixture file from a local server, not `GET /api/notes/graph-data`. The fixture writes half of its wikilinks as `[[Title|alias]]`; the current parser resolves those to the alias (`target = alias`), which matches no note, so they add parse cost but no edges (a separate behaviour question, not changed here).

## What dominates

1. **Mostly not JavaScript.** Per-frame JS (layout tick + draw callbacks) totals ~0.7 s of a ~6.8 s settle for `current`; the rest is outside the frame callbacks: most likely the software rasteriser drawing ~5k anti-aliased lines per frame, plus force-graph's hit-test canvas repaint (all links and nodes again, at most every 800 ms, which `nopick` removes) (not isolated, and it says nothing about real GPU hardware). During pan, `current` redraws only ~5 times a second at ~5 ms of JS each. force-graph already strokes links in one path per colour/width, so batching them (`batch`) changes nothing: 7.1 s vs 6.8 s settle, pan blocking and redraw rate within noise (it does cut JS per redraw: one plain loop is cheaper than force-graph's per-link linkColor/linkWidth/visibility accessors and grouping in paintLinks).
2. **Edge count is the lever that moved the numbers.** `quick` (1,838 links instead of 5,360) settles in 3.6 s vs 6.8 s, redraws ~13 vs ~5 times a second while panning, and pan blocking drops from ~6.7 s to ~0.3 s. `labels` alone (the other change in `quick`) does not account for it: its pan TBT is within noise of `current`. This changes which edges are drawn, so it is a visual change.
3. **Layout on the main thread** costs ~4.7 ms per tick in the browser, ~0.47 s of JS per load (`settleLayoutJsMs`), about 7% of the settle time. A cached layout removes it: `warm` settles in ~0.09 s instead of 6.8 s. It does not help panning (`warm` pan TBT ≈ `current`), because pan cost is drawing, not layout.
4. **Hit-testing and labels are not isolated.** `nopick` vs `current` is within noise on settle time and pan TBT (the spread is as large as the difference), so disabling hover picking is not shown to help. `labels` cuts JS per redraw during pan (2.5 vs 5.0 ms, ranges do not overlap) but not the blocking time or redraw rate. Re-run with more runs or on a GPU to say more.

## Recommendation

Behind a query flag first; items 1 and 2 are visual changes that need owner approval.

1. Store a computed layout (`x`,`y` per note) next to the note edges, recompute when notes or edges change, and have the client start with `cooldownTicks(0)`. Expected: settle drops from ~7 s to ~0.1 s in this environment, and the graph no longer rearranges on every visit. The precompute (~1.1 s per 100 ticks in Node here) runs once per change, off the request path. The final layout is the same; the settling animation on load disappears, which is the visual change.
2. Cap semantic edges per node (k≈3, with the full set on demand). Expected in this environment: roughly half the settle time and 2–3× the redraws while panning. Changes which edges are visible.
3. Combined (`quickwarm`): ~0.07 s to settled and ~12 redraws/s while panning here, vs ~7 s and ~5 for `current`.
4. Before any WebGL or Rust work, re-run this benchmark on a machine with a GPU: if drawing 5k lines is cheap there, items 1–3 may be enough or unnecessary.

## Would Rust help?

**Not for the rendering, and not as a language move.** The layout is the only JS-compute step: ~0.47 s per load in the browser (~7% of the settle time). Even a free layout would save at most that, and a cached layout (`warm`) removes it entirely without a rewrite. The API side is ~2 ms for parsing and serialisation. The remaining time is outside JavaScript, most likely the browser's canvas rasterisation (not isolated here), which Rust/WASM does not change. A WASM layout was not built or measured here, so there is no measured number for how much faster it would be. Rust would only be worth considering for the server-side layout precompute at much larger graphs (tens of thousands of nodes), where it is off the request path anyway.

## Not done (follow-up)

- WebGL (`sigma` variant): the harness exists (`sigma.mjs`, ForceAtlas2 in its worker, own settled signal) but could not be measured: headless Chromium in this sandbox has no WebGL context (no GPU, SwiftShader unavailable), so every run errors out immediately. Run it on a machine with WebGL.
- Layout in a Web Worker for d3-force and a WASM layout build: neither was built or tested. A GPU run of the canvas variants was also not possible here.
- Production changes: the `warm` variant is now implemented behind `notes.graph.savedLayout` (default off; `?graph=saved|live` overrides it per visit): the worker stores x,y per note and the graph opens without the client simulation. The saved layout leaves the default UI unchanged; the edge limit (default 5) changes which semantic links the default graph shows. The edge limit is implemented as `notes.graph.semanticTopK` (default 5, 0 = no limit, max 50; `?topK=N` per request): see "Top-k edges, measured" below. The other variants are still not implemented.

## Top-k edges, measured (production rule, k=5)

`topk` = the shipped rule (`limitSemanticLinks`, mirrored in `topk.mjs`): a semantic edge stays if it links one of the 5 strongest distinct neighbours of either end (a reverse duplicate b>a goes with its pair a>b), ties on score then ids, wikilinks untouched. Labels, colours and widths are the `current` ones. `topkwarm` = the same edge set with a layout precomputed on it (the saved layout after this change). Median [min–max] of **3** runs (not 5: this run took 21 minutes), same fixture, `node scripts/perf/graph-bench/run.mjs 3 current,topk,warm,topkwarm`.

| Variant (ok runs) | Links | Settle ms | Settle JS ms | Settle layout JS ms | Pan redraws/s | Pan JS ms/redraw | Pan TBT ms | Worst pan frame ms |
|---|---|---|---|---|---|---|---|---|
| current (3) | 5360 | 15927 [15675–16011] | 1225 [1201–1264] | 803 [785–829] | 0.8 [0.8–0.8] | 27.1 [26.2–28.6] | 62085 [61597–62940] | 1117 [1067–1117] |
| topk (3) | 3547 | 15754 [15588–15755] | 1866 [1863–1926] | 1362 [1361–1365] | 0.8 [0.8–0.8] | 24.1 [23.9–24.4] | 66347 [65960–66608] | 1200 [1200–1317] |
| warm (3) | 5360 | 598 [594–633] | 106 [104–107] | 0 | 0.7 [0.7–0.7] | 27.5 [27.4–28] | 72986 [72919–73961] | 1400 [1367–1533] |
| topkwarm (3) | 3547 | 673 [637–677] | 106 [105–108] | 0 | 0.8 [0.7–0.8] | 25.0 [24–26.2] | 71317 [70547–73873] | 1267 [1250–1917] |

Read this carefully: the machine for this run was 3–5× slower than the one behind the table above (`current` settles in 15.9 s here against 6.8 s there, and pans at 0.8 redraws/s against 5.2), so absolute numbers do not compare with the first table, only the rows of this one with each other. **k=5 removes 34% of the links (5360 → 3547) but did not move settle time or pan blocking in this run**. (The 34% is on the fixture, which has one row per note pair; production stores one-way rows per note, so mutual neighbours appear twice, and its drop rate will differ.) `current` and `topk` are within noise of each other (settle 15.9 s vs 15.8 s; pan JS per redraw 27 vs 24 ms, the one small, consistent gain). The settle-layout JS is higher for `topk` than `current` (1362 vs 803 ms) with non-overlapping ranges in a run this noisy; the cause was not investigated (fewer edges should not add layout work), so treat it as unexplained noise on a loaded machine until a re-run says otherwise. The saved layout (`warm`, `topkwarm`) is what removes the settle time (0.6 s). The earlier `quick` result (1,838 links, large gains) used a hard cap of 3 per node on both ends; k=5 with the union rule keeps nearly twice as many links, so do not expect that gain. Whether a lower default (k=3) or a GPU changes this is not measured here; `notes.graph.semanticTopK` can be lowered at runtime to try it.
