# API Routes — Dependency Map

> Files: `apps/web/src/app/api/`
> See also: [[schema]] for DB models, [[web-call-graph]] for lib functions

## Auth Status

**No route-level auth middleware is enforced.** Routes assume caller is trusted (internal app calls from the Next.js frontend). The session is checked at the page/layout level, not per-route.

## Route Reference

### `/api/agents`

| Method | Route | DB Ops | External | Returns |
|--------|-------|--------|----------|---------|
| GET | `/agents` | `agent.findMany()` | — | Agent[] |
| POST | `/agents` | `agent.create()` | — | Agent (201) |
| GET | `/agents/[id]` | `agent.findUnique()` + tasks (20) + messages (10) | — | Agent with relations |
| PUT | `/agents/[id]` | `agent.findUnique()` + `agent.update()` | — | Agent |
| DELETE | `/agents/[id]` | `task.updateMany(unassign)` + `agent.delete()` | — | 204 |
| POST | `/agents/[id]/chat` | `agent.findUnique()` + `conversation.create()` | — | Conversation + streamUrl hint (201) |
| GET | `/agents/messages` | `agentMessage.findMany()` | — | AgentMessage[] |
| POST | `/agents/messages` | `agentMessage.create()` | — | AgentMessage (201) |

### `/api/chat/conversations`

| Method | Route | DB Ops | External | Returns |
|--------|-------|--------|----------|---------|
| GET | `/chat/conversations` | `conversation.findMany()` (not archived, max 50) | — | Conversation[] |
| POST | `/chat/conversations` | `conversation.create()` | — | Conversation (201) |
| GET | `/chat/conversations/[id]` | `conversation.findUnique()` | — | Conversation |
| PATCH | `/chat/conversations/[id]` | `conversation.update()` | — | Conversation |
| DELETE | `/chat/conversations/[id]` | `conversation.update({ archivedAt })` | — | 204 |
| GET | `/chat/conversations/[id]/messages` | `message.findMany()` | — | Message[] |
| POST | `/chat/conversations/[id]/stream` | message.findMany (history) + message.create (×2) + claudeInvocation.create | Claude/Ollama/Gemini API | **SSE stream** |

#### `/api/chat/conversations/[id]/stream` Detail

```
POST → reads conversation.metadata to determine mode:

metadata.agentChat is set
  └─ streamAgentChat(agent, history, prompt)
       └─ lib/claude.ts → Claude Code SDK or Ollama depending on agent.llm

metadata.ollamaModel set
  └─ streamOllamaChat(model, history, prompt)
       └─ fetch(ollamaBaseUrl/api/chat)

metadata.geminiModel set
  └─ streamGeminiChat(model, history, prompt)
       └─ fetch(googleapis.com/generativelanguage...)

default
  └─ streamClaudeResponse(history, prompt, metadata)
       └─ @anthropic-ai/claude-code .query()

All modes:
  → createSSEStream()  (lib/sse.ts)
  → yield chunks as SSE events: { type: 'text'|'tool_call'|'tool_result'|'done'|'error' }
  → prisma.message.create (user prompt + assistant response)
  → prisma.claudeInvocation.create (stats)
```

### `/api/tasks`

| Method | Route | DB Ops | External | Returns |
|--------|-------|--------|----------|---------|
| GET | `/tasks` | `task.findMany()` with agent + feature includes; `?kind=task` (default) or `bug` | — | Task[] |
| POST | `/tasks` | `task.create()` | — | Task (201) |
| GET | `/tasks/[id]` | `task.findUnique()` + agent + feature + events | — | Task with relations |
| PUT | `/tasks/[id]` | `task.update()` | — | Task |
| DELETE | `/tasks/[id]` | `task.delete()` | — | 204 |

### `/api/features` and `/api/epics`

| Method | Route | DB Ops | External | Returns |
|--------|-------|--------|----------|---------|
| GET | `/features` | `feature.findMany()` with epic + task count | — | Feature[] |
| POST | `/features` | `feature.create()` | — | Feature (201) |
| GET/PUT/DELETE | `/features/[id]` | standard CRUD | — | Feature |
| POST | `/features/[id]/generate-tasks` | `feature.findUnique()` + `task.create()` (bulk) | Claude Code SDK | Task[] (201) |
| GET | `/epics` | `epic.findMany()` nested features + task counts | — | Epic[] |
| POST | `/epics` | `epic.create()` | — | Epic (201) |
| GET/PUT/DELETE | `/epics/[id]` | standard CRUD | — | Epic |

### `/api/k8s`

| Method | Route | DB Ops | External / Lib | Returns |
|--------|-------|--------|----------------|---------|
| GET | `/k8s/nodes` | — | `lib/k8s.ts getCache().nodes` | CachedNode[] |
| GET | `/k8s/pods` | — | `lib/k8s.ts getCache().pods` | CachedPod[] |
| GET | `/k8s/stream` | — | `lib/k8s.ts startWatchers() + addSseClient()` | **SSE stream** (pod/node events) |

#### `/api/k8s/stream` Detail

```
GET → long-lived SSE connection
  ├─ startWatchers()     ← starts K8s Watch on pods + nodes (if not already running)
  ├─ addSseClient(res)   ← registers this response to receive broadcasts
  ├─ sends 'init' event with current cache snapshot
  ├─ as K8s Watch events arrive → broadcast(event, data) to all SSE clients
  └─ on client disconnect → removeSseClient(res)

lib/k8s.ts internal state:
  cache: { pods: CachedPod[], nodes: CachedNode[], lastUpdated: Date }
  sseClients: Set<Response>
  watchers auto-reconnect every 5s on failure
```

### `/api/environments`

| Method | Route | DB Ops | External | Returns |
|--------|-------|--------|----------|---------|
| GET | `/environments` | `environment.findMany()`, + `securityEvent.findMany()` (open `dco.integration.down` gateway events of error envs) | — | Environment[] with `outageReason` |
| POST | `/environments` | `environment.create()` | — | Environment (201) |
| GET/PUT/DELETE | `/environments/[id]` | standard CRUD, + `securityEvent.findMany()` on GET/PUT (open `dco.integration.down` gateway event when in error) | — | Environment (GET/PUT with `outageReason`) |
| POST | `/environments/[id]/join-token` | `environmentJoinToken.create()` | — | Token |
| POST | `/environments/[id]/bootstrap` | various creates | gateway bootstrap calls | Bootstrap result |
| GET | `/environments/[id]/infrastructure` | `environment.findUnique()`, `environmentSourceHealth.findUnique()` (`gateway_inbound`, only when the gateway call fails to connect) | gateway `kubectl_get` nodes + `nodes.metrics.k8s.io`, `kubectl_get_pods` | `{ nodes, pods, metrics, metricsError? }`; 502 `{ error }` (gateway answered with an error), or 502 `{ error, detail, diagnosis: { failureClass, errorCode } }` when ORION could not connect or timed out (class, target, last success, heartbeat age) |
| POST | `/environments/[id]/metrics-server` | `environment.findUnique()` | gateway `kubectl_apply_manifest` (falls back to stored kubeconfig) | MetricsServerResult (502 on error) |

### `/api/cost`
GET `/cost/summary?period=month|last-month|7d|30d|90d` (default `month`): one `agentTokenUsage.findMany()`, one `externalModel.findMany()`; returns `{ total, days, models, who, pricesMissing, period }`, days in UTC; a non-admin gets no role or budgets of another user's agent; 401.

### `/api/admin`

| Method | Route | DB Ops | Notes |
|--------|-------|--------|-------|
| GET | `/admin/users` | `user.findMany()` | |
| POST | `/admin/users` | `user.create()` with bcryptjs hash | |
| PUT/DELETE | `/admin/users/[id]` | `user.update/delete()` | |
| GET | `/admin/settings` | `systemSetting.findMany()` | |
| PUT | `/admin/settings` | `systemSetting.upsert()` | |
| GET | `/admin/registry-settings` | `listSettings()`: `systemSetting.findUnique()` / `securityConfig.findFirst()` per registry setting | `{ settings }` with value, default, `edited`, `missing`, `invalid` |
| PATCH | `/admin/registry-settings` | `changeSetting()` / `resetSetting()`: validated write (`systemSetting.upsert()` / `securityConfig` update), Redis revision `incr`, `AuditLog` `discord.setting.change` / `dco.setting.change` / `notes.setting.change` (notes.graph.*) / `factory.setting.change` (factory.*) | `{ key, value }` or `{ key, reset: true }`; 400 invalid or unknown key, 401 not an admin, 403 MFA not verified |
| GET/PUT | `/admin/system-prompts/[key]` | `systemPrompt.upsert()` | |
| GET | `/admin/audit-log` | `auditLog.findMany()` | |
| GET | `/admin/factory-measures?days&repo&kind&profile` | `loadFactoryRows()`; `dispatcherCursor.findUnique()`, `factoryTask.aggregate/count()`; `AuditLog` `factory.logs.measures.read` | Signed-in admin, MFA verified. `days` 1–365 (default `factory.learning.compareDays`); `kind`: spec, plan, tasks, slice, bug fix, other; an empty `profile=` selects the groups whose `profile` is null. `{ recording: {on, offBecause: null \| 'no dispatcher connection' \| 'setting off'}, records: {since, lastSyncAt, notFullyRecorded}, period: {days, from, to}, minTasks, measures }`; on = both variables set and the setting on, not that the sync succeeds (an old or null `lastSyncAt` shows that); `lastSyncAt` = when a page of the task list was last stored, also an empty one; `since` = creation time of the oldest stored task (else when it was first seen); `notFullyRecorded` = tasks not read yet, to be read again, without their own record or with a gate not read; transcripts are not counted; `records`: over all tasks, whatever the filters; `measures` is `[]` when no task fits, also while recording is off (stored records are still measured); each `{ repo, kind, profile, tasks: {merged, waiting, done, stuck, failed, closed, superseded, unknown}, pullRequests: {merged, waiting, unknown}, firstPass, rounds, costPerMergedPr, hoursPerMergedPr, neverMerged }`; `firstPass` is `{ result, percent?, passed, of, noData, unknown }`, `rounds`, `costPerMergedPr` and `hoursPerMergedPr` are `{ result, median?, of, noData }`, `neverMerged` is `{ result, usd?, of, noData }`; `result`: `ok`, `no data` (only when `noData` > 0) or `none` (nothing to measure) for every figure; `too few` for all but `neverMerged`; `unknown` for `firstPass` and, with a merge not known, the three pull request figures; `waiting for merge` for `costPerMergedPr` and `hoursPerMergedPr`; `partial` for `neverMerged` (some costs are missing: `usd` is at least this much). `percent`, `median` only when `ok`, `usd` only when `ok` or `partial`; `of` counts tasks (`firstPass`, `rounds`) or pull requests, or tasks without one (the other three); 400, 401, 403 |

### `/api/needs-you`

| Method | Route | DB Ops | External | Returns |
|--------|-------|--------|----------|---------|
| GET | `/needs-you` (any logged-in user; `lib/needs-you`: `actionAudit`, `containmentRequest`, `task`, `spec`, `mcpTool`, `toolApprovalRequest` `.findMany`) | — | — | `{ items, total, failed }`: what waits for a person. Each item `{ id, kind, title, detail, since, href }`; title ≤120 and detail ≤200 characters. Security first, then oldest first; at most 50 items, `total` counts all. Kinds: `security` (pending actions of tier `approve` or `escalate` and containment requests that are pending or whose run was interrupted, in all environments; an interrupted one says so in `detail`, without its result), `factory`, `tool`, `tool_request` (not the caller's own): admin (MFA verified) only, and an admin whose MFA is not verified gets those four in `failed`; `plan`, `limit` (paused tasks): admins all, other users their own or ownerless ones assigned to them, read-only users none. A source that fails is named in `failed` and left out of `items` and `total`; 401 |

### `/api/specs` (admin; the POSTs only record: stage, `Spec.status` and the `factory.stage.approve` / `factory.stage.request_changes` audit in one transaction)
| Method | Route | External | Returns |
|--------|-------|----------|---------|
| GET | `/specs` (`spec.findMany` with stages and slices; all open specs, i.e. not done, superseded or abandoned) | — | `{ specs, total }`, at most 100 specs, those waiting for the owner first, then newest spec, stage or slice change first; each `{ id, ref, title, repo, status, stages: {spec, plan, tasks}, runningStage, slices: {merged, running, total}, spendUsd, prLinks: [{from, url}], waitingForOwner: null \| {kind, stage?, url?} }` (`url`, when one is stored: for `merge` the pull request to merge, for `approve` the stage's pull request or else the docs one, none when the stage is stale (its files changed, or changes were requested to an earlier stage, so that pull request may show the old text), for `blocked` that of the first blocked slice); a row is running when its state is `running` and its `gateState` is null or `running`; `runningStage`: the first of `spec`, `plan`, `tasks` that is running, else null; `slices.running` counts running slices; `slices.total` leaves out skipped slices; `spendUsd` is null when no stage or slice has a numeric `cost_usd`; `total`: all open specs, also beyond the 100; a stage is null when it has no row; kind: `approve` (with `stage`), `blocked` or `merge`; `answer_questions` is not returned yet: open questions are only in git, so such a spec shows `approve` and the approve POST answers 409 (its questions are answered through request-changes); `owner_merges` is not stored, so a PR the dispatcher will merge itself also shows as `merge` until it is merged; 401, 403 |
| GET | `/specs/[id]` (`spec.findUnique` with stages and slices, never `pendingComment`; `spec.findMany` of earlier specs for a duplicate number) | git fetch (read-only deploy key, as approve; mints or replaces the deploy key if needed) | `{ id, ref, title, repo, status, source, blockedReason, waitingForOwner, stages: {spec, plan, tasks}, slices: [{key, title, state, running, dependsOn, prUrl, spendUsd}], spendUsd, capUsd, documents, documentsError }`; `waitingForOwner`: as in `/specs`, from the rows only (with open `questions` it still says `approve`, so the page must ask for the answers first), except that an `approve` names `documents.stage` (no `url`) when that stage changed since its approval; a stage is null or `{ state, running, approvedAt, pending, prUrl, spendUsd }`; `running`: as in `/specs`; `pending`: a change request or answers not sent yet; `capUsd`: `factory.usage.perSpecUsd`; `blockedReason`: null unless `waitingForOwner` is `blocked` and the rows or git show why; `documents`: null or `{ stage, changed, files: [{path, sha, content, problem}], questions, errors }`: the first stage still to be approved, skipped but still waiting for a person, or changed since its approval (else `tasks`), `changed`: it was approved and its files differ since (not for `tasks` once a slice was sent, since its ticks change that file), every bound file with the sha approve accepts, `problem` `missing` (no sha) or `not_shown` (the sha is listed but no text: over the reader's size limits, past 100 files, or not a readable regular file) or null, `questions` = `parseClarifications` markers of `spec.md` (null if unreadable; to answer them send each distinct question once, at most 10 per request), `errors`: why the parser refuses the stage's file, else `[]`; untrusted repo text, as plain strings; `documentsError`: why `documents` is null (still 200), also after 15 s without an answer from git; both null: nothing has been written yet; 401, 403, 404 |
| POST | `/specs/[id]/stages/[stage]/approve` `{ shas: {"specs/<dir>/<file>": blobSha}, uiChange? }` (`shas`: every bound file of the stage (docs/design/spec-driven-factory.md §3.4); `uiChange`: boolean, required for the spec stage, ignored otherwise) | git fetch (read-only deploy key) | `{ ok, status }`; 400, 401, 403, 404, 409, 503 |
| POST | `/specs/[id]/stages/[stage]/request-changes` `{ comment }` (1–4000 characters) or, spec stage only, `{ answers: [{ question, answer }] }` (1–10, each question exactly as `parseClarifications` returns it for an open marker of `spec.md` (whitespace collapsed); answering only some of them is allowed; ≤500 / ≤1000 characters). Records `pendingAction`, sends nothing | git fetch (answers only) | `{ ok, status }`; 400, 401, 403, 404, 409, 503 |

### `/api/health`

```
GET /health
  ├─ prisma.$queryRaw('SELECT 1')         → db: true/false
  ├─ k8s.coreApi.listNamespace()          → k8s: true/false
  ├─ readFileSync('/claude-creds/.claude') → claude: true/false
  ├─ fetch(ollamaUrl/api/tags)            → ollama: true/false
  └─ for each ExternalModel (enabled):
       fetch(model.baseUrl/health or /api/tags) → externalModels[ext:id]: bool

Returns: { k8s, db, claude, ollama, externalModels: {} }
Status: 200 if k8s && db, else 503
```

### `/api/auth/[...nextauth]`

```
Handled by NextAuth.js using authOptions from lib/auth.ts
  ├─ GET  /api/auth/session   → current session
  ├─ POST /api/auth/signin    → CredentialsProvider.authorize()
  ├─ GET  /api/auth/signout   → clear session cookie
  └─ GET  /api/auth/csrf      → CSRF token
```

## Shared Lib Dependencies

```
lib/sse.ts
  └─ createSSEStream(res) → sets SSE headers, returns { send(event, data), close() }
  └─ Used by: /api/chat/conversations/[id]/stream, /api/k8s/stream

lib/claude.ts
  ├─ streamClaudeResponse(history, prompt, metadata)
  ├─ streamAgentChat(agent, history, prompt)
  ├─ streamOllamaChat(model, history, prompt)
  ├─ streamGeminiChat(model, history, prompt)
  └─ maybeGetSummarizedHistory(conversation) → summary string or full history
       └─ generateSummary() via Ollama (free) or Claude (fallback)

lib/k8s.ts
  ├─ startWatchers()       → start K8s Watch connections
  ├─ getCache()            → { pods, nodes, lastUpdated }
  ├─ addSseClient(res)
  └─ removeSseClient(res)
```

## Adding a New Route

1. Create `src/app/api/<resource>/route.ts`
2. Export named functions: `GET`, `POST`, `PUT`, `PATCH`, `DELETE`
3. For DB access: import `prisma` from `@/lib/db`
4. For auth: import `getCurrentUser` or `requireAdmin` from `@/lib/auth`
5. For SSE: import `createSSEStream` from `@/lib/sse`
6. Return `NextResponse.json(data, { status: 200 })` or `new Response(stream)`
