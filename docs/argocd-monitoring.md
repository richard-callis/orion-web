# Argo CD monitoring and `deployment_status`

Everything here reads state the cluster gateway's ArgoCDWatcher already stores in
`Environment.metadata.argocd` (changes arrive within ~1 min; unchanged state is re-sent about every 4 min; stale after 10 min). Nothing reaches the cluster
or Argo CD, there is no Argo CD token, and nothing can trigger a sync.

## Alerts (`jobs/argocd-watch.ts`, every minute; `lib/security/argocd-alerts.ts`)

One `SecurityEvent` (source `argocd`) per app, condition and episode; titles are static, app names and messages are in `rawEvent`.
The same event is retitled "(recovered)" when the condition clears; an episode that cleared inside its grace raises nothing.

| Condition (`type` `argocd.app.*`) | Trigger | Grace | Sev |
|---|---|---|---|
| `degraded` / `missing` | health Degraded / Missing | 5 min | 70 (incident via `argocd_app`) |
| `sync_failed` | last operation Failed/Error | none | 60 (incident) |
| `out_of_sync` | sync OutOfSync | 10 min | 50 |
| `unknown` | sync or health Unknown | 10 min | 30 |
| `suspended` | a known app becomes Suspended | none | 20 |

Grace periods are overridable per condition by writing the global SecurityConfig row (environmentId null) `dco.argocd.graceMin` directly in the database (e.g. `{"degraded": 2}`, minutes; there is no UI for it); only finite, non-negative numbers are used, anything else keeps the default. Alert state lives in `dco.argocd.alerts.<environmentId>`.
Only `cluster` environments are judged: Docker/localhost gateways write the same `metadata.argocd` (containers), which is ignored.
A failed sync stays one episode while a retry is Running/Terminating; it recovers on Succeeded. An app that leaves the report has its alert retitled "(removed)".
A parent app whose Degraded/Missing is only the echo of child Applications that alert themselves raises no event of its own.
`rawEvent.causes` lists the app's unhealthy resources; for an app-of-apps a child `Application` entry carries the child's
own status and causes. Stale data (no watcher report for 10 min) judges nothing; the per-environment `argocd` source-health row
(lastSeenAt = the watcher's report time) goes stale and the existing stale check raises `source_stale`. An environment with no Argo CD data has no row (`not_configured`).

## `deployment_status` (MCP / agent tool, and `GET /api/environments/:id/deployment-status?app=`)

Input `{ app, environment_id?, expectedRevision?, expectedImage?, since? }` (`expectedRevision` = GitOps repo commit SHA, 7-40 hex chars, else an error / 400; `since` = ISO time the change was merged: a Failed sync that finished before it is ignored); read tier; an agent sees only environments it is linked to.
Output: verdict (`pending | syncing | progressing | healthy | degraded | failed | stale`) plus `reason`, `ageSec`, desired vs synced revision,
operation phase, health, up to 20 images (`expectedImage` is matched against all stored images), up to 20 resources (unhealthy first, then workloads) and `expected: { revision?: { value, matched }, image?: { value, matched } }`.
Replica counts, per-workload images and Kubernetes warning events are not collected; use kubectl_get / kubectl_describe for those. An environment that is not a cluster, or has no Argo CD data, returns `stale` with that reason. With an expectation, a Healthy app counts as `healthy` even if it stays OutOfSync (drift outside the change); a sync of Unknown with a message (comparison error) is `failed`.

After a merge: merge -> image build -> GitOps pin PR merged -> call `deployment_status({ app, expectedImage, since })` where `app` is the Argo CD Application name
(for ORION-scaffolded environments `<env>-root`; an unknown name returns `knownApps`).
`pending` = Argo CD has not picked up the change yet (it refreshes about every 3 min), `syncing`/`progressing` = not done: do other verification first
(gitops_ls, kubectl_get) and call again, at most ~6 times, then report the last verdict instead of declaring success;
`healthy` = done, `degraded`/`failed` = stop and diagnose with `kubectl_logs`; `stale` = the gateway stopped reporting, do not trust the answer.
