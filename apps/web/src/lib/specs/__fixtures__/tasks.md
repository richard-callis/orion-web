---
description: "Task list for the example feature"
---

# Tasks: Example feature

**Input**: Design documents from `/specs/003-example/`

**Prerequisites**: plan.md (required), spec.md (required for user stories)

<!--
## Slice S9: inside a comment, ignored
-->

## Slice S1: Foundation            depends: none        est: +120 lines
Files: apps/web/src/lib/example.ts, apps/web/src/lib/example.test.ts
Generated: package-lock.json

- [x] T001 Create the example module in apps/web/src/lib/example.ts
- [ ] T002 [P] Add its tests in apps/web/src/lib/example.test.ts

## Slice S2: List items (US1)            depends: S1        [P]        est: +180 lines
Files: `apps/web/src/app/api/example/[id]/route.ts`, apps/web/src/app/api/example/[id]/route.test.ts

**Goal**: List the example items.

**Independent Test**: Request the list and compare it with the seeded items.

### Tests for User Story 1

- [ ] T003 [P] [US1] Add the contract test in apps/web/src/app/api/example/[id]/route.test.ts

### Implementation

- [ ] T004 [US1] Add the route in apps/web/src/app/api/example/[id]/route.ts

**Checkpoint**: User Story 1 works on its own.

---

## Slice S3: Remove items (US2)            depends: S1, S2        est: +90 lines
Files: apps/web/src/lib/example-remove.ts

- [ ] T005 [US2] Implement removal in apps/web/src/lib/example-remove.ts

## Notes

- [P] tasks = different files, no dependencies

```bash
# - [ ] T999 inside a fence, ignored
```
