# Design: the agent dispatcher inside Orion, one process, with its security controls

Status: proposal, revision 4 · 2026-12-13 · docs only. Repo names are the factory's repo names; hosts, users and addresses are placeholders; nothing here is a real host, address, user or identifier. Revisions 2 and 3 follow adversarial security reviews. Revision 1's "can't" claims mostly failed under a full compromise of Orion; revision 3 closes the token path through the agent session, moves the production approval into admission, and tightens builds, the provisioner and the checker; revision 4 adds the token proxy's isolation conditions, default-deny admission and owner-side approval context.

## 0. Decision, and what it changes

Owner, 2026-12-13: "Realistically the agent dispatcher function should be in Orion." Then: "I want it to be one process, and we also need to ensure that we can address these security challenges as well."

The approved agent-platform design (2026-11-21) kept the dispatcher a separate service on purpose: calls went only Orion → dispatcher, and the owner's approvals (passkeys) were verified on the dispatcher's own page, because Orion's containers were then host-root equivalent. That separation was the security control. One process removes it.

**The principle:** Orion is not trusted to enforce anything that matters. A compromised Orion ignores its own policies, forges its own logs and skips its own checks. So:
1. every consequential action is enforced by a system outside Orion, configured by credentials Orion doesn't hold;
2. Orion's credentials are scoped so a full compromise is bounded, and the bound is written down honestly (§5);
3. where no outside system can enforce something, the design says so and keeps that thing owner-operated.

## 1. What moves into Orion

The dispatcher today is a Python service, about 8,000 lines with 9,400 lines of tests, in the cluster. It:
- **runs agents:** queues tasks, issues per-attempt tokens, and serves the lease protocol to runner VMs and Kasm sessions;
- **gates their PRs:** Opus review, fixes, re-review, merge check, and merges in auto-merge repos;
- **runs the builder's protocol:** builds and image events;
- **vets agent memory PRs;**
- **creates and onboards repos;**
- **takes Orion's own fix requests;**
- **serves its MCP and read APIs.**

It holds about fifteen credentials:
- the agent identity's Gitea token (every agent works as it);
- the merging bot's token;
- a repo-creating token;
- access to the Claude OAuth token agents receive;
- the Kasm API key;
- the runner, builder and roller credentials (it verifies them);
- its API tokens.

After the move these functions are TypeScript modules of Orion's worker, with state in Orion's Postgres (§6). Some credentials **don't** move into Orion: they move out to systems that act without Orion (§3).

## 2. Threat model

In order of likelihood:
1. **Prompt injection:** agent output, PR text, repo contents and LLM tool results steering Orion's own LLM features.
2. **A bug in Orion's large web surface:** UI, APIs, OIDC, integrations.
3. **A compromised npm dependency** running in the process, possibly brought in by an auto-merged PR.
4. **A compromised host or container runtime** under Orion.

The design assumes the worst case: **full control of Orion's process, its database and every credential it holds.**

## 3. Controls

### C1. Gitea enforces merges, and Orion can't reconfigure Gitea

- **No Orion identity is an org Owner or a repo admin**, anywhere. Revision 1 gave the repo-creating token Owner of the factory org. In Gitea that makes it admin of every repo there, able to rewrite branch protection, add deploy keys and webhooks, or delete repos. It's withdrawn.
- **Repo creation moves out of Orion** (it changes the shipped `create_repo`). Orion files a request. A small **provisioner** creates the repo, sets branch protection, adds the agent identity as a writer, then drops its own admin. It's a job outside Orion with its own token, built from an owner-merged repo and running where no Orion identity can reach. The owner can also run it by hand.
  - **It takes only a name and a description from the request.**
  - **Everything else comes from the policy repo, never from the request:** protection, protected patterns, the whitelist (it adds the merging bot only if the policy repo lists the repo as auto-merge), the builder's allowlist and the image map.
  - **It refuses:**
    - names it has ever created or seen, from its own history, since Gitea forgets deleted names (a deleted repo's name would inherit its policy, allowlist and image entries);
    - reserved names;
    - lookalikes of owner-merged repos: same after normalising case, separators and confusable characters, or within edit distance 2;
    - names that already have such entries.

    It never adopts an existing repo, and it keeps a limit per day.
  - **Membership changes later** (the owner lists a repo as auto-merge in the policy repo after creation) are reconciled by the provisioner, driven by the policy repo, never by Orion.
  - **It checks the result** (protection and memberships as the policy repo says), and reports to the owner's alert channel (C6), not only to Orion.
- **Retrofit before P4:** today the merging bot may be an org Owner. The dispatcher's own setup text tells operators to make it one. Every Owner and admin membership of Orion identities is removed before P4, and C6 checks the Owners team.
- **Orion's two Gitea identities:**
  - **Agent identity:** pushes branches and opens PRs; no merge anywhere.
  - **Merging bot:** merges only where whitelisted. Its token has the minimum scopes: repository write, no user or admin scopes, so it can't add SSH keys.
  - Neither is a collaborator with admin rights.
- **Protected file patterns** on every managed repo, set by the provisioner:
  - the agent-trust paths (agent instructions, agent settings, hooks, CI);
  - lockfiles, in owner-merged repos only. In auto-merge app repos a dependency change merges like any other change, and reaches production only through the owner's approval (C3);
  - the files that define Orion's tool registry and its scope tests (in `orion-web`).
- **Admin override off:** `block_admin_merge_override` is set (Gitea 1.23+), so no one can force-merge past protection.
- **How Gitea treats protected files,** from Gitea's code (to be verified on the live version before P4, §8.2): a PR that changes a protected file can't be merged by anyone, whitelisted mergers and the owner included. Direct pushes that touch them are refused. The owner changes such files by pushing directly, if whitelisted to push, or by temporarily lifting the pattern.
- **Gitea matches by path only.** It can't follow what a protected `CLAUDE.md` imports, or what a hook runs, as the dispatcher's own hold does. So the dispatcher's hold stays in Orion as the friendly path. The wall for anything beyond plain paths is **owner-merged repos** (next point and C2).
- **Owner-merged repos.** The merge whitelist is the owner only, and the bot is never on it. These repos must be owner-merged:
  - `orion-web` itself: it defines the process;
  - the policy repo and the skills repo (C2);
  - the agent memory repo;
  - the audit checker's repo (C6);
  - the provisioner's repo.

  Auto-merge stays available for application repos.

### C2. What only the owner can do, the owner does in the enforcing system

- **Policies Orion can't enforce, it can ignore.** Budgets, promotion ceilings, the agent-trust list, charters and locked decisions, required skills and auto-merge membership are applied by Orion's code. A compromised Orion just doesn't apply them. §5 says so. Only policies an outside system enforces count as controls:
  - the merge whitelist and protected files (Gitea, C1);
  - signatures and provenance (admission, C3);
  - the Claude usage cap (only as far as the provider or the runners enforce it);
  - Harbor permissions (C3).
- **Where policies live:** a **policy repo** and a **skills repo**, in an org where no Orion identity has any role (`policy-org`, a placeholder), owner-merged. The **GitOps repo** is owner-merged too; its org (`gitops-org`) is in the same no-Orion-role check (C6). They hold auto-merge membership, promotion ceilings, charters and locked decisions, and the skills agents load. Orion reads them. C6 verifies that no Orion identity holds a role in either org.
- **Approvals are owner actions:**
  - **Merges:** the owner merges in Gitea, signed in through the identity provider with a passkey.
  - **Deploys in approve mode:** the owner copies the digest into Harbor's approved project. That's the existing approval flow, and the retag robot has no rights there (C3). The owner decides from information outside Orion: the image's signed attestation (commit, merged-by) in Harbor, and Gitea's diff from the last approved commit. A compromised Orion's summary can lie; those can't. A small Harbor-side link to that diff makes it one click.
  - **Policy changes:** the owner merges them into the policy repo.

  Orion links to each; it can't perform any of them. The earlier design's passkey page is dropped.

### C3. Builds and deploys: the builder verifies, a separate signer signs, the cluster checks

- **The builder doesn't trust Orion's lease.** Orion only says "build repo R" (and may suggest a sha). The builder then checks for itself, with its own read-only Gitea credential and its own configuration:
  - **the repo** is in the builder's own allowlist, and the image names come from the builder's own repo → image map, not from the lease;
  - **the commit** is the current head of a branch name pinned in the builder's config (`main`), not "the default branch", which a repo admin could change. The builder fetches and builds that exact commit, by commit, not by branch. Older commits aren't built: a rebuild of an old, vulnerable commit would get a new digest and a fresh signature. Legitimate cases fit: a base-image rebuild rebuilds the head, a rollback reuses an already-signed digest, a revert is a new head;
  - **the branch** is protected as expected;
  - **every first-parent commit since the last build it signed for that repo** is the recorded merge commit of a PR (Gitea's PR API, `merge_commit_sha` and `merged_by`, not commit authors), merged by a user allowed for that repo (owner or merging bot, per the policy repo). Rebase merges are disabled on managed repos, because they put agent-authored commits straight onto the first-parent chain. If the builder loses its "last signed" record, it starts from the policy repo's minimum commit.
- **The build sandbox never sees signing material.** Builds run repo code (Dockerfiles), and an auto-merged repo can contain anything. A separate **signer**, a different VM or a process with no route from the build sandbox, signs a provenance attestation (repo, commit, branch, digest), keyless through its own identity or with a key only it holds.
  - **The signer re-checks** the (repo, commit, branch) claim against Gitea with its own read credential before signing. The commit must be on `main`'s first-parent chain, not denylisted, and at or after the minimum and the last signed commit. It doesn't need to still be the head, so a `main` that moved meanwhile doesn't refuse an honest build.
  - **The binding from digest to commit rests on build isolation:** a build that escaped its sandbox into the builder's control process could report a crafted digest. So owner-merged repos (`orion-web` and the other repos in C1) are never built on the same builder as auto-merge repos. Ideally each build gets a fresh VM.
- **Admission:** the cluster's admission policy admits, in factory namespaces, only images whose signed attestation names the repo that matches the image name.
  - **Default deny:** every factory namespace admits only images from Harbor's approved project, by digest, unless the GitOps repo (owner-merged) explicitly marks it as built from an owner-merged repo. Approved-project images got there only through the owner's copy, so auto-merged code reaches production only with the owner's approval, enforced outside Orion. A namespace nobody classified fails safe, and C6 only reports mismatches with the policy repo.
  - **Copies carry their signatures:** the owner's copy into the approved project carries the image's signature and attestation artifacts too, or admission refuses it.
  - A **denylist by commit**, and a **minimum commit per app** (the image's signed commit must have it as an ancestor), both in the policy repo, stop a rollback or a rebuild to a bad commit.
  - Orion's promotion and rollback can therefore only choose among artifacts built from a verified, merged head.
- **Deploy manifests** (an app's image reference, namespace and resources) live in the GitOps repo, which is owner-merged, never in an auto-merge repo, so a bot merge can't repoint an app to another project. C6 checks that each app's namespace policy matches its repo's merge mode.
- **Harbor:** the retag robot has **no rights in the approved project**. Apps in approve mode pull only from the approved project, by digest. C6 checks both.
- **Argo CD:** Orion's reach is restart-only on factory Applications. Factory Applications sit in an AppProject with a resource whitelist (no cluster-scoped kinds) and namespaces with a restricted PodSecurity profile.

### C4. Credentials: what Orion holds, what it never holds

| Credential | Held by | Scope |
|---|---|---|
| agent identity's Gitea token | Orion (handed to agents per attempt) | push branches, open PRs; no merge, no admin |
| merging bot's token | Orion | merge where whitelisted; minimum scopes |
| **Claude OAuth token** | **a proxy on each runner and Kasm VM host, from Vault with its own per-VM role** | it adds the auth header; the agent's Claude Code points at it (`ANTHROPIC_BASE_URL`) and never holds the token. Orion's Vault policy can't read it. Isolation conditions below |
| Kasm API key | Orion | start and stop the agent pool's sessions. It must not be able to make login links or exec into sessions (`get_login` and the like): narrowed, or §5 lists the desktop access it gives |
| runner, builder, roller credentials | their VMs; Orion keeps hashes | verify only |
| Argo CD restart token | Orion's gateway | restart factory Deployments |
| Harbor retag robot | Orion's gateway | tag moves on factory images; no push; nothing in the approved project |
| Vault | Orion | Orion's own paths and the factory apps' paths (read and write) |
| repo provisioner token | **provisioner only** | create repos, set protection (C1) |
| signing key or identity | **signer only** | (C3) |
| builder's read-only Gitea credential | **builder only** | (C3) |
| break-glass kubeconfig, admin talosconfig, Vault root, Gitea and Argo CD admin | **never Orion** | (the infra-manager design's I1) |

**The token proxy's isolation** is what makes the token row hold:
- the proxy and its Vault credential live on the VM host, outside every agent container and Kasm session image;
- the agent user has no sudo, no docker group and no root inside its container;
- the proxy listens on a socket or address only the agent's container reaches;
- it serves only while that VM's lease is active, and never past a maximum attempt length set on the VM itself. Orion grants leases, so a compromised Orion can extend use within that cap, bounded by usage; it still can't read the token.

Any agent may call it as a model endpoint. That's its purpose, bounded by usage. **To test before the gate (§6):** Claude Code on a subscription OAuth token, through `ANTHROPIC_BASE_URL`, with a placeholder token on the client, the proxy rewriting the auth (and OAuth beta) headers, and no local credentials file.

Every credential is **revocable and rotatable through its own system's admin path**: Gitea, Vault, Argo CD, Harbor and Kasm admin, all held by the owner. C7 lists them.

### C5. The process

- **Containment:** non-root, read-only root filesystem, no Docker socket, no host mounts (I1's state, verified before P2).
- **Egress:** limited to Gitea, Kasm, Vault, the object store, Argo CD, Harbor, the model API and the identity provider, by a mechanism that actually enforces it:
  - a host firewall if Orion stays on its host;
  - a CNI that enforces network policy if it moves to the cluster (the current one doesn't).
  Tested in P2.
- **Listeners:** the agent and runner port, the MCP port and the web UI are separate, each with its own auth.
- **What Orion sends a VM is bounded by the agent user's privileges.** The lease's probe commands, the Claude Code version and the profile repo come from an allowlist built into the VM image or config from an owner-merged repo, never from Orion or an auto-merge repo; Orion names an entry and can't supply one. The brief is instructions an agent acts on, so it can make the agent run anything the agent user can run. The bound is that user's privileges (no sudo, no docker, no token: C4).
- **No LLM path to a privileged action.** Merging, approving, handing out credentials and changing policy are deterministic code paths, never tools an LLM inside Orion can call. Scope tests assert this, and the registry and tests are protected files (C1).
- **Dependencies:** lockfiles are protected files in owner-merged repos, and dependency changes in `orion-web` are owner-merged with the rest of it. Image digests are pinned.

### C6. Detection outside Orion

- **What it can see:** Orion writes its own action log, so it can also write a plausible entry for a bad action. Detection therefore rests only on **outside state**: Gitea, Harbor and Argo CD.
- **What it checks:** a **checker**, outside Orion, runs on a schedule. It verifies that:
  - every commit on a protected branch came from a PR merged by a user allowed for that repo;
  - default branches and branch protection match the expected rules;
  - no deploy keys, webhooks or collaborators were added by an Orion identity;
  - no Orion identity has a role in the policy org or the GitOps repo's org;
  - every `latest` points at a signed artifact;
  - nothing in the approved project came from the retag robot.
- **Its credential:** reading protection needs admin rights. The checker's credential is a dedicated admin user whose token has only `read:*` scopes. To verify on the live Gitea: that such a token reads branch protection, deploy keys, webhooks and team membership. If a route needs a broader scope, the doc records which, and why. That user can't sign in and has no usable password (minting tokens needs one). Its secret and the alert channel's secret are outside every Vault path Orion can read or write, so the checker is not a "factory app". It lives in a namespace and repo outside Orion's reach, owner-merged.
  - **A compromised checker** blinds the owner and can read every private repo. That's stated, and it's why the credential is read-only and the checker is small.
- **Alerts** go to the owner through a channel Orion can't touch, not Orion's chat integrations. Its heartbeat goes to an outside dead-man's switch, so silence alerts too.
- **What it can't see:** credential hand-outs, agent runs and repo or transcript reads leave no outside trace. §5 says so.

### C7. Recovery without Orion

A runbook the owner can run with Orion down or hostile:
1. **Cut its reach:**
   - remove the merging bot from merge whitelists, and revoke both Gitea tokens;
   - revoke the Argo CD restart token and the Harbor robots;
   - rotate the Kasm key, the Claude OAuth token and the VMs' Vault roles;
   - stop the runner and builder leases.
2. **Clean up:**
   - remove deploy keys, webhooks and collaborators added by Orion identities;
   - audit and, where needed, revert commits merged since the suspected compromise (C6's report lists them).
3. **Rotate everything Orion could read:** every Vault path in its policy, the factory apps' secrets included.
4. **Rebuild:**
   - Orion from a known-good signed image;
   - its database from a backup taken before the compromise, held in object-locked storage Orion can't delete.

   After a restore, check it for planted state: admin users, API tokens, scheduled jobs.

## 4. What this changes elsewhere

- **The shipped `create_repo`** becomes a request to the provisioner (C1). Until P7, repo creation stays where it is, with the org-Owner risk recorded.
- **Orion's GitOps loop** never merges in the GitOps repo. The GitOps repo is owner-merged.
- **Orion's self-repair requests** become ordinary internal dispatches, still owner-merged (`orion-web`).
- **The factory build/deploy design:**
  - its approve mode is the owner's copy into the approved project;
  - its promotion modes read ceilings from the policy repo;
  - an auto-merged repo's builds reach production only from the approved project, by the owner's copy (C3 admission). Its "automatic" promotion mode exists only for owner-merged repos.

## 5. Residual risk: a fully compromised Orion

**Can still**

| Action | Bounded by |
|---|---|
| **Run arbitrary code in an auto-merge application repo's default branch**: push to a PR branch as the agent identity, then merge as the bot, with no review | that's what auto-merge means once Orion is compromised. Bounded by protected files (C1), owner-merged status for every repo that defines Orion, policy, skills or memory, and admission (C3): such code reaches production only from the approved project, by the owner's copy |
| Push branches into owner-merged repos and open PRs there, to mislead the owner | the owner's review; nothing merges there without the owner |
| Ask for approval with false context (a fake summary or a fake review verdict for a build it merged unreviewed) | the owner approves from information outside Orion: the signed attestation (commit, merged-by) in Harbor, and Gitea's diff since the last approved commit (C2) |
| Ignore every policy only Orion enforces (budgets, ceilings, charters, the agent-trust hold beyond Gitea's paths, required skills) | C1–C3's outside enforcement for the ones that matter |
| Start agent runs and spend usage | the provider's and runners' own limits; C7 |
| Use the agent identity's token, the merging bot's token and the Kasm key, and exfiltrate them | their scopes (C4); rotation (C7). Until the Kasm key is narrowed, it also opens agent desktops |
| Read and write its own and the factory apps' Vault paths, and restart factory apps (swapping their secrets) | Vault policy; Argo CD factory-only restart; the AppProject whitelist and PodSecurity |
| Read managed repos and agent transcripts | its scopes |
| Tamper with its own database and backups | object-locked backups (C7) |
| Hide hand-outs, agent runs and reads | not detectable outside; accepted |

**Can't**

| Action | Because |
|---|---|
| Change agent instructions, hooks, CI, lockfiles in owner-merged repos, or its own tool scopes | Gitea protected files, no admin override (C1) |
| Merge in owner-merged repos: `orion-web`, policy, skills, memory, the GitOps repo | Gitea merge whitelist (C1) |
| Reconfigure Gitea: protection, collaborators, deploy keys, webhooks | no Orion identity is admin or org Owner (C1); C6 |
| Build and sign an unmerged or old commit, another repo's code, or use the signing key | builder builds only the verified head; a separate signer re-checks; owner-merged repos build apart (C3) |
| Put auto-merged code into production without the owner | admission requires approved-project digests for those apps; their manifests are owner-merged (C3) |
| Deploy an unsigned image, or roll back to a denylisted one | admission policy, denylist (C3) |
| Approve on the owner's behalf | approvals are owner actions in Gitea and Harbor (C2) |
| Change the policies outside systems enforce | policy repo in an org with no Orion role (C2) |
| Read the Claude OAuth token | it stays in a proxy the agent can't read; Orion's Vault policy can't; VM inputs are allowlisted data (C4, C5). **Until those are live it can, and the row sits under "can still"** |
| Reach the cluster beyond factory restarts, Vault root, the host, admin credentials | C4, I1 |
| Hide lasting changes to Gitea, Harbor or Argo CD state (a change made and reverted between C6's polls can be missed, except merges, which commit ancestry shows) | C6 |

## 6. The port

**One process:** the dispatcher's functions become TypeScript modules of Orion's worker, its state goes into Orion's Postgres, and its listeners become routes of Orion's processes. The provisioner, the builder's verifier, the signer and the checker are **deliberately not** in Orion (C1, C3, C6).

**Strangler order.** One capability moves at a time behind a switch, and **controls come first**:

| # | Capability moved into Orion | Must be live first |
|---|---|---|
| P0 | event ingester, read API | – |
| P1 | state in Postgres (dual write) | – |
| — | **gate before any credential moves:** I1 verified; C6 checker, alerts and dead-man's switch; C7 runbook rehearsed; the token proxy on the VM hosts (its isolation conditions, and the OAuth-through-proxy test), the VM-side allowlist for lease inputs, agent users without sudo or docker, and the Kasm key narrowed (C4, C5) | – |
| P2 | task queue, lease protocol, the agent identity's token, the Kasm key | the gate above; C5 egress |
| P3 | review gate up to approval | C5 (no LLM path, protected registry) |
| P4 | merges in auto-merge repos | C1 complete: provisioner-set protection, Owner and admin memberships removed, protected files verified on the live Gitea, `block_admin_merge_override` |
| P5 | memory vets and merges | memory repo owner-merged (so P5 vets, and the owner merges) |
| P6 | builds, promotion, restarts | C3 complete: head-only builds, separate builders for owner-merged repos, a signer that re-checks, admission with provenance and approved-project rules, denylist and minimum by commit |
| P7 | repo creation requests, Orion's fix requests | the provisioner (C1) |
| P8 | retire the Python dispatcher | – |

**During the dual run (P1–P7), both processes hold credentials.** Each capability's credential moves with it, and the old process's copy is revoked in the same step, so the overlap is per capability and short.

**Parity:** the dispatcher's 9,400 lines of tests are the specification. Each slice ports its tests first.

## 7. Prerequisites

1. **I1 complete and verified.** Orion's containers already mount no Docker socket and no `/root` paths. Still to verify: no admin credentials in env or the database, Vault scoped, old credentials rotated.
2. **Passkey-backed owner sign-in** to Gitea and Harbor through the identity provider (C2).
3. **Gitea at a version with `block_admin_merge_override`,** with protected-file behaviour tested (§8.2).

## 8. Open questions for the owner

1. **Where the one process runs:** on its current host with I1 completed and a host firewall? Or in the cluster as a GitOps workload with a restricted profile (proposed)? The cluster option needs a CNI that enforces network policy for C5's egress control.
2. **Gitea protected files (C1):** after testing on the live version, are you comfortable that changing a protected file means pushing it yourself, or temporarily lifting the pattern?
3. **Owner-merged repos:** is the list right (`orion-web`, policy, skills, memory, the GitOps repo, checker, provisioner)? Today `orion-web` takes auto-merged agent PRs; that ends.
4. **Auto-merge and production (§4, C3):** do auto-merged repos' builds deploy only from the approved project, by your copy (proposed, enforced by admission)?
5. **Signer:** keyless (the signer's own identity) or a key held only by the signer (proposed: a key, simpler offline)? Should the signer be its own VM (proposed) or a separate process on the builder?
6. **Admission engine:** Sigstore policy-controller (proposed) or Kyverno?
7. **Residual risk (§5):** accepted as stated?
8. **The port:** TypeScript in Orion's worker (proposed), so one process means one runtime too?
9. **Builders:** a fresh VM per build (proposed, stronger), or two long-lived builders, one for owner-merged repos and one for auto-merge repos?
