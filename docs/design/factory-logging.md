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
| Daily usage | **Yes**, `/api/v1/usage`, at most 90 days | `FactoryUsageDay` |
| Runners | **Yes**, `/api/v1/runners`, current state only | latest snapshot |
| Builds: result, digests | **Partly**, from events. Full records and build logs: **N5** | `FactoryBuild` (slice E1b of the build/deploy design) |
| PRs, reviews, merges, CI statuses, direct pushes | **Yes**, from the git provider, no dispatcher change (Orion's client needs list methods) | `FactoryChange` |
| Specs, approvals, slices | Already Orion's (`Spec*`); joined by task id | existing |

Each `FactoryTask` records, per item, `captured`, `pending`, `lost` or `not available`, so "complete" is something the screen shows rather than assumes. Deploy history is out of scope here.

## 2. New dispatcher endpoints (repo `talos-cluster`)

All are read-only `GET`, Bearer auth, additive, JSON unless noted: `401` bad token, `404` unknown id, `429`/`503` with `Retry-After`. Cursors are opaque strings. Times are ISO 8601. An old dispatcher answers `404` (or, for N1, omits `next`); Orion shows `not available`.

| # | Endpoint | Token | Returns |
|---|---|---|---|
| N1 | `/api/v1/tasks?cursor=<c>&limit=1..200` (without `cursor`: unchanged) | observer | `{ next, more, tasks: [{ id, ref, repo, branch, profile, state, pr_url, created_at, updated_at, finished_at }] }`, ascending by an update sequence. An empty cursor starts at the oldest task, so one call serves backfill and following changes. A changed task appears again |
| N2 | `/api/v1/tasks/<id>/gate` | observer | `{ rounds: [{ round, at, head_sha, verdict, model, report?, findings: [{ id, severity, file?, line?, title, body, status: open\|fixed\|disputed }] }] }`. If only free text is stored, `findings` is empty and `report` holds it |
| N3 | `/api/v1/tasks/<id>/attempts` | observer | `{ brief, attempts: [{ n, kind: build\|fix\|review, round?, runner, model, started_at, ended_at, outcome, usage, transcripts: [{ id, bytes, gz_bytes, sha256, complete }] }] }`; `usage` has the fields of today's task usage |
| N4 | `/api/v1/transcripts/<transcript_id>` | **archive** (new) | the stored gzip bytes, `ETag` = sha256, `Range` supported; `410` if the file is gone. The id is looked up in the dispatcher's index, never used as a path |
| N5 | `/api/v1/builds?cursor=<c>&limit=1..200` and `/api/v1/builds/<id>/log` | observer | `{ next, more, builds: [{ id, repo, sha, task_id?, state, images: [{ service, name, digest }], created_at, finished_at }] }`; the log is gzip text. Check first what the builder keeps; a log never stored cannot be served |

The **archive token** is separate because transcripts hold far more than the observer reads today. It goes to `orion-worker` only, requires `https`, and is revocable alone. These endpoints are temporary: the port in `dispatcher-in-orion.md` §6 will write the same tables directly. Its P8 (retiring the Python service) must wait until every transcript file is imported.

## 3. Storage, size and retention

**Postgres** holds rows (the tables of §1). **The object store** (the existing S3-compatible one, a new bucket `orion-factory-logs`, versioned, with a key that cannot delete) holds transcripts and build logs as gzip, encrypted with Orion's encryption key before upload. `FactoryTranscript` holds object key, sizes, the source sha256, the stored sha256, redaction count and status. Not Loki: it is a search tool with its own retention, not the record.

Only `orion-worker` talks to the dispatcher, so the web container still holds no dispatcher token. It reads from Postgres and the bucket. Jobs are idempotent: rows are keyed by dispatcher ids, a transcript is fetched once per sha256.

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

**Backups must change first.** Where `mc` is installed, `deploy/backup.sh` mirrors all of MinIO into a new timestamped directory on every run and never prunes those copies; a 30 GB bucket would add 30 GB a night. It must sync the log bucket into one directory without deletions (owner-only path, own PR). Database dumps grow with the tables; watch the 30-day and pre-deploy dump directories.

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

The worker keeps the current picture: open tasks (state, age, gate round, a log tail refreshed every `tailSeconds`, the last tail kept), runners, today's usage against the dispatcher's cap, and capture health (last successful read per source, event gaps, transcript backlog, store size). Alerts go through Orion's existing notification channels, once per condition until it clears:

- the event or task read has failed or been silent for too long, or a new event gap;
- a task running too long, `stuck` or failed, or past the gate-round limit;
- queued tasks and no live runner;
- daily spend over the set share of the cap;
- a build failed; a transcript not archived within a day; the store over its warning size.

A `factory-logs` entry on the Source Health panel shows not configured, healthy or stale. These are operational alerts only. Security detection stays with the outside checker of `dispatcher-in-orion.md` C6: **these logs are not evidence**, because a compromised Orion can alter them. The hashes catch corruption, not an attacker.

**Cost accounting.** Every dispatcher attempt's tokens must reach `AgentTokenUsage` exactly once. The task sync becomes the only writer for dispatcher work, with one baseline per task id, seeded from what self-improvement (and later `spec-sync`) already recorded. `cost_usd` is a subscription estimate, and is labelled so.

## 6. Secrets and untrusted agent text

Agents read files and environments, so any log may hold a secret, and everything in it was written or influenced by an agent.

- **Scrub before storing**, in one function used by every ingest path (events, task text, findings, tails, build logs, transcripts, sessions): private key blocks, known token formats, `Authorization` headers, credentials in URLs, secret-named `key=value` pairs, and Orion's own secret values. The existing `lib/redact.ts` patterns are too narrow for this. PR #72 stores events unscrubbed; the slice that adds the scrubber also rewrites existing rows.
- Scrubbing is best effort, so transcripts stay admin-only and encrypted anyway. A hit is counted, shown, and raises a "rotate this" alert that names the type and place, never the value.
- When patterns change, a job re-scrubs stored content. An admin can purge one record's content; the row and hash remain, and the purge is audited.
- Orion stores only the scrubbed copy. The dispatcher's originals are §12 question 1.
- **Untrusted text** is shown as escaped plain text (no HTML, no images, no clickable links from content). It is never put in a prompt, and is excluded from notes, embeddings, dream synthesis and knowledge graph. No agent or MCP tool reads these tables in v1.
- Input is bounded: size caps before and after decompression, line-by-line parsing, a bad line is kept as text. Fixtures and docs use synthetic data only; real logs never enter this public repo.

## 7. Who may see it

**Admins only**, through a signed-in session: not API keys, gateway tokens or agents. A setting can open the summary screens (task list, costs, builds, PRs) to the `user` role. Transcripts, briefs, findings, log tails and event text are admin-only in code and no setting opens them. `readonly` sees nothing. Each transcript open, download or purge writes an audit row (`factory.logs.*`).

## 8. Screens (words only; a mock needs owner approval before any UI slice)

A "Factory" menu section. **Every table row opens a detail view.**

- **Now:** running and queued tasks, runners, today's spend, open alerts, capture health. A task row opens the task; a runner row opens the runner with its current and recent tasks; an alert opens what raised it; a health row opens that source with its last errors and gaps.
- **Tasks:** filters for repo, state, date, text. A row opens **task detail**: summary and brief, state timeline from events, attempts, gate rounds, spec and slice link, PR, builds, cost, and the completeness checklist. An event, attempt, round or finding row opens it in full.
- **Transcript:** reached from an attempt or session; a paged list of turns (prompt, reply, tool call, result), long content folded, search within, download of the scrubbed file. A turn opens in full.
- **Changes** (PRs, merges, direct pushes) and **Builds:** each row opens a detail view with its tasks, findings, digests or log, and a link to the git provider.
- **Costs:** by day, repo, model and kind of work. A row opens the tasks and attempts that make it up.
- **Sessions** (if captured): interactive sessions by date, machine label and repo; a row opens the transcript.

## 9. Settings (group "Factory logs", admin UI, effective without restart)

In the settings registry with seeded defaults (needs SK-W5's handling of `factory.` keys). URLs and tokens stay in the environment, never in settings.

| Key (all start `factory.`) | Default | Meaning |
|---|---|---|
| `logs.enabled` / `logs.transcripts.enabled` | true / true | capture; still idle until the variables are set |
| `logs.retentionDays.events` / `.records` / `.transcripts` / `.sessions` | 0 | 0 = forever |
| `logs.transcripts.maxMiB` | 100 | uncompressed; 1–1024. Larger is marked, not stored |
| `logs.syncSeconds` / `logs.backfill.perMinute` | 60 / 30 | task polling; backfill rate |
| `logs.redact.tokenPrefixes` | empty | extra token prefixes to scrub (never secrets themselves) |
| `logs.viewRole` | `admin` | `admin` or `user`, summary screens only |
| `logs.storeWarnGiB` | 100 | storage alert |
| `logs.sessions.enabled` / `.repos` | false / empty | accept interactive uploads; repo allow-list |
| `monitor.tailSeconds` | 30 | 10–300 |
| `monitor.alerts.enabled` | true | master switch |
| `monitor.silentMinutes` / `.taskHours` / `.gateRounds` / `.spendPct` | 10 / 4 / 5 / 80 | alert thresholds |

## 10. Interactive Claude Code sessions: owner decision

| Option | How | For | Against |
|---|---|---|---|
| A. Hooks | a user-level `Stop`/`SessionEnd` hook sends the transcript | prompt | `SessionEnd` has a very short time budget; crashed sessions missed |
| B. **Uploader (proposed)** | a small script on a timer reads new lines of `~/.claude/projects/**/*.jsonl` (subagents included), scrubs, uploads | full transcripts, catches crashes, backfills what is on disk | one install per machine; depends on an undocumented file format |
| C. OpenTelemetry | Claude Code's exporter to a collector | official, good for tokens and cost | prompt and tool content are off by default; needs a collector; not a transcript |
| D. Git only | nothing new; PRs and commits are captured | no work, no privacy risk | no record of how the work was done |

B uploads only sessions whose working directory is a repo on the allow-list, because a personal machine holds unrelated and possibly confidential work. It uses a per-machine token that can only append sessions, revocable in the admin UI. Uploaded usage counts in token accounting. Disposable desktops need a short timer. Nothing is installed by an agent; the owner installs it.

## 11. Slices (each under about 300 added lines, in order)

E1a is PR #72. "Owner" marks paths only the owner merges, each in its own PR.

| # | Repo | Slice | After |
|---|---|---|---|
| L1 | orion-web | `backup.sh` handles the log bucket (owner) | – |
| L2 | orion-web | Scrubber; applied to event ingest; rewrite of stored events (owner: security) | E1a |
| L3 | orion-web | Migration: `FactoryTask`, `FactoryUsageDay`, `FactoryAttempt`, `FactoryGateRound`, `FactoryFinding`, `FactoryTranscript`, `FactoryChange` (owner) | – |
| L4 | orion-web | Settings group | SK-W5 |
| L5a | orion-web | Task sync from today's API: records and log tails | L2–L4 |
| L5b | orion-web | Runner snapshot and daily usage | L5a |
| D1 | talos-cluster | N1 | – |
| D2a / D2b | talos-cluster | N2 / N3 | D1 |
| L6a | orion-web | Follow N1; backfill; completeness status | L5a, D1 |
| L6b | orion-web | Gate findings and attempts (N2, N3) | L6a, D2a, D2b |
| L7 | orion-web | Token accounting through one writer | L6b |
| D3 | talos-cluster | N4 and the archive token (owner) | D2b |
| L8 | orion-web | Bucket, key and variables in the installer (owner) | L1 |
| L9a | orion-web | Encrypted object store for logs: put, get, verify | L3, L8 |
| L9b | orion-web | Transcript archive job: fetch, verify, scrub, store | L6b, L9a, D3 |
| L10 | orion-web | `FactoryChange` sync from the git provider | L2–L4 |
| E1b | orion-web | `FactoryBuild` (already planned) | E1a |
| D4 | talos-cluster | N5 | – |
| L11 | orion-web | Build records and logs | E1b, L9a, D4 |
| L12 | orion-web | Alerts and source health | L5b |
| L13a / L13b | orion-web | Admin read APIs with audit: tasks and live state / transcripts (owner: security) | L6b / L9b |
| L14a–c | orion-web | UI after an approved mock: Now; Tasks and detail; transcript viewer | L13a (c: L13b) |
| L14d | orion-web | UI: changes, builds, costs | L10, L11, L14b |
| L15 | orion-web | Session upload API and machine tokens (owner: security), if B | L9b |
| L16 | orion-web | Uploader script, if B | L15 |

## 12. Open questions, with proposed answers

1. **The dispatcher's unscrubbed originals, when it is retired?** Proposed: move them to an encrypted offline archive that Orion cannot read; do not delete.
2. **A separate archive token for transcripts?** Proposed: yes (§2).
3. **Build N1–N4 now, or wait for the port into Orion?** Proposed: now. The port has no date, and backfill needs them.
4. **Should non-admins see summaries?** Proposed: no; the setting exists if that changes.
5. **Should agents learn from past findings?** Proposed: not in v1; later a narrow, approved tool that labels results untrusted.
6. **Capture interactive sessions, and how?** Proposed: B, only for allow-listed factory repos.
7. **Do you need tamper-evident logs?** Proposed: no; rely on Gitea, Harbor and Argo CD, and C6. If yes, add object lock and an outside hash list.
8. **Keep everything forever, including transcripts?** Proposed: yes; revisit when the storage alert fires.
9. **Where do alerts go?** Proposed: Orion's existing notification channels; security alerts stay outside Orion.
