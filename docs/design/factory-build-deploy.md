# Design: every factory image buildable and deployable (Harbor, convention builds, Orion-made manifests, native restarts)

Status: proposal, revision 5 · 2026-12-13 · docs only. Repo names are the factory's repo names; hosts (`registry.example.com`, `git.example.com`) and addresses are placeholders; nothing here is a real host, address or identifier. Revision 2 followed an independent review of revision 1; revisions 3 and 4 follow its re-reviews (who moves `latest`, what still reaches production unreviewed and how that is decided per build, promotion order, the Argo CD exclude and the hand-applied root app, Argo CD's default role, the token Job, retention).

## 0. Owner decisions (2026-12-13) and what this rests on

- "Any image that the dispatcher creates, or contributes to, should be buildable and deployable."
- Registry: "move away from GitHub and use Harbor" (the cluster's own registry, `registry.example.com`).
- Builds: by convention, from a compose file or a root `Dockerfile`; config can override.
- Deploy: "Orion is becoming a software factory and should be creating the YAML files / PRs for this; I really want it to be `latest`, and the ability to trigger a rolling restart be native here."
- Same day: the agent dispatcher becomes part of Orion, one process (its own design doc, in progress). In this doc "the dispatcher" means that function wherever it runs; the slices below name today's repos and move with it.
- Same day, in the dispatcher (talos-cluster): any repo the dispatcher manages may be auto-merged, behind a standing rule that agent instructions, agent settings and CI are never auto-merged (`AGENT_TRUST_PATHS`); `create_repo` creates and onboards repos live.

What exists today, as read for this revision:

- **Harbor** has pull-through cache projects, a `staging` project, an `approved` project, the nodes' pull robot, and weekly Trivy scans. Its **approval flow** (owner, 2026-10-25) says nothing runs before it is scanned and the owner has accepted its risk. The owner copies an approved digest into `approved/`, and manifests reference `approved/<image>@sha256:…`. An admission policy that enforces this is planned, not yet in place. No factory image is in Harbor.
- **The dispatcher's builds** (`builds.py`, the builder VM's service in cloud-init):
  - Images are compose services only, built with `buildx bake -f <compose>`.
  - Images are pushed to ghcr with the one write token, held by the builder VM only.
  - `builder_next` hands the builder each build's images. A baked-in `repos.txt` lists the repos for the nightly build cache.
  - ghcr name patterns are hard-coded in four places: `check_builds_config`, the build service's check, `build-cache.py` and the `repos.txt` line check.
  - `check_builds_config` requires every `repo_images` repo to be in `repo_build_cache`.
  - Builds run only when an orchestrator calls `build_images`.
- **Argo CD:** all of the GitOps repo's `deployments/` is **one** Application (recursive, self-healing) in one project. Argo CD checks actions against `<project>/<app>`, so a permission on that Application covers everything in the cluster.
- **Orion:**
  - `lib/gitops.ts` is the GitOps loop (branch, commit, PR). It decides between merging automatically and asking for review by classifying the manifests, and it merges when that says "auto".
  - `deployment_status` reads the gateway watcher's Argo CD state (`docs/argocd-monitoring.md`). Images there are the spec strings (`…:latest`), never digests. Orion holds no Argo CD token and can trigger nothing.
  - The gateway has a `kubectl_rollout_restart` tool that patches the cluster directly, the non-GitOps path.
  - Orion has two dispatcher clients: `lib/dispatcher-requests.ts` (requests) and `jobs/dispatcher-events.ts`, which follows `/api/v1/events` and stores the events in `DispatcherEvent` (slice E1a).
- **Pull credentials:** apps pull ghcr images with one pull secret, which exists in one namespace. Nodes log in to Harbor through Talos machine config: a hand-applied patch, which containerd reads only after a reboot.

## 1. Goals, scope and non-goals

Goals:

1. Every image in scope (§1.1) is built with `build_images`, by convention, into Harbor, with no per-repo config.
2. Every factory app is deployable: Orion writes its manifests and opens the GitOps PR. Once merged it runs `:latest` and follows new builds, within the guard rails of §5 and §6.
3. A rolling restart is a native Orion action (UI and MCP) through Argo CD, scoped to factory apps only. Nobody runs `kubectl` (the owner's GitOps-only rule).
4. Rollback is one action, without a PR, to a build the factory actually published.
5. Every behaviour is a runtime admin setting with a bootstrapped default. A fresh install gets everything except credentials an admin supplies once (§6.3).

### 1.1 Scope: every image the factory builds or contributes to

| Image | Built by today | Runs on | Target |
|---|---|---|---|
| Repos the dispatcher manages (arcnext, mtg-deckbuilder, created repos) | dispatcher builder → ghcr (arcnext), by hand (mtg-deckbuilder) | cluster | Harbor `factory`, deployed by Orion (§4) |
| orion-web (web, gateway, executor) | GitHub Actions → ghcr | a docker-compose host | Harbor; deploy stays the host's compose (the gateway's docker watcher) unless the owner moves it (§9.2) |
| agent-dispatcher, agent images | by hand / builder → ghcr, digest-pinned in cluster manifests and cloud-init | cluster, agent VMs | Harbor, still digest-pinned (control plane: not `:latest`) |
| Other apps that pull ghcr today | various | cluster | listed in the M slices; each moved or confirmed out of scope |

The ghcr write token is retired only after every row has moved.

Non-goals: no CD system beside Argo CD; no change to who merges the GitOps repo (the owner); Orion still writes no code; no multi-cluster.

## 2. Registry: Harbor

### 2.1 Projects and robots

- Project `factory` (private). Image names:
  - `factory/<repo>` for a repo with one image;
  - `factory/<repo>-<service>` for a repo with several;
  - `factory/<repo>-buildcache` for its build cache.
  - Control-plane images keep their own names under `factory/`, and stay digest-pinned (§1.1).
- Robots, each in Vault only:
  - `factory-push`: push and pull on `factory`, held by the builder VM only. This is the boundary the ghcr write token has today; agents never get it.
  - `factory-pull`: pull on `factory`, rendered as a per-namespace image pull secret (§4.2). New namespaces need no node change and no reboot.
  - `factory-retag`: `artifact:read`, `tag:create`, `tag:delete`, `artifact-label:create`, `artifact-label:delete` and `repository:pull` on `factory`, and **no `repository:push`** (the label permissions are for `pinned`, §2.2). It can move a tag between existing artifacts but cannot upload content. Held by the gateway only; it promotes `latest` (§5.3) and rolls back (§5.4), always by a digest recorded in `FactoryBuild`, never by resolving a tag.
- Configured idempotently by Harbor's existing config job.

### 2.2 Tags and retention

- **The builder pushes the commit sha tag only** (full 40 characters; 64 in SHA-256 repos), **never `latest`**. `latest` is moved by Orion alone, after the policy of §6.1 passes (§5.3). A build that fails the policy, or isn't reviewed, never becomes `latest`, so a reschedule can't run it, and a held app really stays where it is.
- **A sha tag that already exists** (a retry after one service of a multi-service build pushed and another failed): the builder reuses that artifact's digest for that service without rebuilding. It never overwrites the tag, and only it holds push.
- **Retention:**
  - On factory app repositories: keep the newest N sha-tagged artifacts (setting, default 20), plus `latest`, plus every artifact labelled `pinned`. Orion labels an artifact when an app is pinned to it, and refuses to pin outside the retention window.
  - Control-plane repositories (digest-pinned in cluster manifests and cloud-init, §1.1) are exempt.
  - `*-buildcache` repositories keep every tag (one per service); Harbor's garbage collection clears untagged artifacts.
- **Immutability:** none. Harbor's retention skips immutable tags (verify in H1); the builder's never-overwrite rule takes its place.
- **Scanning:** Trivy on every push. The scan is asynchronous: Orion waits for its result and fails closed (§5.3). Harbor's per-project "prevent vulnerable images from running" stays off, because it also blocks node pulls, rollbacks included.

### 2.3 The approval flow

The approval flow's rule, that nothing runs before the owner has accepted its risk, and `:latest` cannot both hold for factory apps. §9.1 asks the owner to choose. This design assumes **option A** below, the closest to the owner's "I want it to be latest"; the others change §5 and §6.

- **A. Factory images are a separate class.** `factory/` images run as `:latest`. In place of the owner's per-image approval they get an automated policy (§6.1: the build comes from a merged default branch, the scan passes, and the rules for build files). The planned admission policy carves out `factory/` for factory namespaces only.
- **B. Orion approves by policy.** After the scan passes, Orion copies the digest to `approved/factory/<repo>`. Manifests stay digest-pinned, and every deploy is a GitOps PR (no `:latest`).
- **C. The owner approves each build.** Orion offers "approve and roll out" per build. `:latest` moves only on approval.

## 3. Builds

### 3.1 Which repos, and the builder

- **Builds:** `build_images(repo)` accepts every repo the dispatcher manages. `builder_next` already carries each build's images, which the dispatcher derives by convention (§3.2) unless `repo_images` overrides them.
- **Nightly build cache:** the builder fetches the list from the dispatcher (`GET /builder/repos`, its own credential, from its own VM address) instead of `repos.txt`. A new repo is buildable once it is onboarded, with no VM roll.
- **Registry patterns:** the four hard-coded ghcr checks become Harbor's (registry host and project as settings), and `check_builds_config`'s cache rule is relaxed for convention repos.

### 3.2 What to build, and its names

1. **A compose file at the root:** each service with `build:` is an image (as today, `buildx bake -f <compose>`).
2. **Otherwise a root `Dockerfile`:** the builder generates a one-target bake file (target `app`, context `.`, no secrets, no ssh). It runs through the same checks a compose file gets (no build secrets, no ssh mounts, no `x-bake` overrides).
3. **Otherwise not buildable:** `build_images` says so.

`repo_images` stays as an override.

### 3.3 Access

The builder clones over SSH with a read-only deploy key. `create_repo` adds it to every repo it creates. For configured repos it's a one-time step (done for arcnext, needed for mtg-deckbuilder).

### 3.4 When a build runs, and its events

- **Trigger:** manual (`build_images`) as today, plus a per-repo setting "build on default-branch merge" (default off; on when a `FactoryApp` has auto-restart on). The dispatcher sees its own merges (GATE_MERGED), and a poll catches the owner's (setting, default every 5 minutes).
- **Events:** `images_queued`, `images_building`, `images_published` (with the digest per image) and `images_failed`, as today. "Published" now means pushed under the sha tag; `latest` moves only through §5.3.
- **Ingester:** Orion has one (§7, slice E1a). It follows `/api/v1/events` with a stored cursor, reconnects, and dedupes by `(stream, seq)`. For each `images_published` or `images_failed` event it reads `/api/v1/builds/<build_id>` and records the build (repo, sha, digests) in the `FactoryBuild` table, which rollback (§5.4) checks against. A read that fails is logged. An hourly catch-up (and one at worker start) reads the builds (at most 20 per pass) of stored image events from the last 30 days that have no record yet, including events stored before this table existed (slice E1b).

## 4. Deploy: Orion makes the manifests

### 4.1 The app record

A factory app (`FactoryApp`, admin-edited, seeded empty) records:
- repo, environment and namespace (`factory-<app>`, so the AppProject's destination `factory-*` covers every app without editing it, labelled with the cluster's PodSecurity level);
- hostname, port, image service(s), resources, replicas, readiness and liveness probes (required);
- env vars (a ConfigMap) and secret keys;
- options: Postgres (StatefulSet on an approved, digest-pinned image), OIDC login, persistent volume, auto-restart (§5.3).

NetworkPolicy isn't a boundary on this cluster (its CNI ignores it), so isolation rests on namespaces, PodSecurity and credentials.

### 4.2 Manifests and the per-app Argo CD Application

Orion renders the app into the GitOps repo at `deployments/factory/<app>/`:

Paths below are under the environment's **factory base path** (a setting, `deployments/factory` for the cluster's repo), derived together with the root app's source path and the exclude, since Orion's environment scaffold uses another layout.

- **`deployments/factory/<app>/application.yaml`:** an Argo CD `Application` `factory-<app>`, in the `argocd` namespace (Argo CD only reads Applications there, and in the namespaces listed in its config), in AppProject **`factory`**.
  - The AppProject is defined under `deployments/` so it's synced. It's limited to the GitOps repo as its only source (`sourceRepos`), to destinations `factory-*`, and to a resource whitelist: Deployment, Service, Ingress, ConfigMap, ExternalSecret, StatefulSet, PVC. No cluster-scoped kinds.
  - The root Application syncing child Application objects has a precedent here: Harbor's Application.
  - Each app's Application either carries Argo CD's resources finalizer or doesn't, as a per-app setting (§9.11). With it, deleting the app's folder deletes its resources, PVCs included. Without it, they're orphaned.
- **`deployments/factory/<app>/namespace.yaml`:** the Namespace with its PodSecurity labels. Namespace is cluster-scoped, so the root app syncs it, outside the app's directory, in an earlier sync wave than the app's Application (so the child's first sync finds it).
- **The root app excludes the app directories:** `directory.exclude: 'factory/*/app/*'`. The glob is matched against file paths relative to the root app's source path (`deployments`). Verify it with a test render (`argocd app manifests`), because a wrong pattern makes both Applications fight over the same resources.
  - The root Application is applied by hand today, and Orion's environment bootstrap (`lib/bootstrap/argocd.ts`) rewrites it without an exclude. So slice A0 changes that bootstrap and the environment repo scaffold in `lib/gitops.ts` to carry the exclude (a fresh install gets it). The bootstrap can create the root Application only when the cluster is already registered in that Argo CD: `argocdRegisterCluster` calls `PUT /api/v1/clusters`, which is not a route (`POST /api/v1/clusters` with `{name, server, config}`). Fixing that is a follow-up.
  - Applying the changed root Application to the live cluster is an owner step, once.
- Restart permissions (§5.1) then scope to `factory/*`, never to the root app.
- **The app's resources** in `deployments/factory/<app>/app/` (synced by `factory-<app>`):
  - **Deployment:** `registry.example.com/factory/<repo>:latest` with `imagePullPolicy: Always`; a rolling update with `maxUnavailable: 0, maxSurge: 1`; the required probes; an annotation naming the factory app.
  - **Service and Ingress.** The ingress class and TLS issuer are environment settings.
  - **ConfigMap.**
  - **ExternalSecret** for the app's keys. The SecretStore name and Vault path prefix are environment settings.
  - **ExternalSecret for the namespace's image pull secret**, from the `factory-pull` robot.
  - **The options' resources.**

It goes through the existing GitOps loop. For factory PRs the policy is forced to **review**, whatever the manifest classifier says (a code change in `gitops.ts`: today it auto-merges on "auto"). The GitOps repo's own CI gate and branch protection also apply, and the owner merges.

A later change to the app record renders a new PR. A hand edit to a rendered file shows as drift in Orion and is never overwritten silently.

### 4.3 Secrets and identity

Orion never writes a secret value into git.
- **Vault keys:** for an app's ExternalSecret, Orion creates the keys it can generate itself (database password, session secret). It uses a Vault policy limited to the factory apps' path prefix, and lists the keys the owner must supply.
- **OIDC login:** this option creates the identity provider's client through its API. The client must set grant types explicitly, because clients created through the API otherwise get none. Its id and secret go to the same Vault path.
- **Credentials this needs** (§6.3): a scoped Vault token, an identity-provider API token, and branch-create rights on the GitOps repo for Orion's git identity.

These steps were done by hand for mtg-deckbuilder (2026-12-12). This makes them part of the factory.

## 5. Rolling restarts and following builds

### 5.1 The restart

- **How it works:** Argo CD's built-in `restart` resource action sets a restart timestamp on the pod template, like `kubectl rollout restart`. That field is not in the desired manifest, so Argo CD doesn't diff it and self-heal leaves it alone. Nothing is applied outside Argo CD.
- **The account:** an Argo CD local account `orion-restart`, with the policy:
  `applications, get, factory/*` and `applications, action/apps/Deployment/restart, factory/*`.
  No StatefulSet restart: databases don't bounce. No sync, no secrets, no delete.
  The account's own grants are those. But Argo CD's RBAC config sets a **default role (`readonly`) that every account gets**. As configured today, this token can therefore also read every Application's live manifests and pod logs, cluster-wide. To scope it really, the default role must be cleared and readonly granted by group instead, which affects users who rely on the default (§9.10).
- **Its token:** goes to Vault, then to the cluster gateway through External Secrets, never to Orion's web app or to agents. Bootstrap is in §6.3.
- **The gateway command:** "restart Deployment W of Application `factory-<app>`". It's a write command under the gateway's existing approval (decision-token) flow, and it's not in the read-only allowlist.
- **The old path:** the existing `kubectl_rollout_restart` tool is refused for namespaces that belong to factory apps, and marked deprecated for the rest. Removing it is a later, separate change.
- **In Orion:** a "Restart" button on the factory app, and an MCP tool `rollout_restart({ app, workload? })`. Tier and roles are admin settings (§9.4).

### 5.2 Verifying what runs

`deployment_status` can't see digests. In slice O3 the gateway's watcher collects `containerStatuses[].imageID` for factory apps' workloads. A restart is verified when every ready pod of the new ReplicaSet runs the expected digest, and the rollout reports Available. Otherwise it's an incident (Orion's existing alerting).

### 5.3 Promotion: following builds (`:latest`)

When `images_published` arrives for a factory app's repo, Orion:
1. **Waits for Harbor's scan** of each published digest, with a timeout. A scan that times out or fails counts as a failed policy: fail closed.
2. **Checks the policy:** §6.1 must pass, and the app must not be held or pinned.
3. **Promotes:** moves `latest` to the recorded digests with the retag robot (see "Order" below).
4. **Restarts** only the Deployments that run built images (when auto-restart is on).
5. **Verifies:** as in §5.2. A failed rollout raises an incident, and the build isn't retried. The owner can roll back (§5.4).

**Order.** "Newer" means a later build record: its creation time (from the dispatcher's build record) with Orion's own insert sequence as the tie-break, stored in `FactoryBuild` (build ids are random UUIDs and can't be ordered). Never commit time or scan time. A queued build moved to a newer head keeps its creation time, which is fine, because a repo has one queued build at a time.
- Builds are evaluated independently. A newer build never waits for an older one's scan, and an older build that's pending or failing never blocks a newer one.
- A build is promoted only if it's newer than the build `latest` points at. Otherwise it's "superseded", and so are pending approvals older than a promoted build. Approving a superseded build is refused; going back is a rollback (§5.4).
- After "release hold" (for instance after a rollback), Orion promotes the newest published build that passes the policy, if any. Otherwise it waits for the next build.

**Multi-service repos.** The builder used to guarantee that `latest` never pairs images from two commits; Orion now moves several tags. Orion moves every service's `latest` for the build, in a fixed order. If any move fails, it moves the ones already moved back to their previous digests, and the build counts as failed. It restarts only after all have moved.

**Tag moves.** H1 verifies whether Harbor's create-tag call moves an existing `latest` in one step. If it needs delete-then-create, that's accepted. A pull in the tiny gap fails and the kubelet retries it with backoff, so the pod recovers by itself. Copying the artifact instead would need push rights, which the retag robot deliberately lacks.

With auto-restart off, Orion still promotes on policy and the next restart picks the build up. "Promote only on approval" makes it option C (§2.3).

**What "held" means:** Orion doesn't promote or restart. Since only Orion moves `latest`, a reschedule, drain or scale-up also stays on the held build. A Harbor outage still leaves rescheduled pods unable to pull (`ImagePullBackOff`). "Pin" renders `@<digest>` through a GitOps PR and labels the artifact against retention, for apps that must survive a Harbor outage or a retag.

### 5.4 Rollback

"Roll back to build `<sha>`" is accepted only for a sha in `FactoryBuild` that this repo published, whose recorded digest still exists in Harbor (retention may have pruned it). Orion then:
1. moves `latest` to that artifact with the retag robot (tag API, no push);
2. holds the app automatically, or the next build would undo the rollback;
3. restarts and verifies.

No PR is needed: the manifest still says `latest`. The action goes in Orion's audit log. "Release hold" resumes following builds.

## 6. Security and guard rails

### 6.1 The automated policy for `:latest` (option A of §2.3)

Orion promotes a build to `latest` (§5.3) only when:
- Trivy has finished, and found no vulnerability at or above a severity setting (default High), unless the owner overrides it for that build;
- and the build's **promotion mode** allows it. Orion decides that **per build, from git history**, not from configuration. Whether a repo is auto-merged lives in the dispatcher's config, can change, and Gitea's branch protection doesn't show it.
  - **owner-merged:** walking the default branch's first-parent line from the last promoted sha to this build's sha, every commit is the recorded merge commit of a PR (Gitea's commit-to-PR lookup) whose `merged_by` is the owner's identity (an admin setting). A merge commit covers everything on its second-parent side, so every change was reviewed by a human, and policy promotion is automatic. Only on repos whose allowed merge styles are merge or squash: with rebase or fast-forward-only merges allowed, a PR's earlier commits aren't recorded merge commits, and those repos stay "approve". The last promoted sha not being an ancestor (a force-push), or the repo's first build, also means "approve". Slice O3 checks that the Gitea version has the commit-to-PR lookup.
  - **approve:** anything else, for instance a PR merged by the dispatcher's merging identity, or a commit with no PR. Orion offers "approve and roll out" for that build (option C for it).
  - **automatic:** the owner explicitly accepts, per app, that changes merged by the dispatcher's gate alone go to production with no human.
  The app's setting is the owner's **ceiling** (`owner-merged-only`, the default, or `automatic`). Orion never assumes a mode the history doesn't show.

**Said plainly:** in a repo the dispatcher auto-merges, an agent's application change is merged on the review gate alone (an Opus review, not a human). With automatic promotion it is then built, promoted and restarted with no human anywhere. Holding build files (Dockerfile, compose, lockfiles) doesn't change that, because application source is the change. So the proposal is: automatic promotion only for builds whose every change you merged, "approve" for any build containing a gate-merged change, and "automatic" only when chosen per app (§9.3).

(Revision 2's condition "the build came from the merged default branch" is dropped: builds only ever take the default branch's head, so it was always true.)

### 6.2 Credentials and their reach

| Credential | Held by | Can |
|---|---|---|
| `factory-push` | builder VM | push and pull `factory/*` |
| `factory-pull` | per-namespace pull secret | pull `factory/*` |
| `factory-retag` | gateway | move tags between existing `factory/*` artifacts |
| `orion-restart` token | gateway | restart Deployments of `factory/*` Applications; plus, until §9.10 is decided, Argo CD's default role (read every app and its logs) |
| Vault (factory prefix) | Orion | write keys under the factory apps' prefix only |
| identity-provider token | Orion | create OIDC clients |

Nothing new reaches agents.

### 6.3 Bootstrap and the steps an admin does once

A fresh Orion install gets the model, templates, settings and slices' code. An admin supplies credentials once:
- the identity-provider token;
- the Vault policy and token (a script in the GitOps repo);
- branch-create rights for Orion's git identity.

The Argo CD account's token comes from a Job in the GitOps repo, so there's no hand-run `argocd account generate-token`:
- **The account:** `accounts.orion-restart: apiKey` is set in Argo CD's config through GitOps.
- **The minter:** the Job logs in as a dedicated minter account whose RBAC is only `accounts, update, orion-restart`, not as admin. The minter's password is **a one-time owner step**: `argocd account update-password` for that account, with the password then put in Vault. Templating Argo CD's own secret with External Secrets isn't an option, because Argo CD keeps its server key and every account's token list in that same Secret, and External Secrets owning it would wipe them.
- **Validate, don't just check presence:** a CronJob, run more often than the expiry margin, validates the stored token (`GET /api/v1/session/userinfo` with it). It mints a new one, with an expiry, when the token is missing, invalid or near expiry: rotating Argo CD's server secret, re-adding the account or expiry all invalidate tokens.
- **Rotation order:** it writes the new token to Vault, waits until the gateway uses it (External Secrets refresh plus reload) or a grace period longer than the refresh interval, and only then deletes the old token id.
- **Writing it:** to Vault through a role that can write only that path (External Secrets only reads), or an External Secrets PushSecret.
- **The gateway** reloads when the secret changes.

Harbor's robots come from its config job.

## 7. Slices (each a small PR; dispatcher and gate as usual)

| # | Repo | Slice | After |
|---|---|---|---|
| H1 | talos-cluster | Harbor: `factory` project, robots, retention; verify retention against immutability | – |
| B2 | talos-cluster | Dispatcher: convention images for every managed repo; Harbor patterns; `/builder/repos`; `create_repo` adds the deploy key | H1 |
| B1 | talos-cluster | Builder VM: Harbor push of sha tags only (no `latest`); reuse an existing sha tag's digest; nightly list from the dispatcher; Dockerfile-only bake file | B2 |
| A0 | talos-cluster + orion-web | AppProject `factory` under `deployments/` (`sourceRepos`, destinations, whitelist); factory base path setting; the root app's exclude (`factory/*/app/*`, verified by a test render); Orion's bootstrap and scaffold carry it; namespace conventions | – · then an owner step: apply the root Application once |
| O1a | talos-cluster | Argo CD `orion-restart` and minter accounts and RBAC (`factory/*`); token CronJob with rotation; Vault write role; External Secrets to the gateway | A0, owner decision §9.10, owner step: the minter's password |
| E1a | orion-web | Dispatcher event ingester (done) | – |
| E1b | orion-web | `FactoryBuild` (done) | E1a |
| O1b | orion-web | Gateway restart command (approval flow), `rollout_restart` tool and button; old tool refused for factory namespaces | O1a |
| O2 | orion-web | `FactoryApp`, templates, rendering (per-app Application, pull-secret ExternalSecret), forced review, drift view | A0 |
| O3 | orion-web | Watcher collects pod image digests; promotion (scan wait, per-build mode from merge history, build order, all-or-nothing multi-service), restart, verification | O1b, E1b, O2 |
| O3b | orion-web | Rollback (published builds only, auto-hold), hold, pin and unpin | O3 |
| O4 | orion-web | Secrets and OIDC client creation for an app (§4.3) | O2 |
| M1 | all | Move mtg-deckbuilder: Harbor image, a `FactoryApp`, rendered manifests compared with the hand-written ones | O2, O3, O4 |
| M2 | all | arcnext; then the control-plane images (digest-pinned); then orion-web's build; then the other ghcr apps; then retire the ghcr write token | M1 |

H1, B2 and B1 make every repo buildable. A0, O1a and O1b give restarts. E1a, E1b, O2 and O3 make deploy native.

## 8. Migration

- **mtg-deckbuilder first.** It's built by hand today and pinned by sha. M1 builds it in Harbor, promotes that first build (a new app has no `latest` until then, and its first Deployment would fail to pull), creates its `FactoryApp`, and renders its app under `deployments/factory/`. The PR shows the rendered manifests next to the existing hand-written ones, which are removed in the same PR.
- **The others follow in M2** (§1.1). ghcr pull access stays until nothing references it. Repos still building to ghcr meanwhile keep their current behaviour (the builder moves their ghcr `latest`); the sha-only rule applies to `factory/` pushes.

## 9. Open questions for the owner

1. **The approval flow (§2.3):** do factory images become a separate class with an automated policy (A, proposed), or should Orion approve by policy with digest-pinned PRs (B), or should you approve each build (C)?
2. **Scope (§1.1):** are orion-web's own images (docker-compose host), the dispatcher and agent images, and the other ghcr apps in scope? Proposed: all move to Harbor; only factory apps run `:latest`.
3. **Supply chain, one linked decision (§6.1):** in repos the dispatcher auto-merges, should a build go to production only after you click "approve and roll out" (proposed)? Automatic promotion would be for repos where you merge, and per app on your explicit choice. Should a scan finding at High or above block promotion (proposed: block, overridable per build)?
4. **Restart permission:** admins, plus agents with approval (proposed), or admins only?
5. **Rollback:** should it hold the app automatically (proposed: yes)?
6. **Build trigger:** should a merge to a factory app's default branch build automatically (proposed: yes when auto-restart is on)?
7. **Argo CD layout:** is one Application per factory app, in an AppProject `factory`, acceptable (needed so restarts can't reach the rest of the cluster)?
8. **Retention:** keep the newest 20 builds per image (proposed)?
9. **GitOps PRs for factory apps:** always reviewed by you (proposed)?
10. **Argo CD's default role:** today every account, the restart one included, can read every app and its logs. Clear the default and grant readonly by group (proposed), or accept the wider reach for the restart token?
11. **Deleting an app:** should removing a factory app delete its resources, volumes included (resources finalizer), or orphan them for you to clean up (proposed: orphan)?
