# Argo CD monitoring and `deployment_status`

Everything here reads state the cluster gateway's ArgoCDWatcher already stores in
`Environment.metadata.argocd` (about every 60 s on change, at least every 3.5 min). Nothing reaches the cluster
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

Grace periods are overridable per condition in SecurityConfig key `argocd.graceMin` (`{"degraded": 2}`, minutes).
`rawEvent.causes` lists the app's unhealthy resources; for an app-of-apps a child `Application` entry carries the child's
own status and causes. Stale data (no watcher report for 10 min) judges nothing; the per-environment `argocd` source-health row
(lastSeenAt = the watcher's report time) goes stale and the existing stale check raises `source_stale`. An environment with no Argo CD data has no row (`not_configured`).

## `deployment_status` (MCP / agent tool, and `GET /api/environments/:id/deployment-status?app=`)

Input `{ app, environment_id?, expectedRevision?, expectedImage? }`; read tier; an agent sees only environments it is linked to.
Output: verdict (`pending | syncing | progressing | healthy | degraded | failed | stale`) plus `reason`, `ageSec`, desired vs synced revision,
operation phase, health, images, up to 20 resources (unhealthy first, then workloads) and whether the expectations matched.

After a merge: merge -> image build -> GitOps pin PR merged -> poll `deployment_status({ app, expectedImage })` every 30-60 s.
`pending` = Argo CD has not picked up the change yet (it refreshes about every 3 min), `syncing`/`progressing` = keep polling,
`healthy` = done, `degraded`/`failed` = stop and diagnose with `kubectl_logs`; `stale` = the gateway stopped reporting, do not trust the answer.
Stop after about 15 minutes with no `healthy`.
