# Design: the agent dispatcher inside Orion, one process, with its security controls

Status: proposal, revision 1 · 2026-12-13 · docs only. Repo names are the factory's repo names; hosts, users and addresses are placeholders; nothing here is a real host, address or identifier.

## 0. Decision, and what it changes

Owner, 2026-12-13: "Realistically the agent dispatcher function should be in Orion." Then: "I want it to be one process, and we also need to ensure that we can address these security challenges as well."

The approved agent-platform design (2026-11-21) kept the dispatcher a separate service on purpose: calls went only Orion → dispatcher, and the owner's approvals (passkeys) were verified on the dispatcher's own page, because Orion's containers were then host-root equivalent. That separation was the security control. One process removes it. So this design answers one question: **when the process that dispatches agents, gates their PRs, merges, builds and deploys is Orion itself, what stops a compromised Orion?**

The answer, in one line: **Orion is not trusted to enforce its own approvals.** Every consequential action is enforced by a system outside Orion, with credentials Orion holds scoped so that a full compromise of Orion is bounded and recoverable (§3), and the bound is written down (§5).

## 1. What moves into Orion

The dispatcher today is a Python service, about 8,000 lines with 9,400 lines of tests, in the cluster. It:
- **runs agents:** queues tasks, issues per-attempt tokens, and serves the lease protocol to runner VMs and Kasm sessions;
- **gates their PRs:** Opus review, fixes, re-review, merge check, and merges in auto-merge repos;
- **runs the builder's protocol:** builds and image events;
- **vets agent memory PRs;**
- **creates and onboards repos;**
- **takes ORION's fix requests;**
- **serves its MCP and read APIs.**

It holds about fifteen credentials:
- claude-agent's Gitea token (every agent's identity);
- the merging bot's Gitea token;
- the repo-creating token;
- the store of the Claude OAuth token agents receive;
- the Kasm API key;
- the runner, builder and roller credentials (it verifies them);
- the MCP, observer and ORION request tokens;
- an ORION MCP token.

After the move all of this is code inside Orion's worker process, in TypeScript, with its state in Orion's Postgres (§6). The runner VMs, the builder VM and Kasm keep their protocols; only the endpoint moves.

## 2. Threat model

What we defend against, in order of likelihood:
1. **Prompt injection:** agent output, PR text, repo contents and LLM tool results steering Orion's own LLM features into a privileged action.
2. **A bug or vulnerability in Orion's web app** (it has a large surface: UI, APIs, OIDC, integrations).
3. **A compromised dependency** (npm) running inside the process.
4. **A compromised host or container runtime** under Orion.

Today, the same compromise of a single Orion with the dispatcher folded in would give: merging into any repo either Gitea identity can reach; issuing agents the Claude token; starting arbitrary agent runs; building and promoting images; restarting factory apps; creating repos; reading every repo and transcript. That is the problem.

## 3. Controls: who enforces what

Each control names the system that enforces it. None depends on Orion behaving.

### C1. Merges: Gitea enforces them

- **Protected files.** The standing agent-trust paths (agent instructions, agent settings, hooks, CI; the dispatcher's `AGENT_TRUST_PATHS`) become **Gitea branch-protection protected file patterns** on every managed repo. Only the owner can change them. Orion's own hold stays as the friendly path: it tells the owner why a PR waits. Gitea is the wall. The exact semantics for PR merges by a whitelisted merger must be verified (§8.2).
- **Who may merge.**
  - In owner-merged repos, the merge whitelist is the owner only. Orion's identities can't merge there whatever Orion does.
  - In auto-merge repos the merging bot is whitelisted. That's the owner's auto-merge decision, and its reach is bounded by protected files and §5.
- **Two identities, both scoped.**
  - claude-agent can push branches and open PRs, and can't merge anywhere.
  - The merging bot can merge only where whitelisted, and can't push to protected branches.
  - The repo-creating token is an Owner of the factory org only, never a site admin (already enforced).
- **Branch protection itself** is changed only by the owner. Orion's identities aren't repo admins, except the creating bot on the repos it creates. A creation sets protection first, then hands over (as `create_repo` does today), and a periodic check, outside Orion (§3 C6), alerts when protection on a managed repo differs from the expected rule.

### C2. The owner's approvals are the owner's own actions, in the enforcing system

#316's passkey page made sense only in a process outside Orion. Here an approval Orion verifies is no control, because a compromised Orion skips the check. So:
- **Merges the owner must make** (owner-merged repos, held PRs, protected files): the owner merges in Gitea, signed in through the identity provider with a passkey. Orion links there; it can't do it.
- **Deploys the owner must approve** ("approve and roll out", the build/deploy design §6.1): the approval is an action the owner takes, so the credential that performs it isn't Orion's. Options in §8.3. The proposal is that Orion asks, and the owner approves in Harbor: the owner's identity moves `latest`, or copies the digest to the approved project, which is the existing approval flow.
- **Changes to Orion's own policies** (auto-merge repos, budgets, the agent-trust list, promotion ceilings) are in git (the GitOps repo or Orion's config repo), merged by the owner. Orion reads them; it doesn't write them.

Orion's UI still shows every pending decision and links to the place where the owner makes it.

### C3. Deploys: the builder signs, the cluster checks

- The builder VM signs every image it pushes (cosign, keyless or with a key held only by the builder VM). Orion never holds the signing key.
- An admission policy (Sigstore policy-controller or Kyverno) in factory namespaces admits only images signed by the builder. It's enforced by the API server, whatever Argo CD or Orion asks for.
- Orion's promotion and rollback (the build/deploy design §5.3, §5.4) therefore only ever move between artifacts the builder built from a merged default branch. A compromised Orion can't deploy code that wasn't built and signed.
- Orion's Argo CD reach stays restart-only on factory Applications. Its Harbor reach stays tag moves without push.

### C4. Credentials: scoped, outside-held where possible, and short-lived

| Credential | Held by | Scope after the move |
|---|---|---|
| claude-agent Gitea token | Orion (handed to agents per attempt) | push branches and open PRs on managed repos; no merge, no admin |
| merging bot Gitea token | Orion | merge where whitelisted (auto-merge repos); nothing else |
| repo-creating token | Orion | Owner of the factory org only, never site admin |
| Claude OAuth token store | Vault, read by Orion at hand-out | handed only through an attempt-bound, single-use exchange from the agent's VM address; daily usage cap |
| Kasm API key | Orion | the agent pool's user and images only |
| runner, builder, roller credentials | their VMs; Orion keeps hashes | verify only |
| Argo CD restart token | Orion's gateway | restart Deployments of factory Applications |
| Harbor retag robot | Orion's gateway | tag moves on factory images, no push |
| Vault | Orion | read and write only Orion's and the factory apps' paths |
| image signing key | **builder VM only** | (C3) |
| break-glass kubeconfig, admin talosconfig, Vault root, Gitea and Argo CD admin | **never in Orion** | (the infra-manager design's I1) |

Every token Orion holds is rotatable without Orion's help (§3 C7), and all of them come from Vault, not env files.

### C5. The process itself

- **Containment:**
  - non-root, read-only root filesystem, no Docker socket, no host mounts (I1's state, verified in §7);
  - outbound traffic limited to what it needs: Gitea, Kasm, Vault, the object store, Argo CD, Harbor, the model API and the identity provider.
- **Listeners:** the agent and runner port, the MCP port and the web UI are separate listeners with separate auth, as the dispatcher has today.
- **No LLM path to a privileged action.**
  - Merging, approving, handing out credentials, changing policy and creating repos are deterministic code paths with typed inputs. They're never tools an LLM inside Orion can call.
  - The tool registry's scope tests assert this; a new tool in those categories fails CI.
  - Agent-produced text is data everywhere, as the dispatcher already treats it.
- **Dependencies:** pinned lockfile; image digests pinned; the dispatcher's port adds no runtime dependency beyond what Orion already uses, where possible.

### C6. Audit and detection outside Orion

- Every privileged action is appended to a log Orion can write to but not alter: an object-store bucket with object lock, or the SIEM. Privileged actions are merges, credential hand-outs, repo creation, promotions, rollbacks, restarts and policy reads that changed behaviour.
- A small checker outside Orion runs on a schedule. It compares Gitea's merges, branch protection and Harbor's tag moves against that log and the owner's policies, and alerts the owner on a mismatch: a merge with no log entry, a protection rule that changed, a `latest` move to an unsigned artifact.

### C7. Recovery without Orion

A one-page runbook the owner can run with Orion down or hostile:
- remove the merging bot from merge whitelists, or revoke its token;
- revoke claude-agent's token;
- revoke the Argo CD restart token and the Harbor robots;
- rotate the Claude OAuth token;
- stop the runner and builder VMs' leases (their own kill switch).

Each step uses the enforcing system's own admin path, not Orion.

## 4. What the controls change in Orion's design

- **Orion's GitOps loop** (`lib/gitops.ts`) never merges in the GitOps repo; the owner does. This matches the infra-manager design's §5.8, whose dispatcher diff check is now in-process and so isn't a control: Gitea protection is.
- **ORION's self-repair requests** become ordinary internal dispatches, with the same limits and held for the owner.
- **The #316 passkey approval page** is dropped (C2 replaces it).
- **The build/deploy design's approve mode** uses C2's owner action instead of an Orion button.

## 5. Residual risk after the controls

What a full compromise of Orion can still do, and what it can't.

| Can still | Bounded by |
|---|---|
| Merge, in auto-merge repos, changes that touch no protected file | that's the auto-merge decision; C1 protected files, C6 detection |
| Promote to `latest` a build the builder signed, in apps set to automatic | C3 (only signed builds), owner's promotion ceilings in git (C2), C6 |
| Start agent runs and spend usage | the usage cap, the runners' own limits, C6 |
| Hand the Claude token to an agent VM | attempt-bound exchange (C4); rotation (C7) |
| Read managed repos, transcripts, its Vault paths | its scopes (C4) |
| Restart factory apps | Argo CD RBAC (factory only) |

| Can't | Because |
|---|---|
| Change agent instructions, hooks or CI | Gitea protected files (C1) |
| Merge in owner-merged repos, or merge held PRs | Gitea merge whitelist (C1) |
| Deploy an image the builder didn't build and sign | admission policy (C3) |
| Approve on the owner's behalf | approvals are the owner's actions in other systems (C2) |
| Change its own policies | they're in git, merged by the owner (C2) |
| Reach the cluster beyond restarts, Vault root, the host, admin credentials | C4, I1 |
| Hide what it did | C6 |

## 6. The port

**One process:** the dispatcher's functions are ported to TypeScript as modules of Orion's worker. Its state goes into Orion's Postgres (Prisma), and its listeners become routes of Orion's processes.

**Strangler order.** Each step moves one capability behind a switch. The Python dispatcher keeps the rest until it's empty. **A capability moves only after the controls it needs are live.**

| # | Capability | Controls first |
|---|---|---|
| P0 | Event ingester and read API in Orion (already needed by the build/deploy design, E1) | – |
| P1 | State model in Postgres; the dispatcher writes to both for a while | – |
| P2 | Task queue and the lease protocol for runners and Kasm (endpoints served by Orion) | C4 (credentials in Vault), C5 |
| P3 | Review gate up to approval (reviews, fixes, holds) | C5 (no LLM path) |
| P4 | Merges in auto-merge repos | **C1, C6, C7** |
| P5 | Memory vets and merges | C1 (memory repo protection) |
| P6 | Builds, promotion, restarts | **C3**, C6 |
| P7 | Repo creation and ORION requests | C1 |
| P8 | Retire the Python dispatcher | – |

**Parity:** the 9,400 lines of dispatcher tests are the specification. Each slice ports the tests for its capability first, and runs them against the TypeScript code.

## 7. Prerequisites

1. **I1 complete and verified.** The live Orion containers already mount no Docker socket and no `/root` paths. Still to verify: no admin credentials in env or the database, Vault access scoped, the old credentials rotated.
2. **The identity provider issues passkey-backed sessions** for the owner in Gitea and Harbor (C2).
3. **Gitea's protected file patterns behave as C1 needs** for PR merges (§8.2).

## 8. Open questions for the owner

1. **Where the one process runs.** Keep Orion on its current host, with I1 completed? Or move Orion into the cluster as a GitOps-deployed workload with a restricted PodSecurity profile (proposed)? That removes the host path entirely, and puts it next to the agents, the builder and Argo CD.
2. **Gitea protected files as the enforcement for the agent-trust rule (C1).** If Gitea's semantics for whitelisted mergers don't fit, the alternative is no merge rights for the bot on any PR touching those paths, by moving such PRs to a repo-level required review from the owner.
3. **The owner's deploy approval (C2):** approve in Harbor (proposed: copy to the approved project, the existing flow), or a signed approval Orion can't forge (a passkey-signed record that the builder or the admission policy verifies)?
4. **Admission policy engine (C3):** Sigstore policy-controller (proposed: smaller, signature-only), or Kyverno (broader policy)?
5. **The residual risk in §5:** accepted as stated, in particular auto-merge repos merging unprotected changes with no human?
6. **The port:** TypeScript in Orion's worker (proposed), confirming "one process" means one runtime as well as one product?
