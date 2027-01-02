# Design: factory monitoring and complete logs

Status: **approved for ingesting everything of the coding agents** (task brief, output, full transcripts, attempts, gate rounds, findings, costs) and for learning from it (§13), revision 2 · 2027-01-01 · docs only. Owner, 2027-01-01: "I want the prompts and outputs to be ingested, and that way the AI can learn what is working and what isn't working". **Not decided:** interactive Claude Code sessions (§10). Slices marked **done** in §11 are on `main`.

Builds on `spec-driven-factory.md`, `factory-build-deploy.md`, `dispatcher-in-orion.md` and the event ingester (`DispatcherEvent`, `DispatcherCursor`, `DispatcherGap`; on `main`). Goal (owner): a factory in Orion that can monitor the agent dispatcher and keep complete logs of all coding work.

**Not verified:** the dispatcher is another repo and was not read. What it serves and keeps comes from the task brief; the response shapes, what it has already pruned, whether gate reviews leave transcripts, and whether it keeps build logs must be checked by whoever builds §2.

**Do first; data is being lost meanwhile:**
1. The event ingester is on `main` (E1a); it runs only where `DISPATCHER_EVENTS_URL` and `_TOKEN` are set. The dispatcher deletes events after 30 days.
2. On each machine used for interactive Claude Code, raise `cleanupPeriodDays`. Local transcripts are deleted after 30 days by default.

## 1. What "complete logs" includes

"Today" means the dispatcher's existing read API with the observer token, or Orion's git provider client. N1–N5 are the new dispatcher endpoints of §2.

| Item | Can Orion get it today? | Orion keeps it in |
|---|---|---|
| Events | **Yes**, `/api/v1/events`, last 30 days only | `DispatcherEvent` (written today, scrubbed) |
| Task: state, summary, PR, gate state, usage | **Yes** by id (`/tasks/<id>`). **Partly** for finding ids: from events, and the newest 100 tasks. Complete listing: **N1** | `FactoryTask` |
| Live output | **Yes**, last 500 lines (`/tasks/<id>/log`); not a transcript | `FactoryTask.logTail` |
| Gate rounds and findings | **No** (only current state and round): **N2** | `FactoryGateRound`, `FactoryFinding` |
| Task brief, attempts, per-attempt model and cost | **No**: **N3** | `FactoryAttempt` |
| Full transcripts (build, fix, review) | **No**: **N3** (manifest) and **N4** (bytes) | `FactoryTranscript` + object store |
| Daily usage | **Yes**, `/api/v1/usage`, at most 90 days; the cap is `max_usd_per_day` from `/api/v1/requests` (`DISPATCHER_REQUESTS_*`) | `FactoryUsageDay` |
| Runners | **Yes**, `/api/v1/runners`, current state only | latest snapshot |
| Builds: result, digests | **Partly**: result and digests of each build an image event names (`/api/v1/builds/<id>`, done). A full list and build logs: **N5** | `FactoryBuild` (written today); logs in `FactoryBuildLog` + object store |
| PRs, reviews, merges, CI statuses, direct pushes | **Yes**, from the git provider, no dispatcher change (list methods: done for Gitea and GitHub, not GitLab). Repos: every repo seen in a dispatcher task or event, plus `FactoryRepo` rows. A direct push is a default-branch commit that belongs to no PR | `FactoryChange` |
| Specs, approvals, slices | Already Orion's (`Spec*`); joined by `taskId` and by every task id in the row's `usage` | existing |

The tables of L3a and L3b exist on `main`. The task sync writes `FactoryTask`, `FactoryAttempt` and `FactoryTranscript` (rows; the archive job stores their objects), `FactoryGateRound` and `FactoryFinding`; nothing writes `FactoryBuildLog`, `FactoryTaskUsage` and `FactoryUsageDay` yet. `DispatcherEvent` (with its cursor and gaps) and `FactoryBuild` are written too.

Each `FactoryTask` records, per item, `captured`, `truncated`, `pending`, `too large`, `not kept`, `failed`, `purged`, `off` (capture disabled), `lost`, `not available` or `approximate` (only for `finishedAt`), so "complete" is something the screen shows rather than assumes. Deploy history is out of scope here.

## 2. New dispatcher endpoints (repo `talos-cluster`)

All are read-only `GET`, Bearer auth, additive, JSON unless noted: `401` bad token, `404` unknown id, `429`/`503` with `Retry-After`. Cursors are opaque strings. As with events, a cursor names its stream; if the stream changed or the cursor is unknown, the answer has `reset: true`, and Orion starts again from the empty cursor (rows are keyed by id and purged items are skipped, so this is safe) and records it in capture health. Times are ISO 8601. An unknown id answers `404` with `{"error":"unknown_id"}`; any other `404` means the endpoint does not exist yet, so Orion shows `not available` and tries again daily. For N1, an old dispatcher omits `next`.

| # | Endpoint | Token | Returns |
|---|---|---|---|
| N1 | `/api/v1/tasks?cursor=<c>&limit=1..100` (without `cursor`: unchanged) | observer | `{ next, more, reset?, tasks: [{ id, ref, repo, branch, profile, state, pr_url, created_at, updated_at, finished_at }] }`, ascending by an update sequence. An empty cursor starts at the oldest task, so one call serves backfill and following changes. A task appears again whenever its state, PR, gate round, findings, attempts or transcripts change |
| N2 | `/api/v1/tasks/<id>/gate` | observer | `{ rounds: [{ round, at, head_sha, verdict, model, report?, findings: [{ id, severity, file?, line?, title, body, status: open\|fixed\|disputed }] }] }`. If only free text is stored, `findings` is empty and `report` holds it |
| N3 | `/api/v1/tasks/<id>/attempts` | observer | `{ brief, attempts: [{ n, kind: build\|fix\|review, round?, runner, model, started_at, ended_at, outcome, usage, transcripts: [{ id, bytes, gz_bytes, sha256, complete }] }] }`; `usage` has the fields of today's task usage; `sha256` is of the stored gzip bytes |
| N4 | `/api/v1/transcripts/<transcript_id>` | **archive** (new) | the stored gzip bytes, `ETag` = sha256, `Range` supported; `410` if the file is gone. The id is looked up in the dispatcher's index, never used as a path |
| N5 | `/api/v1/builds?cursor=<c>&limit=1..200` and `/api/v1/builds/<id>/log` | observer | `{ next, more, reset?, builds: [{ id, seq, repo, sha, task_id?, state, images: [{ service, name, digest }], created_at, finished_at }] }`; the log is gzip text. Check first what the builder keeps; a log never stored cannot be served. Ascending by an update sequence; a changed build appears again; `seq`, set at creation, is the creation-order tie-break `FactoryBuild` needs |

**As served (2027-01-02), where N1–N3 differ from the table above.** N1 tasks also have `summary`, `error`, `role`, `origin_task`, `gate_state` and `gate_round`. N2 can have several entries per round, each with a `kind` and `task_id`; findings have no status, and their ids count from 1 within an entry. N3 attempts also have `id`, `substrate` and `state`, but no `round` (`FactoryAttempt.round` stays null). `usage` can have `models` and `truncated` (kept as `FactoryAttempt.usageModels` and `usageTruncated`). A transcript has no uncompressed size but a `truncated` flag (`FactoryTranscript.truncated`). N2 entries have `high`, `medium` and `low` counts, and neither `head_sha` nor `report`. N2 also answers the gate's `state` and an optional `note`; the note has no column yet and is not kept. N1 sends a task again only when its state, attempts or gate change; the table also promises PR, findings and transcripts. N1 has no usage, so `FactoryTask.costUsd` and its token columns stay null; the cost of a task is the sum over its `FactoryAttempt` rows. The task sync (`jobs/factory-tasks.ts`) reads N1, N3 and, for a task with a `gate_state`, N2.

The **archive token** is separate because transcripts hold far more than the observer reads today. It goes to `orion-worker` only, requires `https`, and is revocable alone. Set as `DISPATCHER_ARCHIVE_TOKEN` on `orion-worker`; with an `http` `DISPATCHER_EVENTS_URL` the archive stays off and capture health says why. These endpoints are temporary: the port in `dispatcher-in-orion.md` §6 will write the same tables directly. Its P8 (retiring the Python service) must wait until every transcript file is imported, or is listed as too large and moved to the archive of §12 question 1.

## 3. Storage, size and retention

**Postgres** holds rows (the tables of §1). **The object store** (the existing S3-compatible one, a new bucket `orion-factory-logs`) holds transcripts and build logs as gzip, encrypted before upload. The bucket is versioned, with three keys: the worker's (put and get), the web container's (get only) and a purge key (delete, old versions included) used only by the purge, retention, re-scrub and reconcile jobs. The put/get and purge keys are set on `orion-worker` only and the get-only key on the web container, each in its own variables, not in the shared `x-orion-env` block. The session upload API runs in the web container, so it never writes to the bucket: it scrubs the part, encrypts it with its data key and holds the ciphertext in `FactorySessionPart` (size-capped, status `pending`); a worker job moves it to the bucket and then clears the held bytes. The audit-export S3 credentials both containers share must be a user limited to the audit bucket, never the MinIO root. Re-scrub writes a new object, verifies it, then deletes every version of the old one. Each object is encrypted with its own random data key (AES-256-GCM on raw bytes, no base64). An object is nonce (12 bytes), ciphertext, tag (16 bytes); its key is `sha256(id)/<32 random hex digits>`; the id is bound as associated data, so an object can only be read under the id it was stored with. The id is the kind and the row's id: `transcript:<id>`, `build:<buildId>`, `session-part:<id>`. The data key is stored in the object's database row (`FactoryTranscript`, `FactoryBuildLog` or `FactorySessionPart`), wrapped with `ORION_ENCRYPTION_KEY`, and the rotation route re-wraps it. Losing `ORION_ENCRYPTION_KEY` loses the archive, so it is backed up apart from the bucket. `FactoryTranscript` holds object key, sizes, the source sha256, the stored sha256, redaction count and status. Not Loki: it is a search tool with its own retention, not the record.

Only `orion-worker` talks to the dispatcher, so the web container still holds no dispatcher token. It reads from Postgres and the bucket. Jobs are idempotent: rows are keyed by dispatcher ids, a transcript is fetched once per sha256, and only when `complete` is true or its attempt has ended.

**Size per year.** Assumptions (guesses; measure after the first month): 30 dispatcher tasks a day (11,000 a year); 50 events a task at 2 KB with indexes; 100 KB of task, attempt, finding and log-tail rows per task; 10 MB of raw transcript per task, compressing 5:1; 20 builds a day with 200 KB of compressed log; 10 interactive sessions a day at 2 MB compressed.

| Data | Per year |
|---|---|
| Postgres: events | 1.1 GB |
| Postgres: everything else | 1.2 GB |
| Objects: dispatcher transcripts | 22 GB |
| Objects: build logs | 1.5 GB |
| Objects: interactive sessions (if captured, §10) | 7 GB |

About 2.3 GB of database and 31 GB of objects. If transcripts, dispatcher and interactive, were five times larger, objects would be about 150 GB a year.

**Retention: keep forever** (every retention setting defaults to 0 = never delete). No existing purge job may touch these tables.

**Backups** (changed by L1, done). Where `mc` is installed, `deploy/backup.sh` mirrors MinIO into a new timestamped directory on every run and never prunes those copies; a 30 GB bucket would add 30 GB a night. So it leaves the log bucket out of that mirror and syncs it into one directory without deletions, and `restore.sh` restores that directory too. The directory is `factory-logs` in the backup directory; the deletion list is the object `deletions.jsonl` in the bucket, one JSON object per line with `reason` and, unless there was never an object, `key` (`deploy/factory-logs-lib.sh`). The one exception to "without deletions": the purge, retention, re-scrub and reconcile jobs list in the bucket each key they deleted (keys are never reused), with the source id (transcript, build, session part, or the task, attempt, gate round, finding or event whose text was purged) and the reason (purge, retention, re-scrub or unreferenced; an unreferenced object has no source id), and the next `backup.sh` run removes those copies. A re-scrub entry also holds the replacement object's key, sizes, stored sha256, redaction count and wrapped data key. `restore.sh` skips keys on the deletion list. A reconcile step (L9d) then marks each row whose object is missing: `purged` if its source id is listed with reason purge or retention, whatever the dispatcher still has; otherwise, if the missing key is listed with reason re-scrub, the row is pointed at the replacement named there (following later re-scrubs) when that object exists; otherwise `pending` if the dispatcher still has it, else `lost`. It also purges again the text of every row listed with reason purge. The archive jobs never fetch a source id listed with reason purge or retention. A session part that still holds its bytes in Postgres stays `pending`, unless it is listed with reason purge or retention: then the bytes are cleared and it is marked `purged`. A part deleted by purge or retention before it reached the bucket is listed by source id without a key, and the job that moves parts skips listed ids. The reconcile step also reports objects that no row refers to. It deletes them only after 31 days without a row, when no daily dump that could hold their data key is left, or when an admin confirms. Database dumps grow with the tables; watch the backup directory (daily dumps for 30 days, plus up to 10 pre-deploy dumps).

## 4. Backfill, and what is already lost

| Data | Backfill | Lost |
|---|---|---|
| Events | the first run reads everything the dispatcher still has | anything older than 30 days at that first run, for good |
| Task records | N1 from the start (before N1: ids from events + newest 100) | whatever the dispatcher itself deleted (unknown) |
| Transcripts, findings | N3/N4/N2 for every task it still has; "kept indefinitely" for transcripts | nothing known; verify counts against the files on disk |
| Daily usage | one call for 90 days | older daily totals; per-attempt usage from N3 partly recovers them |
| PRs, merges, pushes | full history from the git provider | deleted branches' unmerged commits |
| Builds | events (30 days), then N5 | older results and any log not stored |
| Interactive sessions | files still on disk | older than the cleanup period; wiped disposable desktops |

Backfill is a resumable job with a rate setting, newest first for transcripts, so it never starves live capture. Every hole is a row: `DispatcherGap` for events, the per-item status for tasks.

## 5. Monitoring

The worker keeps the current picture: open tasks (state, age, gate round, a log tail refreshed every `tailSeconds`, the last tail kept), runners, usage in the last 24 hours against the dispatcher's cap, and capture health (last successful read per source, event gaps, transcript backlog, store size). The cap comes from the requests overview (`max_usd_per_day`, needs `DISPATCHER_REQUESTS_*`) and is compared with `usd_last_24h` from the same overview, not with the day total of `/api/v1/usage`. Without it, the screen shows the current day total from `/api/v1/usage` instead, labelled as a day total and without a cap, the spend alert is off, and the screen says so. Alerts go through Orion's existing notification channels, once per condition until it clears:

- no successful event or task read for `silentMinutes` (an empty answer is a success), or a new event gap;
- a task running too long, `stuck` or failed, or in its last allowed gate round (`factory.gate.maxRounds`) without approval;
- queued tasks and no live runner;
- spend in the last 24 hours (`usd_last_24h`) over the set share of the cap;
- a build failed; a transcript not archived within `archiveHours`; the store over its warning size.

L12 adds a `factory_alert` event type to `notify()` and to the channel form. Existing channels are not subscribed to it, so capture health shows "no channel receives factory alerts" until one is.

A `factory-logs` entry on the Source Health panel shows not configured, healthy, stale or down. L12 excludes it from the security stale check and from self-diagnosis (`staleSources` in `jobs/self-diagnosis-sources.ts`, which would file a high-severity Bug and could send the dispatcher its own outage to fix), and alerts on it itself. It is separate from the existing `dispatcher_reach` check, which probes the requests API. These are operational alerts only. Security detection stays with the outside checker of `dispatcher-in-orion.md` C6: **these logs are not evidence**, because a compromised Orion can alter them. The hashes catch corruption, not an attacker.

**Cost accounting.** Every dispatcher attempt's tokens must reach `AgentTokenUsage` exactly once. One shared helper becomes the only writer for dispatcher work, with one stored baseline per task id, seeded from `Bug.fixUsage` and `SpecStage`/`SpecSlice.usage`. The baseline is a `FactoryTaskUsage` row (task id, token totals recorded so far), locked and updated in the same transaction as the `AgentTokenUsage` row. Per-attempt data only splits the growth since that baseline; the sum recorded for a task never exceeds its total. `FactoryTaskUsage` rows are never deleted by `logs.retentionDays.records` (they hold only an id and numbers). The task sync calls it (per attempt with N3, otherwise from the task's usage total). Self-improvement and `spec-sync` (SK-W6) call the same helper, so usage is still recorded when the task sync is off or not configured, and never twice. Rows carry the attempt's end time (`recordTokenUsage` gains an optional date) and go under a dedicated system agent without a token budget, not Alpha; interactive sessions go under a second one. `cost_usd` is a subscription estimate, and is labelled so. Until L7, `jobs/self-improvement.ts` and `jobs/spec-sync-dispatcher.ts` record it under Alpha, with the growth computed by `lib/dispatcher-usage.ts` against baselines on the Bug and spec rows.

## 6. Secrets and untrusted agent text

Agents read files and environments, so any log may hold a secret, and everything in it was written or influenced by an agent.

- **Scrub before storing**, in one function used by every ingest path (events, task text, findings, tails, build logs, transcripts, sessions): private key blocks, known token formats, `Authorization` headers, credentials in URLs, secret-named `key=value` pairs, and Orion's own secret values. This is `scrubSecrets` in `lib/redact.ts` (done): event ingest uses it for events and build errors, rows stored earlier were rewritten, and every later ingest path must call it. It does not read the extra prefixes of §9 yet (L4b).
- Scrubbing is best effort, so transcripts stay admin-only and encrypted anyway. A hit is counted, shown, and raises a "rotate this" alert that names the type and place, never the value.
- When patterns change, a job re-scrubs stored content. An admin can purge one record's content; the row and hash remain, and the purge is audited. No ingest path writes the content of an item that is marked `purged` or listed with reason purge (§3), also after a cursor reset or a restore. A purge of text held only in Postgres (task, attempt, gate round, finding, event) is written to the deletion list too, by source id. A purge also deletes the object's old versions and its copy in the backup directory (§3); copies in database dumps go when those expire. A purged record is also dropped from lessons' evidence (§13).
- Orion stores only the scrubbed copy. The dispatcher's originals are §12 question 1.
- **Untrusted text** is shown as escaped plain text (no HTML, no images, no clickable links from content). Raw records are never put in an agent's prompt, and are excluded from notes, embeddings, dream synthesis and knowledge graph. No agent or MCP tool reads these tables. One worker job reads them with a model that has no tools, and only lesson text the owner approved reaches an agent (§13).
- Input is bounded: size caps before and after decompression, line-by-line parsing, a bad line is kept as text. Fixtures and docs use synthetic data only; real logs never enter this public repo.

## 7. Who may see it

**Admins only**, through a signed-in session: not API keys, gateway tokens or agents. A setting can open the summary screens (task list, costs, builds, PRs) to the `user` role. Transcripts, briefs, findings, log tails and event text are admin-only in code and no setting opens them. For `user`, task, change and build details open with those sections replaced by "admin only"; Now, Sessions, Measures, Lessons and transcripts stay admin-only. `readonly` sees nothing. Each transcript open, download or purge writes an audit row (`factory.logs.*`).

## 8. Screens (words only; a mock needs owner approval before any UI slice)

A "Factory" menu section. **Every table row opens a detail view.** Transcript, task, build and session details have a Purge content button for admins, with a confirmation that says it cannot be undone.

Every screen has these states: loading; empty ("no tasks yet"); not configured (names the missing variables, never their values); error with retry, keeping the last data; stale ("last read 25 minutes ago"); partial (what is missing and why, from the completeness status).

- **Now:** running and queued tasks, runners, spend in the last 24 hours (or the day total, §5), open alerts, capture health. A task row opens the task; a runner row opens the runner with its current and recent tasks; an alert opens what raised it; a health row opens that source with its last errors and gaps.
- **Tasks:** filters for repo, state, date, text. A row opens **task detail**: summary and brief, state timeline from events, attempts, gate rounds, spec and slice link, PR, builds, cost, and the completeness checklist. An event, attempt, round or finding row opens it in full.
- **Transcript:** reached from an attempt or session; a paged list of turns (prompt, reply, tool call, result), long content folded, search within, download of the scrubbed file. A turn opens in full.
- **Changes** (PRs, merges, direct pushes) and **Builds:** each row opens a detail view with its tasks, findings, digests or log, and a link to the git provider.
- **Costs:** by day, repo, model and kind of work. A row opens the tasks and attempts that make it up. Read from `FactoryAttempt`, `FactoryUsageDay` and, if sessions are captured, the usage stored on `FactorySession`, not `AgentTokenUsage`, which is purged after 400 days. A day with only a daily total says that per-task detail is not available.
- **Measures** and **Lessons** (§13), admin-only: a measure row opens the tasks it counts; a lesson row opens its text, evidence tasks, status and before/after.
- **Sessions** (if captured): interactive sessions by date, machine label and repo; a row opens the transcript.

## 9. Settings (group "Factory logs", admin UI, effective without restart)

In the settings registry with seeded defaults (SK-W5's handling of `factory.` keys is done), shown on the existing registry page (today labelled Discord & alerting); capture health links to it. URLs and tokens stay in the environment, never in settings.

Capture does not depend on `factory.enabled`. Turning `logs.enabled` off also stops the event ingester (done, L4), and the form warns that events older than 30 days are then lost.

| Key (all start `factory.`) | Default | Meaning |
|---|---|---|
| `logs.enabled` / `logs.transcripts.enabled` | true / true | capture; still idle until the variables are set |
| `logs.retentionDays.events` / `.records` / `.transcripts` / `.sessions` / `.buildLogs` | 0 | 0 = forever; 0–36500 |
| `logs.transcripts.maxMiB` | 100 | uncompressed; 1–1024. Larger is marked, not stored |
| `logs.syncSeconds` / `logs.backfill.perMinute` | 60 / 30 | task polling (15–3600); dispatcher requests per minute (1–600) |
| `logs.changes.syncMinutes` / `logs.pollMinutes` | 5 / 5 | 1–60; git provider / runners, usage, builds |
| `logs.redact.tokenPrefixes` | empty | extra token prefixes to scrub (never secrets themselves) |
| `logs.viewRole` | `admin` | `admin` or `user`, summary screens only |
| `logs.storeWarnGiB` | 100 | storage alert; 1–100000 |
| `logs.sessions.enabled` / `.repos` | false / empty | accept interactive uploads; repo allow-list |
| `monitor.tailSeconds` | 30 | 10–300 |
| `monitor.alerts.enabled` | true | master switch |
| `monitor.silentMinutes` / `.taskHours` / `.spendPct` | 10 / 4 / 80 | alert thresholds: 1–1440 / 1–168 / 1–100 |
| `monitor.archiveHours` | 24 | 1–168; alert on a transcript not archived |

The settings of the learning jobs are in §13.

## 10. Interactive Claude Code sessions: owner decision

**Open:** the owner has not decided. The approval above covers the coding agents only, and the learning of §13 does not read sessions.

| Option | How | For | Against |
|---|---|---|---|
| A. Hooks | a user-level `Stop`/`SessionEnd` hook sends the transcript | prompt | `SessionEnd` has a very short time budget; crashed sessions missed |
| B. **Uploader (proposed)** | a small script on a timer reads new lines of `~/.claude/projects/**/*.jsonl` (subagents included), scrubs, uploads | full transcripts, catches crashes, backfills what is on disk | one install per machine; depends on an undocumented file format |
| C. OpenTelemetry | Claude Code's exporter to a collector | official, good for tokens and cost | prompt and tool content are off by default; needs a collector; not a transcript |
| D. Git only | nothing new; PRs and commits are captured | no work, no privacy risk | no record of how the work was done |

B uploads only sessions whose working directory is a repo on the allow-list, because a personal machine holds unrelated and possibly confidential work. It uses a per-machine token that can only append sessions, revocable in the admin UI. Uploaded usage counts in token accounting, once per message id: Claude Code repeats a reply's usage on every line of that reply, and the lines can fall in two parts or files. A `FactorySessionUsage` row (message id, unique; session; token counts recorded so far) is updated in the same transaction as the `AgentTokenUsage` row and the `FactorySession` totals, and only the growth over it is recorded. These rows hold no content and are kept on purge and retention. Disposable desktops need a short timer. Nothing is installed by an agent; the owner installs it. A session is uploaded in numbered parts, each stored once, and shown as one transcript. A session can have several files (Claude Code writes each subagent's transcript to its own file), so each part names its file, and parts are numbered per file. Before each upload the script asks the API, for each file of the session, for the last consecutive part it has and the position in that file where it ends, and continues from there, so parts lost in a database restore are sent again while the file is still on disk. The API refuses a part that would leave a gap in its file. The deletion list (§3) names a session part by its session, file and range in that file; a part that overlaps a range listed with reason purge or retention is recorded as `purged` without its content and counts as present.

## 11. Slices (each under about 300 added lines, in order)

E1a is the event ingester, done. **Done** means on `main` on 2027-01-02. "Owner" marks paths only the owner merges, each in its own PR.

| # | Repo | Slice | After |
|---|---|---|---|
| L1 **done** | orion-web | `backup.sh` syncs the log bucket into one directory, leaves it out of the timestamped mirror and removes only listed deletions; `restore.sh` restores it (owner) | – |
| L2 **done** | orion-web | Scrubber; applied to event ingest; rewrite of stored events (owner: security) | E1a |
| L3a **done** | orion-web | Migration: `FactoryTask`, `FactoryTaskUsage`, `FactoryUsageDay`, `FactoryAttempt` (owner) | – |
| L3b **done** | orion-web | Migration: `FactoryGateRound`, `FactoryFinding`, `FactoryTranscript`, `FactoryBuildLog` (build id, object key, sizes, hashes, wrapped data key, status) (owner) | L3a |
| L3c | orion-web | Migration: `FactoryChange`, `FactoryRunner`, `FactoryAlert` (owner) | L3b |
| L4 **done** | orion-web | Settings group; the event ingester checks `logs.enabled`. Only the keys `logs.enabled`, `logs.transcripts.enabled`, `logs.syncSeconds`, `logs.pollMinutes`, `logs.backfill.perMinute` and `monitor.tailSeconds`; every other §9 key arrives with the slice that uses it | E1a |
| L4b | orion-web | The scrubber reads the extra prefixes, with their key `logs.redact.tokenPrefixes` (owner: security) | L2, L4 |
| L5a (records done; log tails open) | orion-web | Task sync from today's API: records and log tails; sets an approximate `finishedAt`, and adds that value to the schema comment | L2–L4 |
| L5b | orion-web | Runner snapshot and daily usage | L5a |
| D1 | talos-cluster | N1 | – |
| D2a / D2b | talos-cluster | N2 / N3 | D1 |
| L6a **done** | orion-web | Follow N1; backfill; completeness status | L5a, D1 |
| L6b **done** | orion-web | Gate findings and attempts (N2, N3) | L6a, D2a, D2b |
| L6c | orion-web | Migration: a column for the gate's `note` (owner); then the task sync stores it and reads captured gates again | L6b |
| L7 | orion-web | Token accounting through one shared helper and per-task baseline; seed the two system agents (dispatcher, interactive) | L3a, L6b |
| D3 | talos-cluster | N4 and the archive token (owner) | D2b |
| L8 (bucket, put and get keys, variables done; rest open) | orion-web | Bucket, keys and variables in the installer; audit-export credentials limited to their own bucket (owner). L8 also passes `ORION_ROTATION_TOKEN` to the web container only; until then the rotation route answers 503. Open: the purge key (before L9c), the audit-export account, and the token | L1 |
| L9a **done** | orion-web | Encrypted object store for logs: put, get, verify (`lib/factory-log-store.ts`); data-key re-wrap in the rotation route, in its own PR (owner: security) | L3b; L8 before it is used |
| L9b **done** | orion-web | Transcript archive job: fetch, verify, scrub, store | L6b, L8, L9a (with the re-wrap), D3 |
| L9c | orion-web | Deletion list; purge job (objects and Postgres text) and purge API with audit; ingest paths skip purged items (owner: security) | L9b |
| L9c2 | orion-web | Retention and re-scrub jobs, using the deletion list (owner: security) | L9c |
| L9d | orion-web | Reconcile after restore, including re-scrub replacements (owner: security) | L9c2 |
| L10a **done** | orion-web | Git provider list methods (PRs, reviews, statuses, commits) | – |
| L10b | orion-web | `FactoryChange` sync and backfill | L2–L4, L10a |
| E1b **done** | orion-web | `FactoryBuild` (already planned) | E1a |
| D4 | talos-cluster | N5 | – |
| L11 | orion-web | Build records and logs; adds build logs to retention, purge, re-scrub and reconcile | E1b, L9d, D4 |
| L12 | orion-web | Alerts, with the `factory_alert` event type in `notify()` and the channel form; source health | L5b; gate-round, build, and transcript/store alerts are added after L6b, L11 and L9b |
| L13a / L13b | orion-web | Admin read APIs with audit: tasks, live state, open alerts and capture health / transcripts (owner: security) | L5b, L6b, L12 / L9b |
| L13c | orion-web | Admin read APIs: changes, builds, costs | L5b, L7, L10b, L11 |
| L14a | orion-web | UI after an approved mock: Now | L13a, L12 |
| L14b1 | orion-web | UI after an approved mock: task list and detail | L13a |
| L14b2 | orion-web | UI after an approved mock: event, attempt, round and finding details; purge button on task detail | L14b1, L9c |
| L14c | orion-web | UI after an approved mock: transcript viewer with purge button | L13b, L9c |
| L14d | orion-web | UI: changes, builds, costs; purge button on build detail | L13c, L14b2 |
| L15a | orion-web | Migration: `FactorySession`, `FactorySessionPart`, `FactorySessionUsage`, `FactoryMachineToken`; the part's `wrappedKey` in `lib/encrypted-fields.ts` (owner), if B | L3b |
| L15 | orion-web | Machine tokens and the session upload API: reports the last stored part of each file and its end position, scrubs, encrypts and holds the parts in Postgres (owner: security), if B | L2, L4, L9a, L15a |
| L15b | orion-web | Worker job that moves session parts to the bucket and clears the held bytes; adds session parts to retention, purge, re-scrub and reconcile (owner: security), if B | L9d, L15 |
| L15c | orion-web | Session usage: read each stored part once, count each message id once through `FactorySessionUsage`, add the growth to `FactorySession` and record it in `AgentTokenUsage` under the interactive system agent, if B | L7, L15b |
| L16 | orion-web | Uploader script, continuing each file from the position the API reports, if B | L15b |
| L17 | orion-web | Session read API, Sessions screen with purge button, sessions in the Costs screen and machine-token admin UI after an approved mock, if B | L13b, L14d, L15c |

**The rotation route re-wraps the data keys** (done), in one transaction with the other values it covers; an unreadable value stops the whole rotation. The worker may wrap with the old key until it restarts, so after recreating web and worker with the new key the operator calls the route again with `previousKey` set to the old one (step 3 in the route's header). Keep the old key as long as any database dump made before step 3 succeeded exists; after restoring such a dump, run step 3 again with `previousKey`. The wrapped data keys in the deletion list's re-scrub entries are not re-wrapped: after L9d restores rows from entries older than a rotation, call the route again with `previousKey`, so keep the old key while such entries exist. **Still needed before any object is stored: the rest of L8** (the audit-export account and `ORION_ROTATION_TOKEN`; §11). L8 also passes `ORION_ROTATION_TOKEN` to the web container only; until then the rotation route answers 503. `FactoryBuildLog.wrappedKey` (L11) is already covered; L15a adds its `wrappedKey` column to `lib/encrypted-fields.ts`, which drives the route.

L8 sets the store's variables, all starting `FACTORY_LOGS_S3_`: `ENDPOINT`, `BUCKET` (default `orion-factory-logs`) and `REGION` on both containers, `ACCESS_KEY_ID` and `SECRET_ACCESS_KEY` (put and get) on `orion-worker`, `READ_ACCESS_KEY_ID` and `READ_SECRET_ACCESS_KEY` (get only) on the web container. `backup.sh` and `restore.sh` read `FACTORY_LOGS_S3_BUCKET` too, cover only the local MinIO, and warn when the endpoint is another store. Both keys also need `s3:ListBucket` on this bucket; without it AWS answers 403, not 404, for a missing object. The store applies `logs.transcripts.maxMiB` to the bytes it is handed (gzip); L9b also applies it to the uncompressed size.

**L9b as built** (`jobs/factory-transcripts.ts`): off until `DISPATCHER_ARCHIVE_TOKEN` is set (the installer passes it to `orion-worker` only, empty by default; leave it empty until the rest of L8 is done) and the store is configured. A row, and the task's `transcripts` item, ends as `captured`, `truncated`, `too large`, `not kept` (`410`, or `404` with `unknown_id`; any other `404` is not counted: that row stays pending and is asked for again in a day, and the run ends, so the next run asks another row) or `failed` (8 faults of that transcript, a broken-off download among them, waits doubling from 5 minutes, counted in memory); a purged one is never fetched, and a newly announced sha256 fetches a row again. A refused or busy dispatcher, a `408` or `5xx`, or a store or database error, is not a fault of the transcript: the archive pauses for up to 5 minutes, and the row it was working on stays pending and is asked for again in a day. It is unpacked and scrubbed in pieces; a line over 16 MiB makes it `too large`.

### Learning slices (§13; measures first, they need no transcripts)

| # | Repo | Slice | After |
|---|---|---|---|
| LS2 (`compareDays`, `minTasks` done) | orion-web | Learning settings and the `learning` system agent | L4 |
| M1 **done** | orion-web | Measures per repo, kind of work and profile, with the small-number rule: pure functions and tests | L5a, LS2 |
| M3 **done** | orion-web | Measures read API: its own admin route with audit (owner: security) | M1 |
| M4 | orion-web | UI after an approved mock: Measures | M3 |
| M2 | orion-web | Measures per model, retries from attempts, finding groups; added to the Measures API and screen (screen after an approved mock; owner: security) | M4, L6b |
| M2b | orion-web | Merge and time per pull request from `FactoryChange` | M1, L10b |
| LS1 | orion-web | Migration: `FactoryLesson`, `FactoryLessonEvidence`, `FactoryLessonUse`, `FactoryLessonRun` (owner) | L3b |
| LS3 | orion-web | Input builder: picks tasks, cuts excerpts, caps, scrubs | M1, L6b, L9b, LS2 |
| LS4 | orion-web | Claude sidecar: a one-shot run without an agent loads no MCP server, takes its prompt on stdin with a limit that fits the model's context (the 80,000 characters exist only because of the command line), and refuses a prompt or system text that is too long instead of cutting it, with tests (owner: deployment) | – |
| LS6b | orion-web | Purge, and reconcile for items listed with reason purge, drop lesson evidence; retention, and reconcile for reason retention, mark it expired (owner: security) | LS1, L9d |
| LS5 | orion-web | Lesson job: model call, output checks, run records, monthly limit, proposals; `num_ctx` for Ollama; no call without a context size, or when fewer than `minEvidence` tasks fit; tests for these, and that an instruction in a transcript yields nothing outside the fixed shape (owner: security) | LS1, LS3, LS6b |
| LS6a | orion-web | List, detail and last run, approve, edit, reject, switch off: APIs with audit (owner: security) | LS5 |
| LS10a | orion-web | UI after an approved mock: Lessons proposals and approval, and their count on the Overview | LS6a |
| D5 | talos-cluster | The reviewer does not get the lessons block, or gets it labelled as not being a review rule | – |
| LS7a | orion-web | Lessons in Orion's briefs and their use recorded; updates `spec-driven-factory.md` §3.7 and §7.3 | LS10a, D5 |
| LS7b1 | orion-web | Pull requests that add a lesson to a repo's agent instructions; test: a change to any other file is refused (owner: security) | LS10a |
| LS7b2 | orion-web | Tracks the merge; pull requests that remove a lesson (owner: security) | LS7b1 |
| LS8 | orion-web | Before/after comparison and removal proposals | M2, LS7a, LS7b2 |
| LS9 | orion-web | Comparison with the memory repo | LS5 |
| LS10b | orion-web | UI after an approved mock: before/after and removal proposals | LS8 |

## 12. Open questions, with proposed answers

1. **The dispatcher's unscrubbed originals, when it is retired?** Proposed: move them to an encrypted offline archive that Orion cannot read; do not delete.
2. **A separate archive token for transcripts?** Proposed: yes (§2).
3. **Build N1–N5 now, or wait for the port into Orion?** Proposed: now. The port has no date, and backfill needs them.
4. **Should non-admins see summaries?** Proposed: no; the setting exists if that changes.
5. **Should agents learn from the records?** **Decided (owner, 2027-01-01): yes**, through measures and owner-approved lessons (§13). Agents still get no tool that reads the records.
6. **Capture interactive sessions, and how?** Proposed: B, only for allow-listed factory repos.
7. **Do you need tamper-evident logs?** Proposed: no; rely on Gitea, Harbor and Argo CD, and C6. If yes, add object lock and an outside hash list.
8. **Keep everything forever, including transcripts?** Proposed: yes; revisit when the storage alert fires.
9. **Where do alerts go?** Proposed: Orion's existing notification channels; security alerts stay outside Orion.

## 13. Learning

Decided by the owner on 2027-01-01. Four steps: measure, propose lessons, approve, check. Everything here is admin-only (§7).

### Measures

Computed on read by plain code, without a model, per repo, kind of work, profile and model.

| Measure | From | Needs |
|---|---|---|
| Passes review the first time; rounds | `FactoryGateRound` entries (`round`, `kind`, `verdict`) with the task's `gateState` and `gateRound`; the higher round counts; where the gate is not captured (yet), `gateState` and `gateRound` alone, so a `changes` verdict without a later round is not seen | L5a |
| Retries | build attempts after the first; until N3 only `attemptCount`, shown as "runs" because it may count fixes and reviews | L5a, L6b |
| Tasks that ended stuck, failed, closed or superseded, each shown apart | `gateState`, else `state` | L5a |
| Cost per merged pull request | sum of `FactoryAttempt.costUsd` (estimate) over all tasks with that `prUrl`, merged when `gateState` (else `state`) is `merged` (later `FactoryChange`); cost of work never merged is shown beside it | L5a, L6b |
| Time per merged pull request | first task created → merged (`FactoryChange`; before L10b, the last task's `finishedAt`) | L5a |
| Findings that come back | `FactoryFinding`, grouped by severity and area of the file | L6b |

- Only ended tasks (`approved`, `merged`, `stuck`, `failed`, `closed`, `superseded`, or `done` without a gate) count, by `finishedAt`, over a period chosen on the screen (default `compareDays`). Passed the first time = approved or merged with no round after 1; round 0 or no gate = no data. Rounds and time are medians, with the number of tasks. Until N1 gives `finishedAt`, L5a sets it to the time of the task's last `DispatcherEvent`, or else the time the sync first saw the task ended; such times are marked in the task's `completeness` (`finishedAt`: `approximate`), and are set again when the ended state changes, for example from approved to merged: to the time of the last event if it is later than the time already stored, else to the time the sync first saw the new state; N1's time replaces them. An approved task whose pull request is not merged yet is shown as waiting for merge, not as work never merged.
- As built (`lib/factory-measures.ts`):
  - A review, precheck, fix, merge or vet run (a `role` other than `work`, or an `originTask`) is not counted as a task; its cost and times go to the pull request of its `originTask`; with no work task to go to and no pull request, it is left out; with a pull request but no work task, and not merged, its merge is not known.
  - A verdict `changes` on a review entry means not passed the first time, also without a later round. Any other verdict than `approve` or `approved` makes it unknown (the dispatcher's list of verdicts is not in this repo). Merge checks and conflicts are not review entries.
  - A pull request counts once, under its first work task, in the period of its tasks' latest `finishedAt`. Merge not known (a work task in an unknown state, or `done` without a gate) is neither merged nor never merged. A task without `finishedAt` is not counted.
  - A cost is no data when an attempt has none, attempts are missing or the task waits to be read again.
  - Medians, like percentages, need `minTasks` values (for merged pull requests: that many of them).
  - The API (`GET /api/admin/factory-measures`, audited as `factory.logs.measures.read`) takes a period of 1–365 days, and gives each figure as `ok`, `too few`, `no data` (data is missing), `unknown`, `waiting for merge`, `none` (nothing to measure) or, for the cost never merged, `partial` (at least this much), with the number only when `ok` or `partial`. Only the worker has the dispatcher variables, so the task sync stores whether they are set.
- A task has no kind of work of its own (`FactoryAttempt.kind` is build, fix or review). It is derived by task id: spec, plan or tasks from `SpecStage`, slice from `SpecSlice`, bug fix from `Bug.fixUsage` (their `taskId` or `fixTaskId`, and the task ids in their usage), else "other".
- Models differ between attempts: a task counts under its first build attempt's model; cost is split by attempt.
- A finding has no category today, so "kind of finding" is severity and file area, counted once per task, entry and finding id; area = the first two folders of the path; no file = "none". SK-T5 (`spec-driven-factory.md` §3.8) gives findings a category; once it exists, N2 and a column of `FactoryFinding` should carry it.
- A dispatcher state or verdict the code does not know counts as "unknown", never as passed or merged.
- **Small numbers:** below `minTasks` tasks, show counts ("2 of 3"): no percentage, ranking, arrow or trend. A task without the data is counted as "no data".

### Lessons

Every `intervalDays` a worker job:

1. picks, by plain code, tasks of one repo and kind of work that went well (merged, passed the first time, no retry) and badly (stuck, failed, or `badRounds` gate rounds), with merged and stuck read as in the measures. Without both, the group is skipped;
2. builds the input from the stored, scrubbed copies: brief, findings, and transcript excerpts (first turn, failed tool results, last turns), capped per task, scrubbed again, quoted and labelled as untrusted data. Existing lessons, rejected ones too, are listed so they are not proposed again;
3. asks a model that has **no tools and no secrets** for a fixed JSON structure: lessons, each with its text, the measure it should improve and the tasks it rests on;
4. keeps a lesson only if it has exactly that shape, is one line of at most 300 characters (a fixed security limit, not a setting) with no URL or code block, passes the scrubber unchanged, and names at least `minEvidence` tasks, all from the input. The rest is dropped and counted.

One call is made per repo and kind of work; `maxTasksPerRun` is for all calls of a run together. Groups go in order of their last run that made a call, oldest first (groups that never had a call go first). Each group in turn takes its new tasks and is topped up with older ones until it has `minEvidence` tasks with at least one good and one bad; a group that can't reach that, or whose `minEvidence` tasks don't fit the model's context, takes no places. Places left over go to further new tasks in the same order. A group without a call keeps its place and its new tasks. A call takes tasks that ended since the group's last run that made a call, topped up with older ones from the last `compareDays`. If they don't fit the model's context beside the reply limit (`maxOutputTokensPerCall`), it takes fewer tasks, never cut text. For an external model the context size is `ExternalModel.contextSize`; if it is not set, the job does not run and the screen says so. For `claude` it is `getClaudeContextLimit`, and the prompt must also be within the sidecar's limit, which LS4 raises for these runs. For Ollama the job sends it as `num_ctx` (`completeOnce` sends none by itself). Unless at least `minEvidence` tasks fit, with at least one good and one bad among them, no call is made and the run says why. `FactoryLessonRun` stores each group's run (time, repo and kind of work, model, task ids read, tokens, result with reason, lessons kept and dropped); `intervalDays` counts from it. The Lessons screen shows: off, never run, no proposals, model refused (also: none stored, or no context size), limit reached, failed.

A line in a transcript can still steer what the model writes, so a proposal is untrusted too: until approved, only the Lessons screen shows it, as escaped text, and the lesson job's own input holds it, quoted as untrusted; no model-written text reaches an agent unless the owner read and approved exactly that text. Lessons, raw replies and reasoning are never saved as notes or agent knowledge.

**No tools** has to be proven. The job uses `completeOnce` (`lib/agent-runner/engine/complete.ts`): an OpenAI-compatible or Ollama call sends no tool definitions. For Claude, the sidecar turns built-in tools off (`--tools ''`) but also registers Orion's MCP server in its Claude config, and whether a one-shot run loads it is not verified. The sidecar also silently keeps only the last 80,000 characters of a prompt (`truncatePrompt` in `deploy/orion-claude/prompt.js`, about 20,000 tokens, little more than one task at `maxTokensPerTask`), so whatever comes first, such as the known lessons and first tasks, would be lost and a lesson could name tasks the model never saw; and it passes the prompt on the command line, so record excerpts would be in the process list (Article III). The system text is also on the command line and cut at 20,000 characters, so the job puts only its fixed instructions there. Until LS4 is on `main`, the job refuses a `claude` model; lifting the refusal is part of LS5 if LS4 is done first, else a small `orion-web` PR of its own (LS4 is a deployment change, Article X). It never falls back to another model, so it does not use the fallback of `getDefaultModelId()` (the first enabled external model, then `claude`). A hosted model receives record excerpts, and scrubbing is best effort: pick a self-hosted one if records must not leave.

### Approval

A proposal does nothing until the owner approves it. Orion has no separate owner role, so this is a signed-in admin session (`requireAdmin`, as for spec approvals): never an API key, gateway token or agent. The screen shows the evidence and the exact change; the owner may edit the text first. Waiting proposals, removal proposals too, count in what needs the owner on the Factory Overview (`factory-products.md` §10). The change is one of:

- **Brief text:** a block "Owner-approved lessons" in `problem` of the requests Orion sends for that repo and kind of work, within its 8,000 characters. The block comes first and its length is reserved before the rest is cut; the same heading in untrusted text is neutralised. With more lessons than fit, the newest approved go in. Today Orion sends only self-improvement fix requests; stage and slice requests come with SK-W8. Tasks filed directly with the dispatcher get none.
- **Repo instructions:** a pull request that adds one numbered line to `CLAUDE.md` if the repo has one, else `AGENTS.md`, never inside a generated block; with neither, approval as a repo instruction is refused with the reason. Orion never merges it; the owner does. Once C1 of `dispatcher-in-orion.md` is live, the owner applies the line by pushing it or by lifting the pattern for that merge. For every repo the screen warns that the line and the pull request text can become public (the scrubber removes secrets, not names or hosts); the pull request holds no evidence excerpts.

A lesson is text only. It can't change a permission, limit, review rule or security setting: the pull request writer may touch only those two files (a fixed list), never the constitution, review checklist, `.claude/`, `.specify/`, hooks or CI. The dispatcher must leave the block out of what the reviewer gets, or label it as not being a review rule (a change in the dispatcher repo, slice D5); the brief says the constitution and the task override it. A repo lesson is also read by the reviewer, so the approval screen asks the owner to check that it does not weaken review.

Every lesson has a number, never reused, and can be switched off: it leaves new briefs at once; for a repo lesson Orion opens a pull request that removes the line. Approving, editing, rejecting and switching off are audited (`factory.learning.*`).

States: proposed, rejected, waiting for merge, active, removal proposed, waiting for removal, off. A pull request that adds a lesson and is closed unmerged makes it rejected (a removal closed unmerged leaves it active); switching off before the merge closes the pull request and makes the lesson off, not rejected. An edited text passes the checks of step 4 again; editing an active lesson makes a new number and switches the old one off.

### Did it help

Each request records the lesson numbers it carried (`FactoryLessonUse`); a repo lesson counts from its merge. The same measures, for the same repo and kind of work, compare the `compareDays` before with the tasks that had the lesson, once both sides have `minTasks`; before that it says "not enough tasks". If the period before has too few tasks, the screen says so, and that the owner can raise `compareDays` or decide by hand. Changes of model or profile and other lessons in the period are shown: this is not proof. A lesson whose measure did not improve is **proposed for removal**; the owner decides. A lesson the owner keeps is not proposed again until `minTasks` more tasks have ended with it.

### The dispatcher's weekly lessons pass

The dispatcher already has a weekly lessons pass that opens **memory pull requests** (it is not in this repo and was not read; `dispatcher-in-orion.md` has the dispatcher vet memory pull requests and proposes that only the owner merges that repo). To avoid doing the same twice:

- the memory repo keeps what agents learn about their environment; Orion's lessons go only to briefs and repo instructions, and Orion never writes to the memory repo;
- with `memoryRepo` set, the job reads its files and open pull requests (read-only, untrusted) as already known; if not all of it fitted, the proposal says "compared with part of memory", and if not all known lessons fitted, "compared with part of the known lessons" (also without `memoryRepo`). Without `memoryRepo`, proposals say "not compared with memory". The model and the owner judge what repeats; nothing guarantees it;
- the weekly pass does not see Orion's lessons. If it moves into Orion too (it is not in the port list of `dispatcher-in-orion.md` yet; P5 covers only vetting memory pull requests), both should use one list; until then the owner can turn it off, if the dispatcher allows that (not verified).

### Purge and scrubbing

§6 and §7 apply unchanged: the lesson job runs in the worker and reads only scrubbed copies, decrypting transcripts in memory. Purging any part of a task drops it from every lesson's evidence and from later inputs, also again after a restore (by the reason in the deletion list). A proposal or a rejected lesson that rested on it is deleted, since its text may repeat it; an approved or switched-off one is flagged for the owner to re-read, and one that is active, waiting for merge or proposed for removal is switched off when no evidence is left (its open pull request is closed). Retention only marks the evidence as expired (the task id and counts stay) and changes no lesson; an expired task is not used in later inputs. This does not reach a brief already sent or a line in git history.

### Settings and cost

| Key (all start `factory.learning.`; in the settings registry, §9) | Default | Meaning |
|---|---|---|
| `enabled` | false | the lesson job only; approved lessons stay in briefs until switched off, or set `maxLessonsPerBrief` to 0 |
| `model` | empty | an external model's id, or `claude` (`claude:<model>` needs the registry's string type to accept a colon, LS2); empty = the model stored in `ai.default-model`, and if none usable is stored the job does not run and the screen says so |
| `intervalDays` / `compareDays` | 7 / 30 | 1–90 / 7–365 |
| `maxTasksPerRun` / `maxTokensPerTask` | 20 / 15000 | tasks in a run, 2–100 / input for one task, 1000–100000 |
| `maxContextTokensPerRun` | 50000 | input besides records in a run, split equally between the calls of the run, 1000–200000; instructions always go in, then the known lessons of that repo and kind of work, newest first, then memory; if the instructions don't fit a call's share, the run makes fewer calls, dropping groups from the end of the order, until they do; if they don't fit even one call, none is made and the run says why |
| `maxOutputTokensPerCall` | 4000 | reply limit for one call, sent as `maxTokens`, 500–32000 |
| `maxTokensPerMonth` | 2000000 | spending limit, input and output, per UTC calendar month; 0 = no calls |
| `badRounds` / `minTasks` / `minEvidence` | 3 / 10 / 3 | 2–10 / 3–1000 / 2–20 |
| `maxLessonsPerBrief` | 10 | 0–20 |
| `memoryRepo` | empty | `owner/name`, read only |

A write that would put `minEvidence` above `maxTasksPerRun` is refused (LS2).

**Cost:** measures use no model. A run reads at most 20 × 15,000 = 300,000 input tokens of records, plus at most 50,000 for instructions, known lessons and memory: about 1.5 million a month at one run a week. With output assumed at 20,000 tokens a run, and USD 3 per million input and 15 per million output (examples, not quotes), that is about USD 6 a month; a self-hosted model has no token bill. Usage goes to `AgentTokenUsage` under a `learning` system agent; unreported usage is estimated with `estimateTokens`. Before a call, its input plus `maxOutputTokensPerCall` must fit in what is left of the month, else it is not made, and the screen says so. A reply cut off at the limit is dropped and the run is stored as failed. The Claude sidecar takes no output limit, so there the monthly limit can be passed by one reply.
