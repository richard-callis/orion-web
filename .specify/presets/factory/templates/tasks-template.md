## Factory slice format (overrides the phase-per-user-story organisation in the /speckit-tasks instructions and in the sample below)

Instructions for this stage; do not copy this section into tasks.md. In this repository tasks.md is a list of PR-sized slices; each slice is built and reviewed as one pull request. Write one "## Slice" section per slice and no "## Phase" headings: setup and foundational work go in the first slices, then one or more slices per user story; task lines keep their [US#] tag. Put the dependency, parallel-execution and implementation-strategy notes after the last slice under a single "## Notes" heading.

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
- Generated or vendored files, lockfiles and generated migration SQL go on a "Generated:" line after "Files:" and are not counted in est: (Article VII).
- If a slice's estimate would exceed Article VII's limit (factory.slice.maxAddedLines, default 300), split it into smaller slices; never write a slice whose est: is over the limit.
- Tests are not optional here: every slice that changes behaviour includes its test tasks (Article VII), with the contract test first where two components talk (Article IX); est: counts them.
- Every task line keeps the format `- [ ] T### [P?] [US#?] description with file path`, numbered across the whole file.
