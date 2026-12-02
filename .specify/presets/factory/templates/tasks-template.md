## Factory slice format (takes precedence over the sample phases below)

Group the tasks into PR-sized slices. Each slice is built and reviewed as one pull request, so every slice has a header, a `Files:` line and an estimate. The template that follows shows the line format of the tasks themselves; use its phases only as an ordering aid inside slices, not as headings.

```
## Slice S2: <title>            depends: S1        [P]        est: +180 lines
Files: apps/web/src/lib/foo.ts, apps/web/src/lib/foo.test.ts
- [ ] T005 [P] contract test for foo in contracts/foo.md fixture
- [ ] T006 implement foo
```

- Header: `## Slice S<n>: <title>`, then `depends:` (slice keys, comma separated, or `none`), an optional `[P]`, and `est: +<n> lines` (added lines, tests included).
- Slice keys are unique (`S1`, `S2`, ...). A dependency names an earlier slice; no cycles.
- `[P]` on a header means the slice may run beside sibling slices with the same dependencies, and only if its `Files:` are disjoint from theirs. `[P]` on a task line stays inside the slice.
- `Files:` lists every path the slice may change (repo-relative, comma separated). Do not list this feature's own `tasks.md`, `spec.md` or `plan.md`.
- A slice over the constitution's line limit (Article VII) is split before the tasks are written.
- Every task line keeps the format `- [ ] T### [P?] [US#?] description with file path`, numbered across the whole file.

