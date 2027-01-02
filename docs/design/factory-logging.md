# Design: factory monitoring and complete logs

Status: proposal, revision 1 · 2026-12-26 · docs only. Builds on `spec-driven-factory.md`, `factory-build-deploy.md`, `dispatcher-in-orion.md` and the event ingester (PR #72: `DispatcherEvent`, `DispatcherCursor`, `DispatcherGap`; not on `main` when this was written). Goal (owner): a factory in Orion that can monitor the agent dispatcher and keep complete logs of all coding work.

**Not verified:** the dispatcher is another repo and was not read. What it serves and keeps comes from the task brief; the response shapes, what it has already pruned, whether gate reviews leave transcripts, and whether it keeps build logs must be checked by whoever builds §2.

**Do first; data is being lost meanwhile:**
1. Merge PR #72 and set `DISPATCHER_EVENTS_URL` and `_TOKEN`. The dispatcher deletes events after 30 days.
2. On each machine used for interactive Claude Code, raise `cleanupPeriodDays`. Local transcripts are deleted after 30 days by default.

## 1. What "complete logs" includes

"Today" means the dispatcher's existing read API with the observer token, or Orion's git provider client. N1–N5 are the new dispatcher endpoints of §2.

| Item | Can Orion get it today? | Orion keeps it in |
|---|---|---|
| Events | **Yes**, `/api/v1/events`, last 30 days only | `DispatcherEvent` (exists, PR #72) |
| Task: state, summary, PR, gate state, usage | **Yes** by id (`/tasks/<id>`). **Partly** for finding ids: from events, and the newest 100 tasks. Complete listing: **N1** | `FactoryTask` |
| Live output | **Yes**, last 500 lines (`/tasks/<id>/log`); not a transcript | `FactoryTask.logTail` |
| Gate rounds and findings | **No** (only current state and round): **N2** | `FactoryGateRound`, `FactoryFinding` |
| Task brief, attempts, per-attempt model and cost | **No**: **N3** | `FactoryAttempt` |
| Full transcripts (build, fix, review) | **No**: **N3** (manifest) and **N4** (bytes) | `FactoryTranscript` + object store |
| Daily usage | **Yes**, `/api/v1/usage`, at most 90 days; the cap is `max_usd_per_day` from `/api/v1/requests` (`DISPATCHER_REQUESTS_*`) | `FactoryUsageDay` |
| Runners | **Yes**, `/api/v1/runners`, current state only | latest snapshot |
| Builds: result, digests | **Partly**, from events. Full records and build logs: **N5** | `FactoryBuild` (slice E1b of the build/deploy design, as split by PR #72); logs in `FactoryBuildLog` + object store |
| PRs, reviews, merges, CI statuses, direct pushes | **Yes**, from the git provider, no dispatcher change (Orion's client needs list methods). Repos: every repo seen in a dispatcher task or event, plus `FactoryRepo` rows. A direct push is a default-branch commit that belongs to no PR | `FactoryChange` |
| Specs, approvals, slices | Already Orion's (`Spec*`); joined by `taskId` and by every task id in the row's `usage` | existing |

Each `FactoryTask` records, per item, `captured`, `pending`, `too large`, `purged`, `off` (capture disabled), `lost` or `not available`, so "complete" is something the screen shows rather than assumes. Deploy history is out of scope here.

## 2. New dispatcher endpoints (repo `talos-cluster`)

All are read-only `GET`, Bearer auth, additive, JSON unless noted: `401` bad token, `404` unknown id, `429`/`503` with `Retry-After`. Cursors are opaque strings. As with events, a cursor names its stream; if the stream changed or the cursor is unknown, the answer has `reset: true`, and Orion starts again from the empty cursor (rows are keyed by id and purged items are skipped, so this is safe) and records it in capture health. Times are ISO 8601. An unknown id answers `404` with `{"error":"unknown_id"}`; any other `404` means the endpoint does not exist yet, so Orion shows `not available` and tries again daily. For N1, an old dispatcher omits `next`.

| # | Endpoint | Token | Returns |
|---|---|---|---|
| N1 | `/api/v1/tasks?cursor=<c>&limit=1..100` (without `cursor`: unchanged) | observer | `{ next, more, reset?, tasks: [{ id, ref, repo, branch, profile, state, pr_url, created_at, updated_at, finished_at }] }`, ascending by an update sequence. An empty cursor starts at the oldest task, so one call serves backfill and following changes. A task appears again whenever its state, PR, gate round, findings, attempts or transcripts change |
| N2 | `/api/v1/tasks/<id>/gate` | observer | `{ rounds: [{ round, at, head_sha, verdict, model, report?, findings: [{ id, severity, file?, line?, title, body, status: open\|fixed\|disputed }] }] }`. If only free text is stored, `findings` is empty and `report` holds it |
| N3 | `/api/v1/tasks/<id>/attempts` | observer | `{ brief, attempts: [{ n, kind: build\|fix\|review, round?, runner, model, started_at, ended_at, outcome, usage, transcripts: [{ id, bytes, gz_bytes, sha256, complete }] }] }`; `usage` has the fields of today's task usage; `sha256` is of the stored gzip bytes |
| N4 | `/api/v1/transcripts/<transcript_id>` | **archive** (new) | the stored gzip bytes, `ETag` = sha256, `Range` supported; `410` if the file is gone. The id is looked up in the dispatcher's index, never used as a path |
| N5 | `/api/v1/builds?cursor=<c>&limit=1..200` and `/api/v1/builds/<id>/log` | observer | `{ next, more, reset?, builds: [{ id, seq, repo, sha, task_id?, state, images: [{ service, name, digest }], created_at, finished_at }] }`; the log is gzip text. Check first what the builder keeps; a log never stored cannot be served. Ascending by an update sequence; a changed build appears again; `seq`, set at creation, is the creation-order tie-break `FactoryBuild` needs |

**As served (2027-01-02), where N1–N3 differ from the table above.** N1 tasks also have `summary`, `error`, `role`, `origin_task`, `gate_state` and `gate_round`. N2 can have several entries per round, each with a `kind` and `task_id`; findings have no status, and their ids count from 1 within an entry. N3 attempts also have `id`, `substrate` and `state`, but no `round` (`FactoryAttempt.round` stays null). `usage` can have `models` and `truncated` (kept as `FactoryAttempt.usageModels` and `usageTruncated`). A transcript has no uncompressed size but a `truncated` flag (`FactoryTranscript.truncated`). N2 entries have `high`, `medium` and `low` counts, and neither `head_sha` nor `report`. N2 also answers the gate's `state` and an optional `note`; the note has no column yet, the gate sync adds one. N1 sends a task again only when its state, attempts or gate change; the table also promises PR, findings and transcripts. The task sync (`jobs/factory-tasks.ts`) reads N1 and N3; N2 is not read yet.

The **archive token** is separate because transcripts hold far more than the observer reads today. It goes to `orion-worker` only, requires `https`, and is revocable alone. Set as `DISPATCHER_ARCHIVE_TOKEN` on `orion-worker`; with an `http` `DISPATCHER_EVENTS_URL` the archive stays off and capture health says why. These endpoints are temporary: the port in `dispatcher-in-orion.md` §6 will write the same tables directly. Its P8 (retiring the Python service) must wait until every transcript file is imported, or is listed as too large and moved to the archive of §12 question 1.

## 3. Storage, size and retention

**Postgres** holds rows (the tables of §1). **The object store** (the existing S3-compatible one, a new bucket `orion-factory-logs`) holds transcripts and build logs as gzip, encrypted before upload. The bucket is versioned, with three keys: the worker's (put and get), the web container's (get only) and a purge key (delete, old versions included) used only by the purge, retention, re-scrub and reconcile jobs. The put/get and purge keys are set on `orion-worker` only and the get-only key on the web container, each in its own variables, not in the shared `x-orion-env` block. The session upload API runs in the web container, so it never writes to the bucket: it scrubs the part, encrypts it with its data key and holds the ciphertext in `FactorySessionPart` (size-capped, status `pending`); a worker job moves it to the bucket and then clears the held bytes. The audit-export S3 credentials both containers share must be a user limited to the audit bucket, never the MinIO root. Re-scrub writes a new object, verifies it, then deletes every version of the old one. Each object is encrypted with its own random data key (AES-256-GCM on raw bytes, no base64). The data key is stored in the object's database row (`FactoryTranscript`, `FactoryBuildLog` or `FactorySessionPart`), wrapped with `ORION_ENCRYPTION_KEY`, and the rotation route re-wraps it. Losing `ORION_ENCRYPTION_KEY` loses the archive, so it is backed up apart from the bucket. `FactoryTranscript` holds object key, sizes, the source sha256, the stored sha256, redaction count and status. Not Loki: it is a search tool with its own retention, not the record.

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

**Backups must change first.** Where `mc` is installed, `deploy/backup.sh` mirrors all of MinIO into a new timestamped directory on every run and never prunes those copies; a 30 GB bucket would add 30 GB a night. It must sync the log bucket into one directory without deletions (owner-only path, own PR), and `restore.sh` must restore that directory too. The directory is `factory-logs` in the backup directory; the deletion list is the object `deletions.jsonl` in the bucket, one JSON object per line with `reason` and, unless there was never an object, `key` (`deploy/factory-logs-lib.sh`). The one exception to "without deletions": the purge, retention, re-scrub and reconcile jobs list in the bucket each key they deleted (keys are never reused), with the source id (transcript, build, session part, or the task, attempt, gate round, finding or event whose text was purged) and the reason (purge, retention, re-scrub or unreferenced; an unreferenced object has no source id), and the next `backup.sh` run removes those copies. A re-scrub entry also holds the replacement object's key, sizes, stored sha256, redaction count and wrapped data key. `restore.sh` skips keys on the deletion list. A reconcile step (L9d) then marks each row whose object is missing: `purged` if its source id is listed with reason purge or retention, whatever the dispatcher still has; otherwise, if the missing key is listed with reason re-scrub, the row is pointed at the replacement named there (following later re-scrubs) when that object exists; otherwise `pending` if the dispatcher still has it, else `lost`. It also purges again the text of every row listed with reason purge. The archive jobs never fetch a source id listed with reason purge or retention. A session part that still holds its bytes in Postgres stays `pending`, unless it is listed with reason purge or retention: then the bytes are cleared and it is marked `purged`. A part deleted by purge or retention before it reached the bucket is listed by source id without a key, and the job that moves parts skips listed ids. The reconcile step also reports objects that no row refers to. It deletes them only after 31 days without a row, when no daily dump that could hold their data key is left, or when an admin confirms. Database dumps grow with the tables; watch the backup directory (daily dumps for 30 days, plus up to 10 pre-deploy dumps).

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

**Cost accounting.** Every dispatcher attempt's tokens must reach `AgentTokenUsage` exactly once. One shared helper becomes the only writer for dispatcher work, with one stored baseline per task id, seeded from `Bug.fixUsage` and `SpecStage`/`SpecSlice.usage`. The baseline is a `FactoryTaskUsage` row (task id, token totals recorded so far), locked and updated in the same transaction as the `AgentTokenUsage` row. Per-attempt data only splits the growth since that baseline; the sum recorded for a task never exceeds its total. `FactoryTaskUsage` rows are never deleted by `logs.retentionDays.records` (they hold only an id and numbers). The task sync calls it (per attempt with N3, otherwise from the task's usage total). Self-improvement and `spec-sync` (SK-W6) call the same helper, so usage is still recorded when the task sync is off or not configured, and never twice. Rows carry the attempt's end time (`recordTokenUsage` gains an optional date) and go under a dedicated system agent without a token budget, not Alpha; interactive sessions go under a second one. `cost_usd` is a subscription estimate, and is labelled so.

## 6. Secrets and untrusted agent text

Agents read files and environments, so any log may hold a secret, and everything in it was written or influenced by an agent.

- **Scrub before storing**, in one function used by every ingest path (events, task text, findings, tails, build logs, transcripts, sessions): private key blocks, known token formats, `Authorization` headers, credentials in URLs, secret-named `key=value` pairs, and Orion's own secret values. The existing `lib/redact.ts` patterns are too narrow for this. PR #72 stores events unscrubbed; the slice that adds the scrubber also rewrites existing rows.
- Scrubbing is best effort, so transcripts stay admin-only and encrypted anyway. A hit is counted, shown, and raises a "rotate this" alert that names the type and place, never the value.
- When patterns change, a job re-scrubs stored content. An admin can purge one record's content; the row and hash remain, and the purge is audited. No ingest path writes the content of an item that is marked `purged` or listed with reason purge (§3), also after a cursor reset or a restore. A purge of text held only in Postgres (task, attempt, gate round, finding, event) is written to the deletion list too, by source id. A purge also deletes the object's old versions and its copy in the backup directory (§3); copies in database dumps go when those expire.
- Orion stores only the scrubbed copy. The dispatcher's originals are §12 question 1.
- **Untrusted text** is shown as escaped plain text (no HTML, no images, no clickable links from content). It is never put in a prompt, and is excluded from notes, embeddings, dream synthesis and knowledge graph. No agent or MCP tool reads these tables in v1.
- Input is bounded: size caps before and after decompression, line-by-line parsing, a bad line is kept as text. Fixtures and docs use synthetic data only; real logs never enter this public repo.

## 7. Who may see it

**Admins only**, through a signed-in session: not API keys, gateway tokens or agents. A setting can open the summary screens (task list, costs, builds, PRs) to the `user` role. Transcripts, briefs, findings, log tails and event text are admin-only in code and no setting opens them. For `user`, task, change and build details open with those sections replaced by "admin only"; Now, Sessions and transcripts stay admin-only. `readonly` sees nothing. Each transcript open, download or purge writes an audit row (`factory.logs.*`).

## 8. Screens (words only; a mock needs owner approval before any UI slice)

A "Factory" menu section. **Every table row opens a detail view.** Transcript, task, build and session details have a Purge content button for admins, with a confirmation that says it cannot be undone.

Every screen has these states: loading; empty ("no tasks yet"); not configured (names the missing variables, never their values); error with retry, keeping the last data; stale ("last read 25 minutes ago"); partial (what is missing and why, from the completeness status).

- **Now:** running and queued tasks, runners, spend in the last 24 hours (or the day total, §5), open alerts, capture health. A task row opens the task; a runner row opens the runner with its current and recent tasks; an alert opens what raised it; a health row opens that source with its last errors and gaps.
- **Tasks:** filters for repo, state, date, text. A row opens **task detail**: summary and brief, state timeline from events, attempts, gate rounds, spec and slice link, PR, builds, cost, and the completeness checklist. An event, attempt, round or finding row opens it in full.
- **Transcript:** reached from an attempt or session; a paged list of turns (prompt, reply, tool call, result), long content folded, search within, download of the scrubbed file. A turn opens in full.
- **Changes** (PRs, merges, direct pushes) and **Builds:** each row opens a detail view with its tasks, findings, digests or log, and a link to the git provider.
- **Costs:** by day, repo, model and kind of work. A row opens the tasks and attempts that make it up. Read from `FactoryAttempt`, `FactoryUsageDay` and, if sessions are captured, the usage stored on `FactorySession`, not `AgentTokenUsage`, which is purged after 400 days. A day with only a daily total says that per-task detail is not available.
- **Sessions** (if captured): interactive sessions by date, machine label and repo; a row opens the transcript.

## 9. Settings (group "Factory logs", admin UI, effective without restart)

In the settings registry with seeded defaults (needs SK-W5's handling of `factory.` keys), shown on the existing registry page (today labelled Discord & alerting); capture health links to it. URLs and tokens stay in the environment, never in settings.

Capture does not depend on `factory.enabled`. Turning `logs.enabled` off also stops the event ingester (L4 adds the check), and the form warns that events older than 30 days are then lost.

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

## 10. Interactive Claude Code sessions: owner decision

| Option | How | For | Against |
|---|---|---|---|
| A. Hooks | a user-level `Stop`/`SessionEnd` hook sends the transcript | prompt | `SessionEnd` has a very short time budget; crashed sessions missed |
| B. **Uploader (proposed)** | a small script on a timer reads new lines of `~/.claude/projects/**/*.jsonl` (subagents included), scrubs, uploads | full transcripts, catches crashes, backfills what is on disk | one install per machine; depends on an undocumented file format |
| C. OpenTelemetry | Claude Code's exporter to a collector | official, good for tokens and cost | prompt and tool content are off by default; needs a collector; not a transcript |
| D. Git only | nothing new; PRs and commits are captured | no work, no privacy risk | no record of how the work was done |

B uploads only sessions whose working directory is a repo on the allow-list, because a personal machine holds unrelated and possibly confidential work. It uses a per-machine token that can only append sessions, revocable in the admin UI. Uploaded usage counts in token accounting, once per message id: Claude Code repeats a reply's usage on every line of that reply, and the lines can fall in two parts or files. A `FactorySessionUsage` row (message id, unique; session; token counts recorded so far) is updated in the same transaction as the `AgentTokenUsage` row and the `FactorySession` totals, and only the growth over it is recorded. These rows hold no content and are kept on purge and retention. Disposable desktops need a short timer. Nothing is installed by an agent; the owner installs it. A session is uploaded in numbered parts, each stored once, and shown as one transcript. A session can have several files (Claude Code writes each subagent's transcript to its own file), so each part names its file, and parts are numbered per file. Before each upload the script asks the API, for each file of the session, for the last consecutive part it has and the position in that file where it ends, and continues from there, so parts lost in a database restore are sent again while the file is still on disk. The API refuses a part that would leave a gap in its file. The deletion list (§3) names a session part by its session, file and range in that file; a part that overlaps a range listed with reason purge or retention is recorded as `purged` without its content and counts as present.

## 11. Slices (each under about 300 added lines, in order)

E1a is PR #72. "Owner" marks paths only the owner merges, each in its own PR.

| # | Repo | Slice | After |
|---|---|---|---|
| L1 | orion-web | `backup.sh` syncs the log bucket into one directory, leaves it out of the timestamped mirror and removes only listed deletions; `restore.sh` restores it (owner) | – |
| L2 | orion-web | Scrubber; applied to event ingest; rewrite of stored events (owner: security) | E1a |
| L3a | orion-web | Migration: `FactoryTask`, `FactoryTaskUsage`, `FactoryUsageDay`, `FactoryAttempt` (owner) | – |
| L3b | orion-web | Migration: `FactoryGateRound`, `FactoryFinding`, `FactoryTranscript`, `FactoryBuildLog` (build id, object key, sizes, hashes, wrapped data key, status) (owner) | L3a |
| L3c | orion-web | Migration: `FactoryChange`, `FactoryRunner`, `FactoryAlert` (owner) | L3b |
| L4 | orion-web | Settings group; the event ingester checks `logs.enabled`. Only the keys `logs.enabled`, `logs.transcripts.enabled`, `logs.syncSeconds`, `logs.pollMinutes`, `logs.backfill.perMinute` and `monitor.tailSeconds`; every other §9 key arrives with the slice that uses it | SK-W5, E1a |
| L5a | orion-web | Task sync from today's API: records and log tails | L2–L4 |
| L5b | orion-web | Runner snapshot and daily usage | L5a |
| D1 | talos-cluster | N1 | – |
| D2a / D2b | talos-cluster | N2 / N3 | D1 |
| L6a | orion-web | Follow N1; backfill; completeness status | L5a, D1 |
| L6b | orion-web | Gate findings and attempts (N2, N3) | L6a, D2a, D2b |
| L7 | orion-web | Token accounting through one shared helper and per-task baseline; seed the two system agents (dispatcher, interactive) | L3a, L6b |
| D3 | talos-cluster | N4 and the archive token (owner) | D2b |
| L8 | orion-web | Bucket, keys and variables in the installer; audit-export credentials limited to their own bucket (owner) | L1 |
| L9a | orion-web | Encrypted object store for logs: put, get, verify; data-key re-wrap in the rotation route (owner: security) | L3b, L8 |
| L9b | orion-web | Transcript archive job: fetch, verify, scrub, store | L6b, L9a, D3 |
| L9c | orion-web | Deletion list; purge job (objects and Postgres text) and purge API with audit; ingest paths skip purged items (owner: security) | L9b |
| L9c2 | orion-web | Retention and re-scrub jobs, using the deletion list (owner: security) | L9c |
| L9d | orion-web | Reconcile after restore, including re-scrub replacements (owner: security) | L9c2 |
| L10a | orion-web | Git provider list methods (PRs, reviews, statuses, commits) | – |
| L10b | orion-web | `FactoryChange` sync and backfill | L2–L4, L10a |
| E1b | orion-web | `FactoryBuild` (already planned) | E1a |
| D4 | talos-cluster | N5 | – |
| L11 | orion-web | Build records and logs; adds build logs to rotation, retention, purge, re-scrub and reconcile | E1b, L9d, D4 |
| L12 | orion-web | Alerts, with the `factory_alert` event type in `notify()` and the channel form; source health | L5b; gate-round, build, and transcript/store alerts are added after L6b, L11 and L9b |
| L13a / L13b | orion-web | Admin read APIs with audit: tasks, live state, open alerts and capture health / transcripts (owner: security) | L5b, L6b, L12 / L9b |
| L13c | orion-web | Admin read APIs: changes, builds, costs | L5b, L7, L10b, L11 |
| L14a | orion-web | UI after an approved mock: Now | L13a, L12 |
| L14b1 | orion-web | UI after an approved mock: task list and detail | L13a |
| L14b2 | orion-web | UI after an approved mock: event, attempt, round and finding details; purge button on task detail | L14b1, L9c |
| L14c | orion-web | UI after an approved mock: transcript viewer with purge button | L13b, L9c |
| L14d | orion-web | UI: changes, builds, costs; purge button on build detail | L13c, L14b2 |
| L15a | orion-web | Migration: `FactorySession`, `FactorySessionPart`, `FactorySessionUsage`, `FactoryMachineToken` (owner), if B | L3b |
| L15 | orion-web | Machine tokens and the session upload API: reports the last stored part of each file and its end position, scrubs, encrypts and holds the parts in Postgres (owner: security), if B | L2, L4, L9a, L15a |
| L15b | orion-web | Worker job that moves session parts to the bucket and clears the held bytes; adds session parts to rotation, retention, purge, re-scrub and reconcile (owner: security), if B | L9d, L15 |
| L15c | orion-web | Session usage: read each stored part once, count each message id once through `FactorySessionUsage`, add the growth to `FactorySession` and record it in `AgentTokenUsage` under the interactive system agent, if B | L7, L15b |
| L16 | orion-web | Uploader script, continuing each file from the position the API reports, if B | L15b |
| L17 | orion-web | Session read API, Sessions screen with purge button, sessions in the Costs screen and machine-token admin UI after an approved mock, if B | L13b, L14d, L15c |

## 12. Open questions, with proposed answers

1. **The dispatcher's unscrubbed originals, when it is retired?** Proposed: move them to an encrypted offline archive that Orion cannot read; do not delete.
2. **A separate archive token for transcripts?** Proposed: yes (§2).
3. **Build N1–N5 now, or wait for the port into Orion?** Proposed: now. The port has no date, and backfill needs them.
4. **Should non-admins see summaries?** Proposed: no; the setting exists if that changes.
5. **Should agents learn from past findings?** Proposed: not in v1; later a narrow, approved tool that labels results untrusted.
6. **Capture interactive sessions, and how?** Proposed: B, only for allow-listed factory repos.
7. **Do you need tamper-evident logs?** Proposed: no; rely on Gitea, Harbor and Argo CD, and C6. If yes, add object lock and an outside hash list.
8. **Keep everything forever, including transcripts?** Proposed: yes; revisit when the storage alert fires.
9. **Where do alerts go?** Proposed: Orion's existing notification channels; security alerts stay outside Orion.
