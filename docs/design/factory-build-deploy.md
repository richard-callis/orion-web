# Design: every factory image buildable and deployable (Harbor, convention builds, Orion-made manifests, native restarts)

Status: proposal, revision 1 · 2026-12-13 · docs only. Repo names are the factory's repo names; hosts (`registry.example.com`, `git.example.com`) and addresses are placeholders; nothing here is a real host, address or identifier.

## 0. Owner decisions (2026-12-13) and what this rests on

- "Any image that the dispatcher creates, or contributes to, should be buildable and deployable."
- Registry: "move away from GitHub and use Harbor" (the cluster's own registry, `registry.example.com`).
- Builds: by convention, from a compose file or a root `Dockerfile`; config can override (owner's pick of the recommended option).
- Deploy: "Orion is becoming a software factory and should be creating the YAML files / PRs for this; I really want it to be `latest`, and the ability to trigger a rolling restart be native here."
- Same day, already built in the dispatcher (talos-cluster): any repo the dispatcher manages may be auto-merged, behind a standing rule that agent instructions, agent settings and CI are never auto-merged (`AGENT_TRUST_PATHS`); `create_repo` creates and onboards repos live.

Read for this: in this repo `lib/gitops.ts` (the GitOps loop: branch, commit, policy, PR), `lib/tools/deployment.ts` and `docs/argocd-monitoring.md` (`deployment_status`, read-only Argo CD state from the gateway's watcher: **Orion holds no Argo CD token and can trigger nothing today**); in talos-cluster the dispatcher's `builds.py` (`build_images`), the builder VM's build service (cloud-init: it builds only repos listed in a baked-in `repos.txt`, compose services only, pushing to ghcr with the one write token), and Harbor's config (pull-through caches, an `approved` project, the nodes' pull robot, weekly Trivy scans; no factory images yet).

## 1. Goals and non-goals

Goals:

1. Every repo the dispatcher manages (configured or created by `create_repo`) can be built with `build_images`, with no per-repo config, and its images land in Harbor.
2. Every app the factory builds can be deployed: Orion writes its manifests and opens the GitOps PR; once merged it runs `:latest` and follows new builds.
3. A rolling restart is a native Orion action (UI and MCP), and can follow a published build automatically, without anyone running `kubectl` (the owner's GitOps-only rule stands).
4. Rollback is one action, without a PR.
5. Every behaviour is a runtime admin setting with a bootstrapped default; a fresh Orion install gets it (standing rules).

Non-goals: no CD system beside Argo CD; no change to who merges talos-cluster (the owner); Orion still writes no code; GitHub (ghcr) stays readable until every image has moved (§8); no multi-cluster.

## 2. Registry: Harbor

- A Harbor project `factory` (private). Images: `registry.example.com/factory/<repo>` for a repo with one image, `.../factory/<repo>-<service>` for several; build cache `.../factory/<repo>-buildcache`.
- Robots, each in Vault and nowhere else:
  - `robot$factory-push`: push and pull on `factory` only, held by the builder VM only (the boundary the ghcr write token has today; agents never get it).
  - The nodes' existing pull robot gains pull on `factory`.
  - `robot$factory-retag` (§6, rollback): pull and push on `factory`, held by Orion's gateway, used only to point `latest` at an older build.
- Tags: every build pushes `<commit sha>` and moves `latest`. A tag-immutability rule covers the sha tags (`[0-9a-f]{7,40}`), never `latest`.
- Retention: keep the newest N sha tags per repository (setting, default 20) plus whatever `latest` points at.
- Scanning: Trivy on push. Whether a Critical finding blocks a deploy is an open question (§9.3).
- Configured idempotently by Harbor's existing config job in talos-cluster.

## 3. Builds

### 3.1 Which repos

`build_images(repo)` accepts every repo the dispatcher manages: its configured repos and the ones `create_repo` made (both are already "onboarded" there). The builder VM stops trusting its baked-in `repos.txt`: it asks the dispatcher (`GET /builder/repos`, its own credential, from its own VM address, the way `/builder/next` works) for the repos it may build, each with its images and cache ref, for both requested builds and the nightly cache run. A new repo is buildable the moment it is onboarded; no VM roll.

### 3.2 What to build, and its names (convention, config overrides)

1. A compose file at the root (`compose.yaml` and compose's other default names): each service with a `build:` is an image, as today.
2. Otherwise a root `Dockerfile`: one service, `app`.
3. Otherwise not buildable: `build_images` says so (`no compose file or Dockerfile`).

Names follow §2. The dispatcher's `repo_images` stays as an override for repos that need other names; arcnext keeps its current names until it moves (§8).

### 3.3 Access

The builder clones over SSH with a read-only deploy key. `create_repo` adds that key to every repo it creates; for configured repos it is a one-time step (already done for arcnext, needed for mtg-deckbuilder).

### 3.4 Events

Unchanged: `images_queued`, `images_building`, `images_published` (digests per image), `images_failed`. Orion already ingests the dispatcher's events (its read-only API).

## 4. Deploy: Orion makes the manifests

### 4.1 The app record

A factory app in Orion (new model `FactoryApp`, admin-edited, seeded empty): repo, environment (the cluster), namespace, hostname, port, image service(s), resources, env vars (ConfigMap) and secret keys (Vault path), and options: Postgres (StatefulSet and Service), OIDC login (an identity-provider client), persistent volume, replicas, auto-restart (§5).

### 4.2 The manifests

From templates kept in this repo (versioned, seeded on install), Orion renders the app's directory in the environment's GitOps repo (`deployments/apps/<app>/`): Deployment, Service, Ingress (TLS by the cluster's issuer), ConfigMap, ExternalSecret (Vault path convention `apps/<app>`), and the options' resources. The Deployment uses `registry.example.com/factory/<repo>:latest`, `imagePullPolicy: Always`, the cluster's Harbor pull secret, and an annotation naming the factory app, so Orion can find it again.

It goes through the existing GitOps loop (`lib/gitops.ts`): branch, commit, PR with the rendered diff and the app record as the description. talos-cluster's `main` is merged by the owner: the policy for these PRs is "owner reviews" (never auto-merge in v1). A later change to the app record renders a new PR; a hand edit in the repo to a rendered file is shown as drift in Orion, not overwritten silently.

### 4.3 Secrets and identity

Orion never writes a secret value into git. For an app's ExternalSecret it creates the Vault keys it can generate itself (database password, session secret) through its existing Vault access, and lists the ones the owner must supply. An OIDC login option creates the identity provider's client and writes its id and secret to the same Vault path. Today these are done by hand (mtg-deckbuilder, 2026-12-12); this makes them part of the factory.

## 5. Native rolling restart

### 5.1 How

Argo CD has a built-in `restart` resource action for Deployments, StatefulSets and DaemonSets: it sets a restart timestamp on the pod template, the same as `kubectl rollout restart`, and Argo CD ignores that drift. That keeps the GitOps-only rule: nothing is applied outside Argo CD, and git stays the source of truth.

- An Argo CD local account `orion-restart`, with an RBAC policy allowing only `action/apps/Deployment/restart` and `action/apps/StatefulSet/restart`, on the factory apps' Applications only (no sync, no get of secrets, no delete). Its API token goes to Vault, then to the cluster gateway (External Secrets), never to Orion's web app or to agents.
- The gateway gets one new command: restart workload W of Application A. It checks W against the factory apps it knows, calls the action, and reports the result.
- Orion: a "Restart" button on the factory app and on its Argo CD app view, and an MCP tool `rollout_restart({ app, workload? })`. Tier and roles are admin settings (default: admins, approval-gated for agents).
- Verification: `deployment_status({ app, expectedImage: <digest> })` after a restart, which already exists.

### 5.2 Following builds (`:latest`)

When `images_published` arrives for a factory app's repo and that app has auto-restart on (setting, per app; default on for new apps), Orion restarts its workloads. The new pods pull the new `latest` (`Always`), and Orion verifies against the published digest. A failed rollout (degraded, crash loop) raises Orion's existing incident and does not restart again for that build.

### 5.3 Rollback

"Roll back to build `<sha>`": Orion points Harbor's `latest` at that sha tag (retag robot) and restarts. No PR, because the manifest still says `latest`; the action is recorded in Orion's audit log. A later build moves `latest` forward again, unless the app is "held" (a per-app switch that stops auto-restart until cleared).

## 6. Security

- Credentials: the push robot only on the builder; the restart token and retag robot only on the gateway, scoped as above; the nodes' pull robot unchanged except `factory` pull. Nothing new for agents.
- `:latest` changes what runs without a PR. That is the owner's choice for factory apps; what limits it is that only the factory's own builder can push to `factory`, only from a gated, merged default branch (dispatcher builds take the default branch's head), and every push is scanned. Apps outside the factory keep their pinned images.
- The standing agent-trust rule covers the build inputs that matter (CI and agent files are never auto-merged); Dockerfiles and compose files are not in it (the owner kept build files out of that rule). §9.4 asks whether factory apps' Dockerfiles should be held.
- Every new setting is admin-editable with a bootstrapped default; a fresh install gets the templates, model and settings (no hand steps beyond the credentials).

## 7. Slices (each a small PR; dispatcher and gate as usual)

| # | Repo | Slice |
|---|---|---|
| H1 | talos-cluster | Harbor: `factory` project, robots, immutability and retention rules; Vault paths |
| B1 | talos-cluster | Builder VM: push to Harbor with the factory robot; fetch the repos it may build from the dispatcher; Dockerfile fallback |
| B2 | talos-cluster | Dispatcher: every managed repo buildable by convention (`/builder/repos`); `create_repo` adds the builder's deploy key |
| O1 | talos-cluster + orion-web | Argo CD `orion-restart` account and RBAC; the gateway's restart command; `rollout_restart` tool and button |
| O2 | orion-web | `FactoryApp`, templates, rendering, the GitOps PR, drift view |
| O3 | orion-web | Auto-restart on `images_published`, verification, rollback and hold |
| O4 | orion-web | Secrets and OIDC client creation for an app (§4.3) |
| M1 | all | Move mtg-deckbuilder: Harbor image, `latest`, a `FactoryApp` record; then arcnext; then retire ghcr pushes |

H1, B1 and B2 make every repo buildable; O1 gives restarts; O2 and O3 make deploy native.

## 8. Migration

mtg-deckbuilder first (built by hand today, `:<sha>` pinned): build it in Harbor, render its app from a `FactoryApp` record, and compare the rendered manifests with the existing hand-written ones in the PR. Then arcnext. ghcr pull access stays until nothing references it, and the ghcr write token is retired with the last move.

## 9. Open questions for the owner

1. Restart permission: admins only, or also agents through an approval (proposed default: admins; agents with approval)?
2. Auto-restart on new builds: default on for new factory apps (proposed), or opt-in?
3. Trivy: block an auto-restart when a new image has Critical findings (proposed: block, with an override per build)?
4. Hold factory apps' Dockerfiles and compose files for the owner like agent files, or not (the owner kept build files out of that rule)?
5. Retention: keep the newest 20 builds per image (proposed)?
6. GitOps PRs for factory apps: always owner-reviewed (proposed), or may the dispatcher's auto-merge cover talos-cluster later?
