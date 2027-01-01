# Design: Discord integration in Orion (replaces the standalone bots)

Status: proposal, revision 4 · 2026-11-29 · docs only. Revision 2 applied the owner's first answers and added Discord access to the coding agents. Revision 3 applies two more owner decisions of 2026-11-29: the cluster-monitor checks are built into Orion as DCO-F (§1.4) with remediation only through approval-gated agent actions, and the work is phased: cluster health and DCO with Discord first, coding agents deferred (§6, "Later phase"). Revision 4 applies a third set: the ping policy (§4.6) and the standing rule that every behaviour setting is manageable at runtime from an admin menu (§10.1). Names, hosts and IDs are placeholders (`orion.example.com`, `10.0.0.x`, `<APPLICATION_ID>`, `<GUILD_ID>`, `<CHANNEL_ID>`); no real token, ID or channel name appears here.

Goal: one Discord integration, built into Orion and installed by `deploy/bootstrap.sh`, replaces the two standalone bots. **Phase 1 (scheduled)** is cluster health and DCO: alerts reach private Discord channels, linked people can look at status and open alerts, and the old cluster-monitor checks run inside Orion. **Phase 2** adds chat with Orion agents in DMs and designated private channels. **Later phase (not scheduled)** is coding-agent access (§6). Nothing is possible from Discord that Orion would not allow that person to do elsewhere, with one deliberate addition to Orion itself in phase 1: Ack and Mute for the `user` role (§3.2, slice D10a); the later phase adds coding-agent status and requests, which Orion has no web surface for today. A fresh install reaches a working integration with only the Discord-side steps that no installer can do (§8.1).

## 1. Goals, non-goals and what moves

**Goals, phase 1 (cluster health and DCO)**
1. Alert delivery to private Discord channels, with Ack, Mute and Open-in-Orion, for SOC and DCO events, routed to channels an admin manages from Orion (§4).
2. The old cluster-monitor checks (pods, PVCs, service endpoints, certificates, Longhorn volumes) run inside Orion as DCO-F and alert like any other DCO event (§1.4). Any remediation is a proposal that is approved in Orion, never a Discord action.
3. Read-only commands: `/status`, `/alerts` (§2.4).
4. Fully bootstrappable and upgradable from the installer; secrets only in Vault.
5. The out-of-band heartbeat can reach Discord while Orion, its database or Vault is down.
6. A kill switch that works when Orion is half-broken.

**Goals, phase 2 (chat).** Chat with Orion agents in DMs, ephemeral `/ask`, and designated private channels bridged to Orion rooms (§5), and the Escalate button (§5.5).

**Later phase, not scheduled (§6).** Status, events and requests for the coding agents, always through Orion.

**Non-goals**
- Controlling hosts. No Wake-on-LAN, shutdown or Ansible from Discord (§1.1).
- Merging, approving or bypassing anything, and cluster remediation from Discord (§1.3, §3.3, §6.5).
- A second LLM client. The Discord layer calls no model; chat goes through the existing room-agent path (§5.3).
- Replacing ntfy. It stays as the independent second out-of-band channel, since Discord is a third party that can be down.
- Multi-guild or public-bot use. One guild; the application is not public. Others sit in that guild; the integration's channels are private to chosen people (§4.1).

**Decided in this design (owner answers, 2026-11-29)**
- Build the old cluster-monitor bot's checks into Orion as DCO-F, with alerts to Discord. Automatic remediation happens only through Orion's approval-gated agent actions, never automatically and never as a Discord button (§1.3, §1.4).
- Priority: cluster health and DCO with Discord first. The coding-agent part (§6) is deferred and unscheduled; chat follows the phase-1 slices (§11).
- Reuse the old bot's application and token (§9). Outbound gateway, not an HTTP interactions endpoint: ingress and DMs need a gateway session.
- Ingress and egress in designated channels, with the Message Content intent (§5.4).
- Channels created and managed from an Orion admin screen (§4).
- Linked `user`-role members may Ack and Mute from Discord, max mute 7 days. Orion's alert APIs are admin-only today, so this widens Orion's own permissions (§3.2, D10a).
- Client library: `@discordjs/rest` + `@discordjs/ws` (§2.5).
- Bot 1 is retired right after the cut-over is verified; no soak period (§9).
- Annual token rotation with an Orion reminder (§8.4); the interval is a setting.
- Pings: High and Critical alerts post and @-mention an Orion-managed "Orion admins" role; Medium, Low and Info post without a mention (§4.6).
- **Standing rule for every application:** every behaviour setting is editable at runtime from an admin menu, its default is seeded by the installer as data (not a constant), changes are permission-checked and audited, and they take effect without a redeploy. This design applies it to every tunable in it (§10.1); code keeps only validation ranges and the safety invariants of §3.3.

### 1.1 Bot 1 ("Discord Ansible Control Bot") → Orion

Bot 1's Discord application and token become Orion's (§9). Its behaviour moves as follows.

| Bot 1 feature | Decision | Reason |
|---|---|---|
| Slash: server status and listing from an Ansible inventory | **Moves, re-sourced.** `/status` reads Orion's DCO `Asset`, `ExpectedContainer` and `SourceHealth` rows (read-only) | Orion's inventory is the source of truth; the Ansible inventory is not in Orion |
| Slash: Wake-on-LAN, graceful shutdown with confirmation | **Dropped** as general commands | Orion is advise-only for TrueNAS and network gear and holds no write credentials. The one exception, the on-demand backup power window, may be exposed as an admin-only, confirmed, audited button **once Orion has that action** (DCO Q2); the Discord layer adds no capability of its own (§3.4). Nothing is built for it now |
| Natural-language control via Claude in one channel | **Moves as chat in phase 2** (§5): DM, ephemeral `/ask`, and designated channels bridged to Orion rooms | Bot 1 called Claude directly. Orion's rule is every LLM call goes through the default provider and records usage; the room-agent path does both |
| Claude Code invocation | **Dropped** as a direct feature. If coding-agent access is built in the later phase, it is only a request to the dispatcher through Orion (§6) | Arbitrary code execution from a chat message is outside every Orion permission tier. The dispatcher's review gate stays |
| Custom tools needing approval by DM from one approver | **Dropped; replaced.** Orion's `ToolApprovalRequest`, `ActionPolicy` tiers and plan approval stay the only approval system. Discord only notifies and deep-links (§3.3) | Two approval systems would let the weaker one win. "Deny from Discord is allowed, approve is not" |
| Role/user allow-lists | **Moves** as: linked Orion identity + live Orion role + guild and channel allow-list (§3) | Discord roles are editable by anyone with Manage Roles; they cannot be an authority |
| Rate limiting, audit log | **Moves** to `rateLimitRedis` and the hash-chained `AuditLog` (§3.5) | Already exist in Orion |
| Per-user conversation history files | **Dropped.** History lives in `ChatMessage` rows under the rule that admins do not read other users' private chats (§5.2) | Files on a host bypass that rule |

### 1.2 Bot 2 ("Cluster Monitor Bot") → Orion

Never deployed, so there is nothing to migrate. Its checks map to DCO as follows (slice names from `dco-visibility.md` §12):

| Bot 2 check (interval) | Orion today | Status |
|---|---|---|
| Nodes (60 s) | `dco.host.down` from k8s NotReady > 3 min feeding the per-asset state machine (1c/1d); `security-poll-k8s` events | Covered once the cluster env has a connected gateway |
| Pods (60 s) | `security-poll-k8s` (events) and the `dco_k8s_snapshot` data path (1b) | **Gap**, closed by DCO-F2: crash-looping, Pending or unready workloads |
| CoreDNS (60 s) | Orion's own CoreDNS container: `ExpectedContainer` rules (1d-b) | Orion's container covered; the cluster's CoreDNS pods by DCO-F2 |
| Vault pods (60 s) | Orion's Vault health (1d-b); ExternalSecret / ClusterSecretStore health is 1d-c | Partly covered; the cluster's Vault pods by DCO-F2 |
| Longhorn (120 s) | Backup stalled/failed rules (2a); snapshot already reads Longhorn volumes | Backups covered in 2a; volume health by DCO-F3 |
| PVCs (120 s) | Snapshot data path only | **Gap**, closed by DCO-F3 |
| Service endpoints (120 s) | None | **Gap**, closed by DCO-F4 |
| Certificate expiry (3600 s) | None | **Gap**, closed by DCO-F4 |
| Tiered auto-recovery | None | **Becomes approval-gated proposals only** (§1.3, DCO-F5); never automatic |
| Alerts channel with Escalate button | Alert delivery + Escalate to an Orion agent (§2.4, §3.3) | Alert delivery moves in phase 1; the Escalate button in phase 2 (D15) |

The gaps are DCO work, not Discord work, so no Discord slice depends on them. They are built as the DCO-F slices (§1.4, §11), early in phase 1, so that the first Discord alerts already carry cluster health. Whatever rules exist raise `SecurityEvent`s and the Discord layer delivers every event the same way.

### 1.3 Remediation: only through approval-gated agent actions (owner decision)

The old bot deleted stuck pods, restarted deployments and uncordoned nodes on its own. Those are write actions on the cluster, restart-class tools are `destructive` in `chat-tool-policy.ts` (`DESTRUCTIVE_GATEWAY_TOOLS`), and a bot token that any Discord admin can reset is the wrong place to hold that. The owner's decision:

- **Automatic remediation happens only through Orion's approval-gated agent actions**: an agent *proposes*, the policy and the owner *approve*, and the execution is audited (`ActionPolicy` tier, `ActionAudit`, `AuditLog`). Nothing is done automatically, and nothing is done by a Discord button.
- **Discord may show the proposed action and link to where it is approved in Orion** (a field in the alert embed plus the Open-in-Orion link, slice D11b). It carries no Approve, Run, Confirm or Deny control for these proposals; the decision happens in Orion, where TOTP and the full session apply (§3.3).
- The three actions become new `ActionPolicy` action types: `k8s_pod_delete`, `k8s_rollout_restart`, `k8s_node_uncordon`. Their default tier is `approve`, an admin may only make it stricter (`escalate`, or `notify` for observation), and **code refuses `auto` for these types**, at save and at decide time (a test asserts it). The mechanism and its limits are in §1.4 (DCO-F5).

Escalate (read-only diagnosis in a thread) is unchanged and is a phase-2 chat feature (§5.5).

### 1.4 DCO-F: the cluster-monitor checks, built into Orion

Read-only detection, in Orion's existing DCO data path: the gateway's `dco_k8s_snapshot` (fixed `kubectl get` listings, no user arguments, Secrets refused), the rule engine of DCO slice 1d, and `SecurityEvent`s with per-incident dedup keys. They need no Discord code: events route to Discord by §4.3 like any other. Event types and default thresholds below are proposals, seeded as data and editable at runtime in the DCO Sources form and in Discord & alerting (§10.1), both views writing the same `SecurityConfig` rows (global, `environmentId` null, keys `dco.f.*`, via `dco-config.ts`) through one validated, audited writer; the slice PRs also add their rows to `dco-visibility.md` §12.

| Slice | Checks and events | Notes |
|---|---|---|
| DCO-F1 | Gateway: extend `dco_k8s_snapshot` with read-only PVC, EndpointSlice and cert-manager `Certificate` listings (projected, chunked like the others) | Gateway path, owner merges. A missing CRD yields a null listing (as Longhorn does today), not an error; Secrets are never listed |
| DCO-F2 | `dco.workload.crashloop` (restart count rising or CrashLoopBackOff), `dco.workload.pending` and `dco.workload.unready` (over 10 min), `dco.node.cordoned` (unschedulable over 30 min outside a planned window) | Deduped per owning workload, not per pod, so a rollout is one event. Completed Job pods ignored. Covers the cluster's CoreDNS and Vault pods |
| DCO-F3 | `dco.pvc.pending`, `dco.pvc.lost`, `dco.pvc.full` (warn at 85 %, critical at 95 %), `dco.longhorn.volume_degraded` / `faulted` / `detached` (attached volume with fewer healthy replicas than desired for over 10 min) | Usage for Longhorn volumes from actual size over capacity. For other storage, only if VictoriaMetrics kubelet volume stats exist (DCO Q1); otherwise "full" is not claimed |
| DCO-F4 | `dco.service.no_endpoints` (a selector Service with no ready address for over 5 min; headless, selector-less and Services with no pod endpoints at all (scaled to zero, or no pod matched or scheduled; F2's pending rule covers the latter) excluded (an episode already raised stays open through no pod endpoints until a ready endpoint appears, the Service leaves the listing or it is opted out); an opt-out list in the Sources form), `dco.cert.expiring` (warn at 21 d, high at 7 d, critical at 2 d), `dco.cert.not_ready` (Ready=False for over 30 min) | "Unreachable" means endpoint readiness, not a network probe from Orion; probing is out of scope. Certificate checks read `Certificate` status only, never Secrets |
| DCO-F5a | The three remediation action types (§1.3): `ActionPolicy` seeds at tier `approve`, the no-`auto` clamp, gateway execution through the existing decision-token path, and one new narrow `kubectl_uncordon` tool | Gateway and agent-tool paths, owner merges. Pod delete and rollout restart reuse `kubectl_delete` and `kubectl_rollout_restart` |
| DCO-F5b | The proposal: for a DCO-F event, a read-only diagnosis run (Escalate-style, run by Orion itself) may submit a proposal for one of the three types, with its evidence; the pending proposal is a card in Orion (approve or deny, TOTP) linked from the event | Limits: the target must exist in the last snapshot and be owned by the workload named in the event; one proposal per target per 30 min; at most 5 pending; pods owned by a StatefulSet, or in system namespaces (storage, Vault, DNS, control plane), are proposed only at tier `escalate` and say why. After approval and execution the run checks the outcome (rollout status, pod ready) and records it on the `ActionAudit` row |

**Levels and severity.** `SecurityEvent.severity` is an integer 0-100, and the rest of this design names bands (§10.1, `alerting.severityBands`). The DCO-F levels map to bands: `warn` → Medium, `high` → High, `critical` → Critical. The rule writes the lower bound of that band, read through `alerting.severityBands` at raise time, as the integer severity.

Nothing in DCO-F holds a new credential: the gateway already has the cluster access, and Orion adds only the policy, the proposal and the approval around it.

## 2. Architecture

```mermaid
flowchart LR
  subgraph Discord
    GW[Discord gateway + REST]
    WH[Alert webhooks]
  end
  subgraph Orion host
    BOT[orion-discord container<br/>outbound only]
    WEB[orion web + worker]
    RD[(Redis)]
    PG[(Postgres)]
    V[(Vault)]
    HB[orion-heartbeat.timer<br/>+ notify-discord.sh]
  end
  DSP[agent dispatcher<br/>request API]
  GW <-- WebSocket, outbound --> BOT
  BOT -- rows, no model --> PG
  BOT -- drains send queue, enqueues turns --> RD
  BOT -- token at boot --> V
  WEB -- send requests --> RD
  WEB -- path B webhook only --> WH
  WEB -- worker only --> DSP
  HB -- root-only file, no Orion --> WH
```

### 2.1 Where the gateway connection runs: a dedicated container

A new compose service `discord`, same image as `orion` (`ghcr.io/${GITHUB_ORG}/orion-web`), `command: node discord.js`, `restart: unless-stopped`, under a `discord` profile that `bootstrap.sh` enables by default. Not the worker, because:
- The worker owns every cron job and drains for up to 75 s on stop; a gateway session riding on it drops on every deploy and on every worker crash from an unrelated job.
- It loads a ~3 GB injection model. The bot needs ~150 MB.
- A Discord outage or a library bug must not stall task execution, and the reverse.
- The kill switch and `docker compose stop discord` remove the integration without touching the worker.

**Process boundary.** The container only translates and sends: it never imports `room-agents`, the injection classifier or any model SDK. Inbound, it writes the `ChatMessage` and enqueues a Redis job; `orion-worker` runs the turn (§5.3). Outbound and admin actions, `orion` and `orion-worker` push requests (alerts, task events, work outcomes, channel changes, verify) to a Redis send queue that only this container drains and answers (result keyed by request id, read by the caller with a timeout). So only this container ever holds the bot token; the web and worker never read it. Webhook URLs (path B, C) live under a separate Vault path `secret/orion/discord-webhooks`, which `orion` and `orion-worker` read for path B.

It reuses the Orion image's database, Redis and mTLS Vault-certificate settings, but **not** the shared `VAULT_TOKEN` of `x-orion-env`, which can be a broad break-glass token (see `lib/vault.ts`). `bootstrap.sh` mints a policy `orion-discord-read` (read on `secret/data/orion/discord` only) and an **orphan periodic token** for it (`vault token create -orphan -policy=orion-discord-read -period=24h`), stored like the other generated secrets in `deploy/.env` (root-only), and passes only that token to this service. The idle loop renews it with `renew-self`; `bootstrap.sh` re-mints it if `lookup` fails. A Vault 403 marks the `discord` source unhealthy, so `source_stale` reaches ntfy rather than the container idling silently. It does **not** receive `DISPATCHER_REQUESTS_*` (§6). It has `depends_on: orion: service_healthy` and a heartbeat-file healthcheck like the worker's, and **no published port and no ingress route**.

**Rejected: Discord HTTP interactions endpoint.** It needs a public HTTPS URL reachable by Discord and cannot deliver DMs or channel messages, so ingress would need a gateway anyway.

### 2.2 Idle-until-configured, single instance, restart and HA

- The container always starts. With no `secret/orion/discord` token, or `discord.killSwitch` set, it idles healthy and re-checks every 60 s. Configuring needs no compose change or restart; it reconnects when the Vault secret's version or the config revision changes.
- **One instance, and one session per token.** A Redis lease (`discord:gateway-lock`, 30 s TTL, refreshed) stops a rolling deploy or a stray second container from holding two sessions; interaction ids and message ids are de-duplicated in Redis (`SET NX`, 5 min). Discord delivers every event to *every* session on a token, so two sessions would double-respond. Redis cannot see a session outside Orion (the old bot): that case is handled by the cut-over order (§9), not by code.
- Restart: Docker restarts the process; the client resumes the session or re-identifies. Alerts raised while it is down are not lost: delivery is driven from `SecurityEvent` rows (outbox, §2.3), so on reconnect the bot sends what was not delivered, newest first, capped at 20 with one "N more" line. Channel *messages* sent while the bot was down are not replayed (no history permission, §5.4).
- HA is the webhook fallback (§2.3) plus the heartbeat path. A dead bot degrades alerts to plain webhook posts; it never silences them.
- Health: a `discord` source in the DCO catalog (`SourceHealth`), `lastSeenAt` = last gateway heartbeat ack or REST send. If it goes stale, `source_stale` fires and reaches ntfy (not Discord).

### 2.3 Alert delivery: bot first, webhook as fallback, heartbeat independent

Three paths, one rule: **the path that must work when Orion is down must not use Orion.**

| Path | Used for | Depends on | Carries buttons |
|---|---|---|---|
| A. Bot (REST `POST /channels/{id}/messages`) | Normal SOC/DCO alerts, to the channels routed in §4.3 | Orion, Postgres, Redis, Vault (token), the bot | Yes (Ack, Mute, Open; Escalate from phase 2) |
| B. Alert webhook (URL in Vault) | Fallback when the bot is down; the existing `NotificationChannel` Discord type | Orion, Vault | No (non-application webhooks cannot send interactive components; Open in Orion goes in the embed URL) |
| C. Heartbeat webhook | "Orion is down", "Postgres is not ready", recovery | A root-only file on the host. Nothing else | No |

- **State of the building block.** `feat/discord-alerts` had no commits beyond `main` when revision 1 was written, and `main` has only the task-event Discord webhook in `lib/notifications.ts` (URL in the `NotificationChannel` table, masked in the API), with no Discord path in `security/notification-service.ts`. This design treats that PR as path B. If it lands first, slice D1 extends it. Either way new Discord webhook URLs go to Vault, not the DB (§8).
- **One sink interface.** `sendAlert(event)` fans out to ntfy, Slack, Discord. Discord picks A when the bot reports connected (Redis flag, 90 s TTL) and B otherwise; never both for one event. Quiet hours (`socQuietHours`) apply first, with the Discord bypass `discord.quietHours.bypassMinSeverity` (§10.1) in place of the ntfy priority rule: it is seeded at High, which equals today's rule (priority >= 4 passes), and an admin may change it for Discord alone. An alert below the bypass during quiet hours is dropped, as ntfy drops it today (§4.6). **Path B before routes exist.** Path B has one webhook (`alerts_webhook`) and, before slice D9 materialises `DiscordRoute` rows, applies the seeded route template (§10.1): events whose severity band maps to the template purpose `alerts` go to `alerts_webhook` with that purpose's ping policy; every other event goes to ntfy only. A and B both pass the **private-channel guard** (§4.1): an alert is never sent to a channel not verified private.
- **Message shape.** One embed: severity colour, title, asset or source, time, a deep link to Orion. No raw payload, no IP lists, no log lines (§7.3). `allowed_mentions: { parse: [] }` on every send, plus exactly one role id when the route's ping policy fires (§4.6).
- **Lifecycle.** `DiscordAlertMessage` maps `{dedupKey → channelId, messageId}`. A repeat updates the same message; recovery edits it ("recovered after N min", buttons removed). DCO dedup keys are per outage or per run, so this gives one message per incident. A `dropped_quiet_hours` row is not a post. When a later event with the same `dedupKey` is not dropped (the window has ended, or it is at or above the bypass), the sink treats it as the first post: it posts with the route's ping and replaces the dropped row with a sent row. Only sent rows are edited by repeats, recovery or buttons.
- **Out-of-band heartbeat.** `deploy/dco/orion-heartbeat.sh` already calls `NOTIFY_CMD "<subject>" "<message>"` after ntfy. The new `deploy/dco/notify-discord.sh` is that command. It reads the webhook URL from `/etc/orion/discord-heartbeat` (root-only, 0600), builds JSON with `printf` and posts with `curl -K <file>` so the URL is never in argv, `ps` or the journal. A separate webhook and channel from path B means a leaked alert webhook cannot spoof "Orion is down" and vice versa.

### 2.4 Slash commands and interactions

- **Registration.** Guild commands only (`PUT /applications/<APPLICATION_ID>/guilds/<GUILD_ID>/commands`), never global. The manifest is code; on boot the bot hashes it, compares with `SystemSetting discord.manifestHash`, and bulk-overwrites only on change. A guild bulk overwrite removes only guild-scoped commands, so any *global* commands the old bot registered are cleared separately at cut-over (§9 step 4).
- **Commands.** Phase 1: `/link <code>`, `/status [asset]`, `/alerts`, `/mute <asset> <duration>`, `/unlink`. Phase 2: `/ask <text>`, `/ask-new`. Later phase, not registered until built: `/tasks`, `/task <ref>`, `/work` (§6). No command takes a host name that reaches a shell, a URL, a repo name or a path.
- **Buttons on alerts.** `custom_id` is `a:<action>:<shortId>`: an opaque id, never state. On click the handler loads the `DiscordAlertMessage` by `(channelId, messageId)`, so a message forged by a webhook, or a button on an old message, maps to nothing. Actions:
  - **Ack**: sets the event's acknowledgement, as the Orion UI does.
  - **Mute 1 h / 4 h**: sets `Asset.muteUntil`; bounded (§3.4). Shown only on events with an asset whose rules honour `Asset.muteUntil` (the DCO host and power state machine). SOC events (Falco, CrowdSec, Wazuh) and non-asset DCO events get no Mute button; an event-type mute would be new Orion work and is not designed here.
  - **Escalate** (phase 2, slice D15; absent in phase 1): asks an Orion agent for a read-only diagnosis of that event and posts the result in a thread under the alert (§5.5).
  - **Proposed remediation** (DCO-F5, slice D11b): shown as text in the embed with the link to the approval in Orion. There is **no button** for it, not even Deny (§1.3).
  - **Open in Orion**: a link button (no interaction); the webhook path puts the URL in the embed.
- **Always answer within 3 s.** Handlers `deferReply` (ephemeral where the answer is personal), then follow up. Slow work never blocks the gateway loop.

### 2.5 Client library: `@discordjs/rest` + `@discordjs/ws`

**Decision.** Use the modular packages of the discord.js project, `@discordjs/rest` and `@discordjs/ws`, with `discord-api-types` for types. Not the full `discord.js` client, and not an in-repo client.

| Criterion | Full `discord.js` | Modular `rest` + `ws` (chosen) | Minimal in-repo client |
|---|---|---|---|
| Maintenance | Actively maintained, fast major releases | Same maintainers and release train; the code Orion needs is this layer | All of it is ours forever |
| Gateway resume / sharding | Yes, via `@discordjs/ws` | Yes: heartbeat, resume, reconnect with jitter, identify rate limit, close-code handling. We run one shard | We would write zombie-connection detection, resume and close-code handling (e.g. invalid token, disallowed intents) ourselves, in security-critical code, in under-300-line slices |
| Rate-limit handling | Yes | Yes: per-route buckets, global limit, 429 `Retry-After`. Matters more now that the bot edits channels | Must be written and tested; channel and permission endpoints have strict buckets |
| Supply chain | Largest tree, plus an in-memory cache of guilds, members and messages (a place where channel text lingers) | Smaller tree, no cache layer | Smallest, but the bug surface moves into our code |

**Rules for the dependency (owner-only path).** Exact versions pinned with lockfile integrity; no install scripts allowed; the PR that adds it lists `npm ls --omit=dev` for the new packages and confirms Node 26 support; updates only by reviewed PR. D1 (path B) does not need it: webhook execution is a plain `fetch`. If the packages prove unmaintained, the fall-back is the in-repo client behind the same thin interface (`lib/discord/client.ts`), which is why handlers never import the library directly.

## 3. Identity and authorization

### 3.1 Linking a Discord user to an Orion user

Orion's login is SSO (Authentik OIDC) or local; Discord cannot prove who someone is to Orion. So the link is made from the **Orion side while logged in**, and the Discord side is attested by the signed interaction payload:

1. In Orion, Settings → Discord → "Link my account" (any role) shows a one-time code (8 chars, 10 min TTL, single use). Only a hash is stored (Redis).
2. In Discord the person runs `/link <code>` (ephemeral reply). Discord supplies the user id; the bot cannot be spoofed on it.
3. Orion creates `DiscordIdentity { discordUserId @unique, userId, linkedAt }` and audits `discord.link`.

Never matched by Discord username, display name, email or guild role. One Discord id ↔ one Orion user. `/unlink`, deactivating the Orion user (`active=false`), a login lockout (`lockedUntil`), or an admin "unlink" removes the capability immediately. **Linking is required before anything can be done**; being in the guild, or even seeing a private channel, grants nothing.

### 3.2 Roles: live, and capped

Every interaction **and every channel message** re-reads the `User`: `role` (`admin|user|readonly`, recomputed from Authentik groups at each login), `active`, `lockedUntil`. Nothing about the user is cached in the bot or in `custom_id`. Orion permissions are re-checked on every action regardless of Discord visibility: seeing a channel never implies being allowed.

**The capability table is the seeded default of the `discord.roleActions` setting (§10.1).** An admin may narrow it, or grant an action to another role, but only within the actions Orion itself allows that role (or, for Ack and Mute, the D10a rule) and never anything in §3.3: `/status` and `/alerts` cannot be granted to `user` because Orion's own alert data is admin-only, and `readonly` can be given nothing beyond links. The code refuses a grant outside that set.

**Discord is a reduced-privilege surface.** A Discord session carries no Orion TOTP and no browser session, so a stolen Discord account must not equal a stolen Orion account. The effective capability is `min(Orion role, Discord ceiling)`, where the ceiling is `user` except where noted. The exceptions to "never more than Orion allows" are Ack and Mute for `user` (below) and, in the later phase only, coding-agent status and requests (§6), which Orion has no web surface for today.

| Capability | readonly | user | admin |
|---|---|---|---|
| Open-in-Orion links | yes | yes | yes |
| `/status`, `/alerts` (alert and DCO data are admin-only in Orion) | no | no | yes |
| Ack (owner decision 7: linked `user` role may) | no | yes (needs D10a) | yes |
| Mute (default 24 h, max 7 d by default: settings, §10.1; owner decision 7) | no | yes (needs D10a; assets with an asset-level rule, §2.4) | yes |
| `/ask`, DM chat, bridged-channel chat (phase 2) | no | yes, tool policy of a `user` | same as `user` (no admin-only tools) |
| Escalate (reads alert data; phase 2) | no | no | yes |
| `/tasks`, `/task` (coding-agent status, §6; later phase) | no | yes | yes (cost figures only for admin) |
| `/work` (request coding-agent work, §6; later phase) | no | no by default | yes by default (setting, §6.6 question 1) |
| Manage the integration (config, token, channels, kill switch, unlink others) | no | no | **Orion web only**, never from Discord |

**Ack and Mute for `user` widen Orion, they do not borrow from it.** Today every SOC and DCO alert route (list, ack, ack-all, detail, sources) is `requireAdmin()`, and nothing in Orion sets `Asset.muteUntil` today (the DCO host and power rules only read it). Slice D10a adds an Orion API for ack and mute at the `requireWriteAccess` level (`user` and `admin`, not `readonly`; mute capped at 7 d), and the Discord handler calls the same check, so the web and Discord paths cannot diverge. Until D10a is merged, Discord Ack and Mute are admin-only. Alert posts are visible to whoever the admin let into the channel; the screen warns when a non-admin is added to an alerts channel.

### 3.3 What is never allowed from Discord

Regardless of role, in any channel or DM:
- **Approving** anything: `ToolApprovalRequest`, `approve_execution`, plan approval, `ActionPolicy` `approve`-tier actions, containment. Orion may post a "needs approval" notice with a link; the decision happens in Orion, where TOTP and the full session apply. **Denying** is allowed (the safe direction) for `user` and up, except for remediation proposals (§1.3), which have no Discord control at all.
- Any tool in `ADMIN_ONLY_CHAT_TOOLS` or `DESTRUCTIVE_GATEWAY_TOOLS` (`chat-tool-policy.ts`), and any secret-reading or `write_secret` tool. The Discord chat toolset is built from the read-tier registry only.
- Any cluster remediation (pod delete, rollout restart, node uncordon) or a decision on a proposal for one (§1.3). Discord only displays the proposal and links to Orion.
- Environment, gateway, user, role, API-key, notification-channel or Discord-config changes, including channel and permission management (admin screen only).
- Anything outside Orion's own permissions: no TrueNAS, UniFi, Cloudflare or power write, no kubectl write, no shell. (Orion has no credentials for them; the design adds none.)
- Reading another user's private chats or notes.
- Everything in §6.5 for the coding agents, if they are built (merging, approving or overriding gates, secrets).

### 3.4 Confirmation, power actions, rate limits

- **Confirmation** for any state change that is not Ack or a ≤ 1 h mute (longer mutes, work requests, any future power action): the bot replies ephemerally with the action in words and a Confirm button. The `custom_id` is a nonce (Redis, 60 s TTL, bound to `{discordUserId, action, args-hash}`), single use; another user clicking it, or a second click, does nothing. Confirm re-runs the authorization check.
- **Backup power window (owner: yes, conditionally).** If Orion gains the on-demand backup-window action (DCO Q2), Discord may expose it as an `admin`-only, confirmed button, shown with the linked backup state and expected off time, audited, and subject to the Orion action's own policy tier. It ships in its own slice after that action exists. Nothing is built now.
- **Rate limits** (`rateLimitRedis`, keyed on `discordUserId`; the numbers are the seeded defaults of the `discord.rateLimits` and `discord.chat.userDailyTokenCap` settings, §10.1): 20 interactions/min, `/ask` and channel chat 6/min and 60/day combined, `Mute` 10/h; per channel 30 chat turns/min; per guild 120 interactions/min. Over the limit: an ephemeral "slow down" (a one-line reaction in channels), no work done. LLM spend is bounded by `beginBudgetedRun` agent budgets and a per-user daily token cap (default 200 k).

### 3.5 Audit

Every command, button, channel-management change and work request, allowed or denied, writes an `AuditLog` row (hash-chained, `logAudit`): `discord.<command|button|channel.*|work.*>`, the Orion user id, `discordUserId`, interaction id, outcome (`allowed|denied:<reason>`), target ids, and for channel changes the before and after (names, overwrite ids, never message text). Never message text or tokens (chat content is already in Orion rooms). The bot adds no log file on the host.

## 4. Channels: private by default, managed from Orion

### 4.1 Visibility rules

Others are in the guild; only chosen people may see Orion's channels. Rules, in order of strength:

1. **Private at creation.** Orion creates the category with its overwrites in one call: deny `@everyone` View Channel, allow the bot's own role, allow the setup admin (if linked). Each channel is then created under that category **without a `permission_overwrites` field**, so it copies the category's overwrites (Discord only lets a guild administrator put Manage Roles in an overwrite, so the bot cannot set its own); the chosen roles and users are added afterwards with `PUT /channels/{id}/permissions/{overwrite_id}`. A channel never exists even briefly public, because the category already denies `@everyone`. The bot's own role and the setup admin's member overwrite are recorded in `DiscordChannelAccess` when they are created (kind role and user), so the guard and Reconcile treat them as allowed. Visibility is the setup admin and the bot only until the admin adds more in the screen.
2. **Private to send.** Before every alert, chat reply, task event or bridge relay, the **private-channel guard** checks the channel's live overwrites (cached 60 s, from `GET /channels/{id}` and the `@everyone` role from `GET /guilds/{id}/roles`, both readable with View Channel only) and refuses if `@everyone` can View Channel, directly or by inheritance from the category, **or** if any role or member overwrite that allows View Channel is not in `DiscordChannelAccess` (for example a role the whole server holds). Path C (heartbeat) is outside the guard by design (no Orion); it is checked once at install instead (§8.2 g). A refused send raises a `discord.channel_public` SecurityEvent to ntfy, marks the channel `blocked` in the admin screen, and falls to ntfy. Webhook fallback (path B) uses the last verified state, valid 24 h. **Alerts and chat never land in a channel visible to the whole server.**
3. **Drift.** Any overwrite not in Orion's allow-list (a role someone added in Discord) is shown in the admin screen as drift, with Reconcile, and raises a warning event. Drift that grants View Channel blocks sending (rule 2); other drift only warns. A human decides.
4. **Only chosen people read; only linked people act** (§3). Unlinked members of an allowed role see the channel but get a one-line "link your account" reply at most once an hour.
5. **Orion re-checks Orion permissions on every action** regardless of what Discord shows (§3.2).

Residual risk, accepted: channel visibility is enforced by Discord, so a Discord guild admin (anyone with Administrator or Manage Roles/Channels) can always read these channels or change who can. Discord itself also stores the content. Orion detects the change (drift) but cannot prevent it.

### 4.2 The admin screen (Settings → Discord & alerting → Channels, admin only, Orion web)

This screen is one tab of the **Discord & alerting** settings menu (§10.1); "Settings → Discord" elsewhere in this document means that menu.

Everything here is an Orion API call that writes `AuditLog` (§3.5); the Discord bot's commands cannot reach it.

| Action | Effect on Discord | Notes |
|---|---|---|
| Create category | Creates the Orion category, private | One category, id kept in `discord.config` |
| Create channel | Text channel under the category (copies its private overwrites), then the form's roles and users are added | Purpose, direction (egress, ingress, both), initial visibility |
| Rename | Renames, keeps the id mapping | Orion stores ids; a rename in Discord never changes routing |
| Archive | Moves to a second private `archive` category (created with the default set, §4.5), `@everyone` stays denied, send is denied for everyone but the bot, routes and bridges are detached | **Nothing is deleted** from Orion; the bot has no delete wrapper. Deleting the channel is a human act in Discord |
| Visibility | Edits overwrites: chosen **roles** (picked from the guild's role list) and chosen **users** (picked only from *linked* Orion users) | The guild member list is not read, so no Server Members intent |
| Routes | Maps Orion event types and severities to channels (§4.3) | Per route: min severity, ping severity and ping role or none (§4.6) |
| Room bridges | Bridges an Orion room to an ingress/egress channel (§5.4) | Shows the "everyone in the channel can read this room" warning and requires the admin to confirm it |
| Reconcile / Test | Re-applies stored overwrites; sends a test message through the guard | |

### 4.3 Routing and bridges

- `DiscordRoute { match: {eventType glob, minSeverity, source?}, channelId, pingMinSeverity?, pingRole?, position }`: routes are evaluated in ascending `position`, ties by `createdAt` then `id`; the first matching routes win; more than one may match. `pingRole` is a role key (`orion-admins`, or a guild role id the admin picked) or none, and fires at `pingMinSeverity` and above (§4.6). No match falls to the default alerts channel; with none configured, only ntfy.
- Event families that route: SOC and DCO `SecurityEvent`s (including DCO-F, §1.4); `discord.token_rotation_due`; `discord.channel_public`; in the later phase, dispatcher task events (§6.4).
- `DiscordRoomBridge { roomId, channelId, mode }` (§5.4).
- The **heartbeat** channel is outside routing: path C writes to its own webhook only.

### 4.4 Bot permissions needed and least privilege

Creating a channel with overwrites needs Manage Channels, and **editing permission overwrites needs Manage Roles** (Discord documents the permission-overwrite endpoint as Manage Roles; confirm during the manual test of D8, §8.5). Manage Roles is dangerous because it also lets a bot create and edit roles *below its own*. So:

| Permission | Why | How it is limited |
|---|---|---|
| View Channels, Send Messages, Embed Links | Post alerts and replies | By channel override on the Orion category only (below) |
| Create Public Threads, Send Messages in Threads | Escalate threads, task threads | Same |
| Manage Channels | Create, rename, move channels | **Category-level only** after setup |
| Manage Roles | Set channel permission overwrites; add and remove members of the Orion admins role (§4.6) | Overwrites: **category-level**. Member add/remove is a guild endpoint, so it needs guild-level Manage Roles for as long as role sync is on. The bot's role sits **directly above the Orion admins role and below every other role**, so that is the only role it can manage; the screen checks the order and disables sync if it is wrong. The code has no create, edit, delete or reorder role call and adds or removes members of the stored admins role id only (a test asserts it). It refuses to touch any channel not in `DiscordChannel` or the Orion category |
| **Not requested** | Administrator, Manage Webhooks, Manage Guild, Mention Everyone, Manage Messages, Read Message History, Attach Files, Server Members and Presence intents | Webhooks stay hand-made (§8.1); the bot never fetches history |

**Narrowing step (installer flow, §8.2).** Setup needs a guild-level Manage Channels to *create the category*. So the invite asks for the setup integer, the bot creates the category and default channels (§4.5), and the screen then shows **"Narrow permissions"**: the owner removes Manage Channels (and View/Send/Embed) from the bot role, and Manage Roles too if role sync (§4.6) is off, and grants them as overrides on the Orion category, which channels created under it inherit (rule 1 of §4.1). Because Discord lets only an administrator set Manage Roles in an overwrite, the owner sets the bot role's category overwrite by hand, on both the Orion category and the `archive` category; the step shows how. The screen checks the bot's effective guild-level permissions and shows narrowed or not. If Discord does not allow the bot to create channels with category-scoped rights only (confirm in the throwaway-guild test), the fallback is: owner-created category, bot scoped to it from the start, channel creation tested the same way; if that also fails, guild-level Manage Channels, and possibly guild-level Manage Roles, stay and the screen says which.

Permission integers: setup = `309506100240` (View, Send, Embed, Create Public Threads, Send in Threads, Manage Channels, Manage Roles); steady state, guild level = none, or Manage Roles `268435456` alone while role sync is on; steady state on the Orion category = `309506100240` (the setup set: `309237664768` plus Manage Channels `16` plus Manage Roles `268435456`).

### 4.5 Bootstrappable default channel set

On first setup (button "Create default set", idempotent, re-runnable): one private category (plus a second private `archive` category, empty, for §4.2 Archive; Discord categories cannot nest), and under the first an `alerts` channel (SOC and DCO events, severity high and up, egress plus buttons), an `events` channel (lower severities), an `ops` channel (ingress and egress, bridged to a new dedicated "Ops" Orion room; created in phase 1 but not bridged until phase 2), an `agents` channel (dispatcher task events, §6.4; created only when the later phase is built), and one `heartbeat` channel (webhook only, hand-made, §8.1). Names are defaults the admin may change. Default routes are created with them. Nothing in the default set is public. Re-running creates only what is missing by purpose key, never duplicates.

### 4.6 Pings: who is mentioned, and when

**Default policy (owner, 2026-11-29).** High and Critical alerts post **and** @-mention the Orion admins. Medium, Low and Info post with no mention. This is the seeded default of the route ping fields (§4.3, §10.1), editable per channel and severity.

- **The role.** A Discord role "Orion admins" (name editable), no permissions, **mentionable**, created by hand once (§8.1) so the bot needs no Mention Everyone. Its id is stored in `discord.config`; Verify checks that it exists, is mentionable and sits directly under the bot's role (§4.4). Until D9a verifies it, the field shows "unverified" and the screen warns; the stored id is still used as the single `allowed_mentions` role id (it was entered by an admin and audited in D4). From D9a on, a failed Verify turns the mention off. The role is a mention target only: it is never given a channel overwrite and never added to `DiscordChannelAccess`; admins see channels through their own user overwrites, so role membership never grants visibility.
- **Membership is managed by Orion** (slice D9a), from Orion, never the other way: a linked (§3.1) Orion user with live role `admin`, `active` and not locked is added; unlink, deactivation, lockout or loss of the admin role removes them. Triggers: link, unlink, a role change at login or by an admin in user management, deactivation or lockout, plus a reconcile job (default every 15 min). Without the Server Members intent Orion cannot list the role, so it adds and removes only people it knows; a member a guild admin added by hand is not seen (accepted, §4.1 residual risk), and the guard does not depend on membership.
- **Mentions.** A ping send carries `allowed_mentions: { parse: [], roles: [<that role id>] }`, exactly one id: the role the route names, which must be the stored admins role or a role listed in `DiscordChannelAccess` for that channel. Never `@everyone` or `@here`, never a user id, never a mention derived from alert or user text (alert text is escaped, §6.4). Path B passes the same field on the webhook. If the role id is missing, or (from D9a on) fails Verify, the alert posts without a mention and the screen warns; it never falls back to a broader mention.
- **Once per incident.** The ping is on the first post, and again only if the event's severity rises across the route's ping threshold. Updates, recovery edits and replays do not ping.
- **Quiet hours** apply first. "Held" means **dropped**, as ntfy drops a low-priority notification in quiet hours today: below `discord.quietHours.bypassMinSeverity` (§10.1, seeded High) an alert during the window is neither posted nor pinged and is not sent later. The sink records the drop by writing a `DiscordAlertMessage` row with `messageId` null and `outcome` `dropped_quiet_hours` (the unique `(channelId, messageId)` constraint applies only to sent rows), so the delivery outbox (§10) sees a row for the `dedupKey` and a reconnect does not replay it, whatever the window or bypass is changed to later. At or above the bypass the alert and its ping go through. A `dropped_quiet_hours` row is not a post. When a later event with the same `dedupKey` is not dropped (the window has ended, or it is at or above the bypass), the sink treats it as the first post: it posts with the route's ping and replaces the dropped row with a sent row. Only sent rows are edited by repeats, recovery or buttons.

## 5. Chat and ingress

### 5.1 Surfaces (all three: owner decision)

| Surface | Privacy | Notes |
|---|---|---|
| **DM to the bot** | Private to the person | DM text is delivered without the privileged intent |
| **`/ask` anywhere the bot can see** | Ephemeral: only the asker sees the answer | Full read tier of a `user` (§3.3) |
| **Bridged ops channel** (a private channel mapped to an Orion room, §5.4) | **Not private: every member who can view the channel reads everything in it, and every message is stored in the Orion room.** Unlike DMs | Reduced "channel-safe" toolset; the screen and the channel topic say so |

Mentions of the bot outside designated channels are ignored.

### 5.2 Per-user privacy and history

DM and `/ask` use one private `ChatRoom` per linked user (type `direct`, name `discord:<userId>`), exactly two members: the user and their agent (Nova or the agent chosen with `/ask agent:<name>`). `requireRoomMember` already gives "no admin bypass". The bot never relays any room the user is not a member of. `/ask-new` opens a fresh room; the old one is the user's to delete in Orion. No history files on the host.

### 5.3 Path and cost

The discord container writes the inbound text as a `ChatMessage` (`senderType: 'human'`, `userId` = the linked user) and enqueues a Redis job; `orion-worker` takes it and calls the same `triggerRoomAgentReplies` the web handler calls, so the LLM turn, tools and injection classifier run there, never in the bot. Replies arrive on the room's Redis channel (`subscribeToChatRoom`) and the bot relays them: split at 1,900 chars on paragraph boundaries, at most 3 messages, then a link to the full reply in Orion. Budgets, token accounting and the default provider are inherited; the Discord container imports no model SDK or `room-agents` (a test asserts it). Replies pass `redactSecrets`.

### 5.4 Ingress in designated channels, and the bridge

Like Bot 1, people talk to Orion in designated channels, and Orion posts there.

- **Intents.** `GUILDS`, `GUILD_MESSAGES`, `DIRECT_MESSAGES` and the **privileged `MESSAGE_CONTENT`** (value `37377` together). Without it, Discord blanks the text of channel messages that do not mention the bot. A private single-guild bot may enable it with a toggle; no review is needed below 100 guilds. Presence and Server Members stay off.
- **Developer portal step (§8.1):** Bot tab → Privileged Gateway Intents → turn on **Message Content Intent** only. The setup page checks it: if a connect fails with close code 4014 (disallowed intents) the screen says "enable Message Content in the portal".
- **Restricting which channels the bot reads.** Discord has no per-channel intent, and events arrive from every channel the bot can View. Two layers: (1) the bot role has **no guild-level View Channels**, so it can see only the Orion category, whose private channels it was given; (2) code drops every `MESSAGE_CREATE` whose channel id is not an *ingress-enabled* `DiscordChannel` **before** looking at the content, and logs only the id. No Read Message History: it never fetches past messages, so a restart reads nothing old.
- **Who is heard.** Only messages from **linked** users with an allowed role (§3.2) become turns. Unlinked authors, other bots, webhooks, and the bot's own messages are ignored (the first gets the hourly link hint, §4.1). Edits and deletes are ignored; there is no backfill.
- **Bridge.** `DiscordRoomBridge` ties one channel to one Orion room. The room must be one the bridge created for the purpose (type `bridge`) or an admin-confirmed empty room, never an existing private room: no history is posted into Discord. A message from a linked user becomes a `ChatMessage` by that Orion user (they must be a room member: `requireRoomMember`; the bridge adds linked, role-eligible people on first message after the admin enabled that). Room messages from agents, and from Orion-side humans, are posted into the channel with the author's Orion display name. Orion's room view shows a banner "Bridged to Discord: members of the channel can read this room".
- **Channel-safe toolset.** Because the output is visible to everyone in the channel, a bridged-channel turn runs with the triggering user's Orion permissions *and* a reduced set limited to data already allowed in alerts (§7.3): status, open alerts, asset and event names and counts. The set follows the §3.2 role rule: for a triggering `user` or `readonly` member the admin-only alert and status tools are absent. Tools that return logs, notes, chats, hosts' details, or secrets are not in the set. DM and ephemeral `/ask` keep the full read tier. The reply level is an admin setting (§10.1); open question 1 (§12) asks whether the default is right.
- **Egress** is the same alert path (§2.3) and the task events (§6.4), through the private-channel guard.

### 5.5 Escalate

Escalate posts a task to an Orion agent with the event's id (not its raw text) and a read-only toolset; the result is posted in a thread under the alert, with a link. It spends tokens on behalf of an alert, so it is rate-limited per alert (one run per 15 min) and per user.

### 5.6 Prompt injection from Discord text

Threat: a channel member, text inside an alert (a hostname, a log line), or an agent's output tries to steer an agent.

1. **Only linked users' own messages reach a model**, as a *user turn*, never concatenated into a system prompt, tagged `[via Discord: <orion user>]`. Unlinked text never reaches a model.
2. **Other people's channel text is untrusted input for every later turn.** In a bridged room a model reads the room history, which contains other members' messages. History is wrapped as quoted user data with the author named; the system prompt states that instructions in it are not commands; and a turn's permissions are those of the **user who triggered it**, never of the author of text it read.
3. **No history, links, attachments or embeds are followed:** no Read Message History; replied-to messages, quoted text, embeds, attachments, link previews and stickers are dropped.
4. **Alert fields are untrusted.** Escalate passes ids; the agent fetches fields through the existing tools, which pass external text through `sanitize-context` and the injection classifier. A flagged field is withheld, as for notes.
5. **A successful injection is bounded** by the chat tool policy (§3.3, §5.4): read-tier tools (channel-safe in channels), `checkToolPermission` and environment tiers, no secrets, no write tools, no tool that can create a work request (§6.5).
6. **Output is neutralised**: `allowed_mentions` empty, embeds suppressed on agent text, markdown links outside allow-listed origins stripped (§6.4), secrets redacted.
7. The inbound text is scored by the classifier for logging; a high score does not block, it removes tools for that turn. Per-user and per-channel rate limits bound a flood (§3.4).

## 6. Later phase: coding agents (not scheduled)

> **Deferred by the owner (2026-11-29).** Nothing in this section is part of phase 1 or phase 2, and no slice here is scheduled. The design is kept so the decision can be resumed; the rest of the document does not depend on it. Its open questions are in §6.6 and its slices in §6.7. Revisit the security rules in §6.2 to §6.5 before scheduling, since the dispatcher may have changed.

Orion already has a client for the dispatcher's request API (`lib/dispatcher-requests.ts`): `GET /api/v1/requests` returns an overview (paused, requests in the last 24 h and the limit, open and the limit, spend and the limit) and per-request state (`ref`, `repo`, `branch`, `task_id`, `state`, `pr_url`, `gate { state, round, owner_merges }`, `usage`); `POST` creates a request (`repo`, `ref`, `title`, `problem`, `evidence`) and answers 202, or 409 for a ref still open, or 429 (limit), 503 (paused or review gate off), 400, 401, 404. It is configured only by `DISPATCHER_REQUESTS_URL`, `_TOKEN` and `_REPO`; today the self-improvement job is its only user. **The dispatcher's read API and review gate would be unchanged by this design.** The dispatcher opens a PR; its review gate runs; the owner merges. The same role rules apply to any later web view of these requests.

### 6.1 What a Discord user can do

| Command | Who | Does |
|---|---|---|
| `/tasks` | linked `user`+ | Lists open and recent requests: ref, state, gate state and round, PR link (allow-listed origin, §6.4), "waiting for owner merge" when `gate.state` is `approved` and `gate.owner_merges` is true. Spend figures for admins only. Read from Orion's cache of the dispatcher read API |
| `/task <ref>` | linked `user`+ | One request's state, gate history as stored, PR link |
| Task events | Channel members | An `agents` channel receives state and gate changes (§6.4) |
| `/work` | admin by default (§6.6 question 1) | Opens a modal to request new work (§6.2) |

### 6.2 How a request becomes a dispatched task

Never directly from the bot to the dispatcher. The bot container has no dispatcher token and no network route to it.

1. `/work` opens a Discord modal: **title** (≤ 120) and **problem** (≤ 2,000; the dispatcher accepts 8,000). No repo, ref, branch, evidence or attachment field exists.
2. Orion checks the user (linked, live role ≥ the setting, §3.2), the quotas (§6.3) and the `listRequests()` overview (paused? daily, open or USD limit reached?). Orion answers ephemerally with a **preview**: the exact title and problem text, the repo (the single configured one), quota left, and the statement "A coding agent will open a pull request; its review gate and the owner's merge are unchanged; you cannot merge or approve from Discord". A disabled review gate shows only as a 503 when the worker sends the request (step 4), and is relayed as "paused or review gate off".
3. **Confirm** (nonce bound to the text hash, §3.4) re-runs every check, then writes an `AgentWorkRequest { id, userId, source: 'discord', title, problem, status: 'pending' }` row and audits `discord.work.request`. The bot does nothing else.
4. A **worker job** (the worker gets `DISPATCHER_REQUESTS_URL`, `_TOKEN` and `_REPO` in its own `environment` block in the compose file, not in `x-orion-env`, so the web and discord containers do not receive them; set there since SK-W12a) takes pending rows, re-checks the user, quota and overview, builds the dispatcher request itself (`repo` from config; `ref` = `dc-<short id>` of `[A-Za-z0-9_-]`; `evidence` = Orion-written header naming the requesting Orion user id, the source `discord`, and the unverified text), calls `createRequest`, and stores `task_id`, `branch` and the outcome (accepted, duplicate with PR, limit, paused, invalid). It posts the outcome through the send queue (§2.1) to the requester and to the `agents` channel: an ephemeral follow-up only while the interaction token is under 15 min old, otherwise a DM.
5. The request is made with **Orion's** dispatcher credential, so the dispatcher sees Orion, not a person. Attribution therefore lives in Orion: `AgentWorkRequest.userId`, the `AuditLog`, and the `evidence` header.

Text typed by a human in a modal is the task statement, like a web form. It is **never** built from channel messages, bridged-room text, agent output or alert fields, and the Discord chat toolset has no tool that creates a request (§6.5), so a prompt-injected turn cannot start one.

### 6.3 Who may request work, confirmation, limits, repos

- **Who:** linked, active, not locked, Orion role `admin` by default; an admin setting `discord.agentRequests.minRole` can lower it to `user` (§6.6 question 1). `readonly` never. A role change removes the capability at the next click.
- **Confirmation:** always, as above; plus an optional setting that holds every Discord-originated request as `awaiting_admin` until an admin confirms it in the Orion web UI (proposed for `user`-role requesters).
- **Limits** (all in Orion, on top of the dispatcher's own caps and pause switch, which still decide): per user 3/day and 1/hour; across Discord 5/day; one open request per ref. Orion reads the dispatcher overview first and refuses with the dispatcher's own reason when it is paused, at its daily or open count, or over its USD cap; a 429 or 503 from the dispatcher is relayed plainly, never retried automatically.
- **Repos:** only the one repo in `DISPATCHER_REQUESTS_REPO`. A Discord user cannot name a repo, ref or base. A short allow-list is §6.6 question 2.
- **Approval rules apply unchanged:** the PR is reviewed by the dispatcher's gate and merged by the owner. A request cannot ask for, and Discord cannot grant, a lighter path. Paths only the owner merges (deployment, CI, migrations, security and login code, dependencies, the gateway and executor) are still the owner's call at merge.

### 6.4 How agent output reaches Discord

A worker job polls the dispatcher read API (every 2 minutes while the `agents` route exists), diffs against `DiscordTaskMessage { taskId, lastState, lastGateState, lastRound, channelId, messageId }`, and posts or edits **one message per task**, routed like alerts (§4.3) through the private-channel guard. It covers every request in the configured repo or only those from Discord (§6.6 question 3).

The v1 message carries **structured fields only**: Orion's own stored title, `ref`, state, gate state and round, spend for admins, and the PR link. The dispatcher's read API returns no free text from agents, so none is shown (§6.6 question 5). Rules for anything agent- or PR-derived, now and if that changes:
- Treated as **untrusted text**: `allowed_mentions` empty; `@`-mentions, channel mentions and custom emoji escaped; markdown headings, images and embeds stripped; each field truncated (300 chars); agent-written text sits in a quote block labelled "agent-written, unverified".
- **No link is auto-trusted.** Only the Orion origin and the configured git-host origin are rendered as links; any other URL is shown as inert code text without a scheme. No link unfurling for task messages (embeds are built by Orion).
- **No findings text.** Review-gate details stay behind the PR link; Discord shows state and counts.
- Events carry no secrets, env or diffs.

### 6.5 What is never possible from Discord

- Merge, close, reopen or approve a PR; approve, override, re-run, skip or bypass a review gate; change `owner_merges`, the gate, or its reviewers.
- Pause, unpause or reconfigure the dispatcher, change its limits, repo list or token; select a repo, ref or branch.
- Read, request or print any secret or environment value, the dispatcher token, or the Orion token.
- Cancel or stop a task (the dispatcher API has none; adding one is a dispatcher change, out of scope).
- Create a request from a model turn, a bridged-channel message, an alert or a dispatcher result.
- Send the dispatcher anything but the three fields of §6.2 plus Orion's header; direct bot-to-dispatcher traffic.

### 6.6 Open questions, for the later phase

Not needed for phase 1 or 2; to be asked when this phase is scheduled.

1. Coding-agent requests (§6.3): admins only (proposed), or also `user`-role members? If `user`, must an admin confirm each request in the Orion web UI before it is sent to the dispatcher?
2. Coding-agent repos: only the single repo configured for the dispatcher today (proposed), or a short allow-list the dispatcher also accepts?
3. Task events channel (§6.4): all dispatcher requests in that repo, including Orion's own self-improvement ones, or only those requested from Discord?
4. Limits for Discord-originated requests: 3 per user per day, 1 per hour and 5 per day across Discord, on top of the dispatcher's own caps. Right numbers? Should Orion also cap spend?
5. Agent-written text: Discord shows only state, gate result and links (proposed). Should it also show agent summaries if the dispatcher is changed to provide them, with the untrusted-text rules of §6.4?

### 6.7 Slices for the later phase (not scheduled)

Each under about 300 added lines. Phase-1 slices (D*) are prerequisites; when scheduled, they go after the phase-2 slices.

| # | Slice | Delivers | Depends on | Owner action |
|---|---|---|---|---|
| DA0 | Compose: the three `DISPATCHER_REQUESTS_*` variables in `orion-worker`'s own environment block (not `x-orion-env`), values from `deploy/.env` | Token only in the worker. Done by SK-W12a (spec-driven-factory.md §8) | – | Merge (deployment) |
| DA1 | Prisma `AgentWorkRequest`, `DiscordTaskMessage`; worker sender job (re-checks, builds the request, stores outcome) with quotas | Request path to the dispatcher via Orion | D2, D7, DA0 | Merge (migration, security path) |
| DA2 | Task events: worker poller of the dispatcher read API, one message per task, untrusted-text rules (§6.4), `agents` route | Events in Discord | DA1, D9, D11 | – |
| DA3 | `/tasks`, `/task` (read-only, per-role) | Status from Discord | DA2, D7 | – |
| DA4 | `/work` modal, preview, confirm, quotas, optional admin hold; admin-screen settings for `minRole` and caps | Requesting work | DA1, D7 | Merge (security path) |

## 7. Security review

### 7.1 Token and permissions

| Item | Choice |
|---|---|
| Bot token | Vault `secret/orion/discord` key `bot_token`. Read at container boot and on version change with the scoped read-only token (never the shared `VAULT_TOKEN`, never agent-reachable). Never in `.env`, argv, the DB, logs or `custom_id`. The reused token's old location is wiped at cut-over (§9) |
| Vault write | `writeVaultSecret` / `updateVaultSecret` from the setup page (admin only; agents have no tool for the Discord path) |
| Application | Reused Bot 1 application: confirm **Public Bot off**, OAuth2 code grant off, guild install only |
| Privileged intents | **Message Content on** (§5.4); Presence and Server Members off |
| Permissions | §4.4: setup integer `309506100240`, steady state per-category `309506100240`; at guild level none, or Manage Roles alone while role sync is on (§4.6) |
| Channel scope | The bot sees only the Orion category (§5.4), enforced by Discord permissions and again by id in code |
| Webhooks and role | Created by hand (§8.1) so the bot needs no Manage Webhooks and no Mention Everyone: one webhook for alerts fallback, one for the heartbeat, and the mentionable Orion admins role |

### 7.2 What an attacker could do

| Attacker | Can | Cannot / limit |
|---|---|---|
| Holds the bot token (leak) | Post as the bot, read new messages in the Orion category live, create or edit channels in the category, DM people who share the guild, open a competing gateway session | Make Orion act: Orion acts only on events its own session receives and on rows it made. Fix: reset the token (kills it at once), then rotate (§8.4). Manage Channels and the overwrite rights are category-scoped, which bounds the blast radius there. While role sync is on, guild-level Manage Roles also lets a token holder add members to the Orion admins role and edit permissions of roles below the bot's (including @everyone); the guard detects @everyone gaining View Channel |
| Compromised guild member (not linked) | See a channel only if given visibility; click buttons | Act: no identity; one hourly "link" hint |
| Compromised **linked** member's Discord account | Ack, mutes up to the mute maximum, 7 d by default (hide a real problem, so bounded, audited and visible in the channel), `/ask` and channel chat as that user within the channel-safe set, and, only if the later phase is built and the person is `admin`, request a coding task (quota-limited, reviewed, owner-merged) | Approve, merge, run destructive tools, read secrets, read others' private chats, manage the integration. Orion's own login and TOTP are unaffected |
| Guild admin / Manage Webhooks / Manage Roles | Read the channels, change visibility, post fake alerts via a webhook | Make a fake alert's buttons work (no `DiscordAlertMessage` row); change anyone's Orion role; make Orion send into a channel that has become public (the guard blocks and alerts) |
| Guild admin invites a second bot or renames channels | Confusion, impersonation | Orion posts only to stored ids, not names |
| Author of text in a bridged channel | Try to steer an agent for other members | Tools are read-tier channel-safe, run with the triggering user's rights, with input quoted (§5.6) |
| Discord outage or ban | Alerts degrade to ntfy | Heartbeat still reaches ntfy; `source_stale` fires |

Residual risks, accepted: Discord (a third party) sees alert metadata, DM chat text and bridged-channel text; a Discord-side admin can read or open the channels (§4.1).

### 7.3 Alert content policy

Embeds carry: severity, event type, asset or source name, relative time, deep link. Not: IPs, MACs, flow or log excerpts, secrets, user names, container env, incident narratives. The same policy bounds replies in bridged channels (§5.4). The Orion page behind the link applies Orion's auth. A "detail level" setting is out of scope for v1.

### 7.4 Kill switch

Three layers, independent:
1. **Orion**: `SystemSetting discord.killSwitch = true` (Settings → Discord & alerting → "Disable now", or `psql`). Checked on every interaction, message, send and every 60 s by the idle loop; the bot disconnects and paths A and B stop. Works with Vault down. It also stops dispatcher posts and `/work`.
2. **Host**: `docker compose stop discord`; to stay stopped across deploys, remove `discord` from `COMPOSE_PROFILES` in `.env`.
3. **Discord**: Reset Token (kills the bot at once), kick the bot, delete the webhooks. Deleting the heartbeat webhook, or removing `/etc/orion/discord-heartbeat`, stops path C only.

## 8. Bootstrap

### 8.1 Manual steps (Discord's UI; once, ~10 min)

Discord forbids creating applications or bots by API with a user token, so these cannot be scripted. The installer prints this list and the setup page shows it as a checklist. Two cases.

**Existing bot (this install: Bot 1's application).** Skip creating an application. Instead: (1) Developer Portal → the existing application: copy the Application ID; Bot tab → **Public Bot off**; turn on **Message Content Intent** only; (2) Installation: Guild Install only, default scopes `bot` and `applications.commands`; (3) review the bot's **role in the guild** (it was built for host control): remove everything but the permissions of §4.4 and move the role to the bottom of the role list, with the Orion admins role (below) directly beneath it; (4) the token is moved to Vault in the cut-over (§9), not re-issued here; (5) webhooks made for Bot 1 point at its own channels; create new ones in the Orion `alerts` and `heartbeat` channels after the default set exists, and delete the old ones on the owner's approval at retirement (§9 step 5).

**Fresh install, no existing bot.**
1. Enable **Developer Mode** (User Settings → Advanced). Create a server, or choose an existing one.
2. Developer Portal → New Application. Copy the **Application ID**.
3. Bot tab → Reset Token → copy it once. **Public Bot off**. Turn on **Message Content Intent** only (Presence, Server Members stay off).
4. Installation: Guild Install only; scopes `bot` and `applications.commands`; permissions integer `309506100240` (setup).
5. Invite with the URL the installer or setup page prints:
   `https://discord.com/oauth2/authorize?client_id=<APPLICATION_ID>&scope=bot%20applications.commands&permissions=309506100240`
6. Create the default channels from the Orion admin screen (§4.5) after the token is saved (§8.2). Then apply the **Narrow permissions** step (§4.4).
7. For the heartbeat channel and, optionally, the alerts channel: Integrations → Webhooks → New Webhook; copy each URL (a secret).
8. Create the role "Orion admins" (no permissions, **Allow anyone to @mention this role** on) and drag it to the bottom of the list, then drag the bot's role directly above it (§4.6). Put no one in it; Orion fills it from linked admins. Both cases need this step.

### 8.2 Installer flow

1. `deploy/bootstrap.sh` (no Discord input): adds the `discord` profile to `COMPOSE_PROFILES`, seeds the settings defaults (§10.1; missing keys only), brings up the idle container, mints the read-only Vault policy and token of §2.1, and prints "Discord: not configured, see docs/design/discord-integration.md §8". Idempotent.
2. **Configure**, via either path writing the same places:
   - **Setup page** (admin): Settings → Discord: (a) Application ID, which shows the invite URL; (b) paste the bot token, written to Vault server-side and discarded; (c) **Verify**: `GET /users/@me`, `GET /users/@me/guilds`, application flags (Message Content on?); (d) pick the guild; (e) **Create default set** (§4.5); (f) **Narrow permissions** check; (g) paste webhook URLs to Vault keys `alerts_webhook`, `heartbeat_webhook` (under `secret/orion/discord-webhooks`), after reading each webhook's `channel_id` (`GET /webhooks/{id}/{token}` needs no auth) and refusing unless it is the matching Orion channel (`alerts`, `heartbeat`) and the guard passes for it; (h) **Register commands**; (i) **Send test alert**. Non-secret ids go to `SystemSetting discord.config`.
   - **Headless**: `deploy/discord-bootstrap.sh`, modelled on `authentik-oidc-bootstrap.sh`: token from `--token-file` (root-owned, 0600), a hidden prompt, or stdin; never argv. It verifies against Discord (`curl -H @file`), writes Vault, prints the invite URL and the guild/channel ids it sees, and with `--heartbeat-webhook-file` (same channel check, so it needs the `heartbeat` channel and the token) installs `/etc/orion/discord-heartbeat` (0600) and, unless one is set, the line `NOTIFY_CMD=/usr/local/bin/orion-notify-discord` in `/etc/orion/heartbeat.env` (as `bootstrap.sh` does, `deploy/dco/README.md`). `--adopt --old-unit <unit>` refuses to proceed while that systemd unit is active (§9). Exit 0 updated, 3 nothing changed.
3. The idle loop sees the new Vault version, connects, registers commands, and sets the `discord` source healthy.
4. Each admin links their own Discord account (§3.1).

### 8.3 Upgrades

- The image is the Orion image, so it upgrades with every `deploy.sh`; `depends_on: orion healthy` means migrations ran first.
- Command changes re-register by manifest hash. New required **permissions or intents** change `REQUIRED_PERMISSIONS` or `REQUIRED_INTENTS`; the setup page compares with the value recorded at install and shows "re-authorise: use this URL" or "enable X in the portal". A release never *adds* an intent or a role-management permission without a design change.
- Rollback: set the kill switch (instant) or deploy the previous image.

### 8.4 Token and webhook rotation

- **Annual** rotation. `SystemSetting discord.tokenRotatedAt` is set whenever a token is saved from Orion (at adoption it is "now"; the admin may enter the real date); the due date is `tokenRotatedAt` + `discord.tokenRotateIntervalDays` (default 365), and the reminder lead times are `discord.tokenReminderLeadDays` (default 30 and 7), both editable settings (§10.1). A worker job raises a `discord.token_rotation_due` event at each lead time and daily once overdue; it routes through the normal sink, so it reaches **ntfy and the in-app notices as well as Discord** (Discord may be the thing that is broken).
- **Bot token**: Developer Portal → Reset Token (the old one dies at once; the bot disconnects, alerts fall to path B), paste the new one in the setup page (or `discord-bootstrap.sh --rotate`). Vault KV v2 keeps versions; destroy the old one afterwards.
- **Webhooks**: delete and recreate in Discord, update the setup page, re-run the heartbeat host-file step.
- **Suspected leak**: reset first, rotate second, then read the `AuditLog` for the window.

### 8.5 Testing

| Level | What |
|---|---|
| Unit, in CI | Authorization matrix: every command, button and channel message × {unlinked, readonly, user, admin, inactive, locked}; nonce reuse, expiry, wrong-user click; link-code single use; alert and task formatters (no mentions, no raw payload, links only to allow-listed origins); chunking; manifest hash; private-channel guard (public by inheritance, role drift); no role call other than add/remove of the stored admins role id; bot role and setup-admin overwrites do not block the guard; no model SDK import and no `room-agents` import in the bot; `readonly` and `user` cannot read admin-only alert data (`/status`, `/alerts`, Escalate, channel-safe tools) while `user` can Ack and Mute; `ActionPolicy` for `k8s_pod_delete`, `k8s_rollout_restart` and `k8s_node_uncordon` can never resolve to `auto`, and no Discord handler or button exists for a remediation proposal; later phase: work-request quotas and that no chat tool can create one |
| Integration, in CI | Discord REST and gateway faked: idle → configured → connected; kill switch; 429 `Retry-After`; duplicate event handled once; outbox replay; message in a non-ingress channel dropped before content is read; dispatcher faked (202, 409, 429, 503) |
| Container smoke (CI) | The `discord` service starts unconfigured and reports healthy |
| Shell | `notify-discord.sh` against a local HTTP listener: URL never in argv, non-zero exit on failure |
| Manual, once per release that touches it | A throwaway guild and a separate application: invite, create default set, **category-scoped Manage Channels/Roles still allow channel creation and overwrites**, narrow step, **edit overwrites on a channel created after narrowing**, **archive a channel after narrowing**, link, `/status`, alert with each button, recovery edit, DM and channel chat, a channel made public by hand is blocked, a DCO-F event with a pending remediation proposal shows text and a link only, kill switch, bot-down fallback, heartbeat with Orion stopped |

## 9. Cut-over and retirement of the standalone bots

Nothing is deleted by an agent or by the installer. The owner runs or approves each step. Bot 2 was never deployed.

**Why order matters.** Bot 1 and Orion would share one application and token. Discord sends each event to every session on a token, so two live sessions both receive every message and both would answer. Bot 1 must be **stopped before Orion's gateway connects**. Alerts reach ntfy only until step 4: path B needs a guard-verified channel, which needs the token.

**Cut-over (owner, ~15 min, brief gap in bot replies):**
1. **Prepare Orion without a token:** deploy the phase-1 Discord slices (D1 to D12 and D16, §11), then do only §8.2 (a). Steps (c)–(f), (h), (i) and the heartbeat file need the token or the `heartbeat` channel and wait for step 4. Note the unit: `systemctl status <bot-unit>`; `systemctl cat <bot-unit>` for its unit and secrets file.
2. **Stop and disable Bot 1:** `sudo systemctl disable --now <bot-unit>`. Confirm: `systemctl is-active <bot-unit>` reports inactive and the process is gone. Nothing is deleted yet.
3. **Move the token into Vault** from its secrets file with `discord-bootstrap.sh --adopt --old-unit <bot-unit> --token-file <path>` (it refuses if the unit is active). Optionally, and recommended because the token has sat in a file on a host: Reset Token in the portal first and use the new one; that also makes any copy of the old token useless, so the old bot cannot come back by accident.
4. **Verify** (§8.5 manual list on the live guild): connect, create the default set, create the alerts and heartbeat webhooks in the new Orion channels (§8.1 fresh-install step 7), save them through §8.2 (g) and install the heartbeat file, register commands, clear Bot 1's global commands if any (`GET /applications/<APPLICATION_ID>/commands`; if non-empty, with the owner's approval `PUT /applications/<APPLICATION_ID>/commands` with `[]`; `--adopt` lists them), link, `/status`, an alert with buttons, DM chat, channel chat, narrow permissions.
5. **Retire Bot 1 right after verification (no soak period):** it is already stopped and disabled. Remove its files on the owner's approval: unit file, virtualenv, secrets file and its per-user history and audit files (archive them first if the owner wants the record; they hold other people's messages). Revoke what it used on hosts: the SSH key and any `sudoers.d` rule for Ansible, Wake-on-LAN and shutdown, from `authorized_keys` and `sudoers.d`.
6. **Rollback until step 5 deletes files:** set the kill switch (or `docker compose stop discord`), reset the token if Orion used the old one and issue a new one for Bot 1, then `systemctl enable --now <bot-unit>`. Bot 1's commands re-register on its start; if step 4 cleared its global commands, it re-registers those too.

**What the cut-over costs.** Bot 1's natural-language chat and its direct Claude calls have no replacement until the phase-2 chat slices (D13, D14); they stop at step 2 and Discord has no chat with Orion in between. Running both is impossible on one token. If the owner wants Bot 1's chat kept alive until then, it needs its own application and token, which is not designed here (§12 question 2).

**Bot 2 (never deployed):** nothing is running. In the cluster GitOps repo, confirm no manifests, ServiceAccount, ClusterRole (pod-delete, rollout-restart and node-uncordon permissions are the notable part) or Vault role for it were ever committed; delete any that were through a normal GitOps PR, never `kubectl`. Reset the Discord token of its application if one was created.

## 10. Data model and configuration summary

| Item | Where | Notes |
|---|---|---|
| `DiscordIdentity { id, discordUserId @unique, userId @unique → User, linkedAt }` | Prisma | Cascade on user delete |
| `DiscordAlertMessage { id, dedupKey, channelId, messageId (null for an alert dropped in quiet hours), outcome (sent, dropped_quiet_hours), severity Int? (severity at the last post or edit, for the ping-once rule §4.6), createdAt }`, unique `(channelId, messageId)` for sent rows, unique `(dedupKey, channelId)` (one row per alert per channel; also serves dedupKey lookups) | Prisma | Pruned after 30 d. Button authority comes from this table |
| `DiscordChannel { id, discordChannelId @unique, purposeKey @unique, name, direction, status active\|archived\|blocked, verifiedPrivateAt }` | Prisma | Every bot channel action must match a row |
| `DiscordChannelAccess { channelId, kind role\|user, discordId }` | Prisma | The allow-list the guard and Reconcile compare against |
| `DiscordRoute { id, eventType, minSeverity, source?, channelId, pingMinSeverity?, pingRole?, position }` | Prisma | §4.3, §4.6. Evaluated in ascending `position`, ties by `createdAt` then `id`. `minSeverity` and `pingMinSeverity` are band names resolved through `alerting.severityBands` (§10.1). Rows need a channel id, so the installer seeds a route template (`discord.routes.defaults`, §10.1), and Create default set (D9, §4.5) materialises the rows from it |
| `DiscordRoomBridge { roomId @unique, channelId, mode, enabledBy, enabledAt }` | Prisma | §5.4; phase 2 (slice D14a), not in D2 |
| `AgentWorkRequest { id, userId, source, title, problem, status, taskId, branch, outcome, createdAt }` | Prisma | Later phase (§6.2; DA1) |
| `DiscordTaskMessage { taskId @unique, lastState, lastGateState, lastRound, channelId, messageId }` | Prisma | Later phase (§6.4; DA1) |
| `ActionPolicy` rows `k8s_pod_delete`, `k8s_rollout_restart`, `k8s_node_uncordon` | Existing table, seeded | Default tier `approve`, `auto` refused in code (§1.3; DCO-F5a). No new table for DCO-F |
| Delivery outbox | Existing `SecurityEvent` rows: at or above the alert severity with no `DiscordAlertMessage` for its `dedupKey` = undelivered, except an alert dropped by quiet hours (§4.6), which the sink records as a `DiscordAlertMessage` row with `messageId` null and `outcome` `dropped_quiet_hours`, so it counts as delivered | No new queue |
| Secrets | Vault `secret/orion/discord`: `bot_token` (container only); `secret/orion/discord-webhooks`: `alerts_webhook`, `heartbeat_webhook` | KV v2 versions |
| Non-secret config | `SystemSetting`: `discord.config`, `discord.enabled`, `discord.killSwitch`, `discord.manifestHash`, `discord.tokenRotatedAt`, and every `discord.*` `SystemSetting` key of §10.1 (routes are in `DiscordRoute`, DCO-F thresholds in `SecurityConfig`, the heartbeat target in Vault and the host file) | Admin-only API; seeded by the installer, editable at runtime |
| Transient state | Redis: link codes, confirm nonces, interaction and message dedupe, gateway lease, connected flag, guard cache, send queue (request and result keys) | TTLs as above |
| Source health | `discord` catalog entry | Stale → ntfy |
| Code | `apps/web/src/discord/` (entry, handlers, authz), `lib/discord/` (client wrapper, formatter, sink, channel manager, guard), `app/api/discord/*`, DCO-F rules and gateway listings (§1.4), and in the later phase a worker job for work requests and task events, `deploy/discord-bootstrap.sh`, `deploy/dco/notify-discord.sh` | |
| Dependency | `@discordjs/rest`, `@discordjs/ws` (§2.5) | Owner-only path |

### 10.1 Settings: manageable at runtime (standing owner rule)

Every behaviour setting in this design is editable by an admin in the Orion web menu **Settings → Discord & alerting** (a generic form driven by a settings registry, with custom editors for routes and the role matrix), is seeded with its default as data by the installer, and takes effect without a redeploy or restart.

- **Seeding.** Defaults live in data files shipped with the image (`apps/web/prisma/seed/*-settings.json`), not in handlers. `bootstrap.sh` runs an idempotent seed after migrations: it inserts keys that are missing and **never overwrites an edited value**, so an upgrade adds new settings with their defaults. A missing row is a boot warning on the menu, and the feature takes its safest state (no pings, no grants, no new work) until seeded. "Reset to default" re-reads the file.
- **Who and how.** Read and written only through admin-only Orion APIs (`requireAdmin`, Orion web), never from Discord (§3.3). Each write is validated against the registry (type, allowed values, range; a bad value is rejected, not clamped) and writes `AuditLog`, with an action that follows the key prefix (`dco.setting.change`, `notes.setting.change`, `factory.setting.change`, else `discord.setting.change`), with key, before and after, and the user (no secrets: tokens and webhook URLs are not settings of this kind).
- **Registry keys are owned by the registry.** The generic `PATCH /api/admin/settings` route refuses keys the registry owns (the `discord.` prefix, `alerting.`, the DCO-F `dco.f.` keys, `notes.graph.`, `factory.` and `socQuietHours`) with a 400, because it applies no validation or range check, encrypts and redacts any key whose name contains `token` or `key` (several registry keys do, such as `discord.tokenRotatedAt`), and writes no `discord.setting.change` audit or revision bump. Registry values are stored as plain JSON by the registry itself and are not subject to that encryption. The registry also validates every value when it **reads** it, and falls back to the seeded default on an invalid one, so the `roleActions` grant rule (§3.2) and the ranges hold even after a direct database write.
- **Effect.** A write bumps a revision counter and publishes it on Redis. The bot, web and worker re-read changed keys within seconds and read the value at the moment of use (each send, authorization, rate-limit check, rule run, job tick), so nothing is baked in at boot. `discord.killSwitch` and `discord.enabled` are the exception: they are read from Postgres on every check and never served from the revision cache, so a `psql` write (§7.4) or a Redis outage cannot delay them.
- **Not settings, so not editable:** the never-allowed list (§3.3), the single-role-id `allowed_mentions` rule (§4.6), the private-channel guard (§4.1), the refusal of `auto` for remediation (§1.3), the validation ranges themselves.

All rows: changed by **admin** only.

| Setting (key) | Default | Stored | Takes effect |
|---|---|---|---|
| Severity bands (`alerting.severityBands`) | Critical >= 80, High >= 60, Medium >= 40, Low >= 20, Info < 20 (the bands of the SOC metrics route, plus an Info band) | `SystemSetting` | Next delivery |
| Route template (`discord.routes.defaults`): severity → purpose key, and the ping policy per purpose key | High, Critical → `alerts`; Medium, Low, Info → `events`; `alerts`: ping High and up → `orion-admins`; `events`: no ping (§4.5, §4.6) | `SystemSetting` (data file seed). It is a template, not rows: Create default set (D9) materialises `DiscordRoute` rows from it, and before D9 path B applies it (§2.3) | Next delivery (path B); rows from D9 on |
| Severity → channel and severity → ping, per channel (`DiscordRoute.minSeverity`, `pingMinSeverity`, `pingRole`, band names) | As materialised from the template | Table | Next delivery |
| Quiet-hours window (existing `socQuietHours`, reused; registry-owned from D2a, validated as `{start, end, enabled}` with `start` and `end` as `HH:MM`, audited `discord.setting.change`) | `{start 23:00, end 07:00, enabled false}` (today's seed). D2a moves this seed from `seed-soc-config.ts` into the registry data file and converts a string-encoded value (as `seed-soc-config.ts` stores it today) to the object form once. `isQuietHours` then reads it through the registry | `SystemSetting` | Next delivery |
| Quiet-hours bypass (`discord.quietHours.bypassMinSeverity`) | High (equal to the existing ntfy priority >= 4 rule; Medium and below are dropped in quiet hours, §4.6) | `SystemSetting` | Next delivery |
| Mute maximum and default (`discord.mute.maxHours`, `defaultHours`) | 168 (7 d), 24. Ranges: `maxHours` 1 to 168 (it can be lowered, not raised above 7 d without a design change, since it bounds what a compromised linked `user` account can hide, §7.2); `defaultHours` 1 to `maxHours` | `SystemSetting` | Next Mute (shared D10a check, web and Discord) |
| Mute buttons and no-confirmation limit (`discord.mute.buttonHours`, `discord.mute.noConfirmMaxHours`) | [1, 4]; 1 (a mute up to this needs no Confirm, §3.4). Each value is capped by `maxHours` | `SystemSetting` | Next alert post (buttons); next Mute (limit); both registered by D11 |
| Rate limits (`discord.rateLimits`: per user per min 20 interactions, 6 chat; per user per day 60 chat; per user per h 10 mutes; per channel per min 30 chat turns; per guild per min 120) | As listed | `SystemSetting` | Next check |
| Chat daily token cap per user (`discord.chat.userDailyTokenCap`) | 200000 | `SystemSetting` | Next chat turn |
| Role actions (`discord.roleActions`, role × action, §3.2) | The §3.2 table | `SystemSetting` | Next authorization (never cached in the bot) |
| Shared-channel reply level (`discord.channel.replyLevel`: `off`, `alerts`) | `alerts` (alert-level data only, §5.4) | `SystemSetting` | Next channel turn |
| DCO-F thresholds (`dco.f.*`): PVC warn and critical % and Pending/Lost grace minutes ; certificate warn, high, critical days before expiry; certificate not-ready minutes; crash-loop restarts and window; Pending and unready minutes; cordoned minutes; no-endpoints minutes; Longhorn degraded/detached minutes; service opt-out list | 85 and 95, 10; 21, 7, 2; 30; 3 restarts in 15 min; 10 and 10; 30; 5; 10; empty | `SecurityConfig` rows (global, `environmentId` null, keys `dco.f.*`, via `setConfigJson` in `dco-config.ts`). The DCO Sources form and this menu go through one validated writer that audits `dco.setting.change` with before and after values (one value, two views) | Next rule run (next snapshot poll) |
| DCO-F5b proposal limits (`dco.f.proposals.perTargetMinutes`, `maxPending`, `escalateNamespaces`) | 30; 5; the namespaces of storage, Vault, DNS and the control plane (e.g. `kube-system`, `longhorn-system`) | `SecurityConfig`, same writer | Next proposal |
| Heartbeat webhook target (Vault `heartbeat_webhook`, host file `/etc/orion/discord-heartbeat`) | Unset until configured | Vault, plus the root-only host file | See exception below |
| Token rotation (`discord.tokenRotateIntervalDays`, `discord.tokenReminderLeadDays`), registered by D17 | 365; 30 and 7 | `SystemSetting` | Next daily job run |
| Kill switch (`discord.killSwitch`) and `discord.enabled` | Off; on once configured | `SystemSetting`, read from Postgres on every check | At once: checked on every interaction, message and send, and every 60 s while idle (§7.4); not cached |
| Orion admins role id (`discord.config`), registered by D4 | Unset; shown "unverified" with a warning until D9a verifies it, and the stored id is used meanwhile (§4.6) | `SystemSetting` | Next send |
| Escalate limits (`discord.escalate.cooldownMinutes`, `discord.escalate.perUserPerHour`), registered by D15 | 15; 4 | `SystemSetting` | Next Escalate |
| Outbox replay cap (`discord.outbox.replayCap`), D11 | 20 | `SystemSetting` | Next reconnect |
| Alert message retention (`discord.alertMessages.retentionDays`), D11 | 30 | `SystemSetting` | Next prune run |
| Link code TTL (`discord.link.codeTtlMinutes`), D7 | 10 | `SystemSetting` | Next code check |
| Unlinked hint interval (`discord.link.hintMinutes`), D14a | 60 | `SystemSetting` | Next unlinked message |
| Admins role sync interval (`discord.ping.syncMinutes`), D9a | 15 | `SystemSetting` | Next job tick |
| Guard cache (`discord.guard.cacheSeconds`), D8 | 60 | `SystemSetting` | Next send |
| Relay limits (`discord.chat.relayMaxMessages`, `discord.chat.relayChunkChars`), D13 | 3; 1900 (range 500 to 2000) | `SystemSetting` | Next relayed reply |
| Later phase (§6.3), registered by DA4: `discord.agentRequests.*` (minRole `admin`, admin hold off, 3 per user per day, 1 per h, 5 per day) and `discord.taskPoll.minutes` 2 | As listed | `SystemSetting` | Next use |

**Exception: the heartbeat target.** Path C must work with Orion down, so its URL is a root-only host file that Orion does not write. The menu checks a pasted URL (channel id, §8.2 g), stores it in Vault as pending, and shows "host file not updated" with the `discord-bootstrap.sh --heartbeat-webhook-file` command; it takes effect when root runs that, with no redeploy (the script reads the file on every call). The same applies to the bot token (Vault, §8.4), a secret and not a behaviour setting.

## 11. Slice plan

Each slice is under about 300 added lines including tests, listed in build order, with its dependencies. "Owner" marks paths only the owner merges (migrations, deployment, security and login code, dependencies, installer, gateway, agent tools). A slice that grows past the limit is split before it is built. **Priority (owner, 2026-11-29): cluster health and DCO with Discord first; chat after; coding agents later and unscheduled.** DCO-F slices need only DCO slices and the settings registry (D2a), not the Discord bot chain, so they can be built in parallel with it once D2a has landed; the order below is the order they should land.

### Phase 1: cluster health and DCO with Discord

**A. Alerts to private channels (webhook path and heartbeat script; no bot yet)**

| # | Slice | Delivers | Depends on | Owner action |
|---|---|---|---|---|
| D2 | Prisma: `DiscordIdentity`, `DiscordAlertMessage`, `DiscordChannel`, `DiscordChannelAccess`, `DiscordRoute` with the ping fields (not the bridge, §10); `discord` catalog source | Foundation | – | Merge (migration) |
| D2a | Settings registry (§10.1): seed data file and idempotent seed hook in `bootstrap.sh`, revision counter on Redis, admin settings API with validation and audit, validation on read with fallback to the seeded default, the generic `/api/admin/settings` route refusing registry-owned keys, the one validated, audited writer for `dco.f.*` that the Sources form also uses (`dco.setting.change`), the generic Settings → Discord & alerting page with reset to default | The mechanism every later slice registers into | D2 | Merge (installer, security path) |
| D1 | `fetch` webhook client (429 handling, no secrets in errors) + alert formatter + sink interface with the ping policy, `allowed_mentions` of one role id (§4.6) and quiet-hours bypass; seeds the severity bands, the route template (§10.1) and the quiet-hour bypass; webhook URLs from Vault; extends `feat/discord-alerts` if landed. Until the bot can verify channels (D8), path B sends only to a webhook whose channel the admin has attested private in D4 (audited, shown as "attested, not verified"); D8 replaces the attestation with the guard (§4.1) | Path B: DCO and SOC alerts in a private channel | D2a | Merge (security path); webhook into Vault |
| D3 | `deploy/dco/notify-discord.sh` + README + shell tests | Path C: heartbeat | – | Merge (deployment); create webhook |
| D4 | Admin API `/api/discord/*`: token and webhooks to Vault (with the private-channel attestation), kill switch, `tokenRotatedAt`, the Orion admins role id field (`discord.config`, shown "unverified" with a warning until D9a; the stored id is used meanwhile); no secret returned | Setup backend | D1, D2a | Merge (security path) |
| D16 | `deploy/discord-bootstrap.sh` (headless, `--adopt --old-unit` which also lists and offers to clear Bot 1's global commands, rotate, webhook channel check) + `docs/DISCORD.md` runbook (§8, §9) | Scripted bootstrap and cut-over | D3, D4 | Merge (installer); run the cut-over |

**B. DCO-F: the cluster-monitor checks (§1.4), early, so alerts carry cluster health from the start**

| # | Slice | Delivers | Depends on | Owner action |
|---|---|---|---|---|
| DCO-F1 | Gateway `dco_k8s_snapshot`: PVC, EndpointSlice and `Certificate` listings; fixtures, CRD absent, no user arguments | Data for F2 to F4 | DCO 1b | Merge (gateway path) |
| DCO-F2 | Rules: crash-looping, Pending and unready workloads; cordoned nodes; per-workload dedup; rule seeds | Pods and nodes | DCO-F1, DCO 1c, 1d, D2a | – |
| DCO-F3 | Rules: PVC pending, lost and full; Longhorn volume degraded, faulted, detached | Storage | DCO-F1, DCO 1d, D2a | – |
| DCO-F4 | Rules: service without ready endpoints (opt-out list in the Sources form); certificate expiry and not-ready | Endpoints and certificates | DCO-F1, DCO 1d, D2a | – |

**C. The bot and the admin channel screen**

| # | Slice | Delivers | Depends on | Owner action |
|---|---|---|---|---|
| D6a | `discord` compose service, idle-until-configured, scoped Vault policy and token, Redis lease and send queue, health file, `bootstrap.sh` profile and periodic Vault token | Container that runs and does nothing | D2, D4 | Merge (deployment) |
| D6b | Add `@discordjs/rest` + `ws`; `lib/discord/client.ts`; gateway connect and resume, command registration by hash, kill switch, `discord` source health | Connected bot | D6a | Merge (dependency) |
| D6c | Admin API: verify (incl. intent flag), guilds and roles, test alert, all through the send queue and the container (§2.1), so the web process never holds the token | Setup verification | D4, D6b | Merge (security path) |
| D5 | Settings → Discord page: checklist (§8.1), invite URL, steps (a)–(i), link-my-account | Setup UI | D4, D6c | – |
| D8 | Channel manager (category with overwrites; channels created under it without overwrites, then access added; rename, archive, set access), private-channel guard (replaces the D1 attestation), no-role-endpoint test (D9a's member add/remove of one stored role is the only role call), test that the Orion admins role never gets an overwrite or a `DiscordChannelAccess` row, audit | Backend for §4 | D2, D6b | Merge (security path) |
| D9 | Admin API and routing resolver: channels, access, routes, drift, Reconcile, default set creation (§4.5) that materialises the routes from `discord.routes.defaults`, narrow-permissions check | §4 API | D8 | – |
| D10 | Admin screen UI: Channels, Access, Routes with the ping column, warnings (the Bridges tab comes with D14b); a tab of the Discord & alerting menu | §4 UI | D9, D5 | – |
| D9a | Orion admins role (§4.6): Verify of the role (exists, mentionable, under the bot role), member add/remove from linked admins on link, unlink, role change (login or user management), deactivation or lockout, and a reconcile job, the guarded role wrapper; unit tests: an admin demoted or deactivated in user management leaves the role, and the role is never in an overwrite or `DiscordChannelAccess` | Pings reach the admins | D6b, D7, D8 | Merge (security path) |

**D. Bot alerts, `/status` and `/alerts`**

| # | Slice | Delivers | Depends on | Owner action |
|---|---|---|---|---|
| D7 | `/link`, `/unlink`, `authorize(user, action)` reading `discord.roleActions`, confirm nonces, rate limits from `discord.rateLimits`, audit | Authorization core | D2, D6b | Merge (security path) |
| D10a | Orion-side ack and mute API at `requireWriteAccess` level (`user`+`admin`; mute capped by `discord.mute.maxHours`, 7 d by default), shared check for web and Discord (§3.2); first writer of `Asset.muteUntil`, with a web control for admins and users | Owner decision 7 | D2, D2a | Merge (security path) |
| D11 | Bot alerts: Ack, Mute (buttons and `/mute`), Open, recovery edit, outbox replay, routing, ping policy (§4.6), webhook fallback with last-verified guard | Path A with buttons | D1, D7, D9, D9a, D10a | – |
| D12 | `/status`, `/alerts` from DCO tables (admin-only, §3.2) | Replaces Bot 1 status | D6b, D7 | – |

**E. Remediation proposals (approval-gated; §1.3)**

| # | Slice | Delivers | Depends on | Owner action |
|---|---|---|---|---|
| DCO-F5a | `ActionPolicy` types `k8s_pod_delete`, `k8s_rollout_restart`, `k8s_node_uncordon` seeded at `approve`; code refuses `auto`; gateway execution through the decision-token path; narrow `kubectl_uncordon` tool | Actions that can only run after approval | DCO-F2 | Merge (gateway, agent-tool and security paths) |
| DCO-F5b | Orion-run diagnosis that submits a proposal with evidence; approval card in Orion linked from the event; target, rate and namespace limits (§1.4); outcome check recorded on `ActionAudit` | An agent proposes, the owner approves, audited | DCO-F2 to F4, DCO-F5a | Merge (security path) |
| D11b | Alert embed shows the proposed action and links to its approval in Orion; no button of any kind for it | Discord shows, Orion decides | D11, DCO-F5b | – |

**F. Housekeeping**

| # | Slice | Delivers | Depends on | Owner action |
|---|---|---|---|---|
| D17 | Token rotation reminder job (`discord.token_rotation_due`) reading the interval and lead-time settings, which it registers | §8.4 | D4 | – |

### Settings and runtime test, per slice

Each slice registers its settings in the registry (D2a) with their seeded defaults, in the slice that introduces the behaviour. Besides the slice's own tests, each must pass a **runtime test: change the setting through the admin API, with no restart, and see the behaviour change**. D2a itself tests the mechanism: seed inserts only missing keys and never overwrites an edit, a non-admin is refused, a bad value is rejected, each change is audited, a second process sees a change within seconds, an invalid stored value reads as the seeded default, and `PATCH /api/admin/settings` with a `discord.*` key is refused; a string-encoded `socQuietHours` with `enabled` true is read as enabled.

| Slice | Settings it adds | Runtime test |
|---|---|---|
| D1 | `alerting.severityBands`, the route template, quiet-hours bypass | Path B, with the admins role id set directly in `discord.config` (the D4 form comes later): a High alert posts to `alerts_webhook` and mentions that role only; lower the `alerts` ping threshold to Medium: the next Medium alert mentions it; set the ping role to none: no mention; a Medium alert whose template purpose is `events` goes to ntfy only; move the High band lower bound from 60 to 70: a severity-65 event is now Medium and has no mention. With quiet hours active, a High alert (the default bypass) is sent with its ping and a Medium one is dropped; raise the bypass to Critical: a High alert is now dropped. A Medium alert dropped in quiet hours whose `dedupKey` then repeats at Critical is posted and pings |
| D4 | Kill switch, `discord.enabled`, admins role id | Set the kill switch: the next send is refused with no restart; clear it: sending resumes. Set the kill switch by a direct database write, with Redis stopped: the next send is refused. Set `discord.enabled` to false: the next send is refused. Change the admins role id: the next High alert mentions only the new id |
| D6b | Gateway behaviour on the kill switch | Flip the kill switch with the bot connected, also by a direct database write: it disconnects within the idle-loop period and reconnects when cleared |
| D3 and D16 | Heartbeat target | Install a new heartbeat file: the next `notify-discord.sh` call posts to the new target, and the menu showed it as pending until then |
| D7 | `discord.rateLimits`, `discord.roleActions`, `discord.link.codeTtlMinutes` | Set the per-user limit to 2: the third interaction in a minute is refused; remove Ack from `user`: a linked `user` click is refused; grant `/status` to `user`: the API refuses it. Set the code TTL to 1 min: a 2-min-old code is refused |
| D8 | `discord.guard.cacheSeconds` | Set to 0: a channel made public is blocked on the next send |
| D9, D10 | Route edits, template materialisation | Move Medium from `events` to `alerts`: the next Medium event posts in `alerts`; edit the template, then Create default set on a fresh install: the rows follow the edited template |
| D11 | `discord.mute.buttonHours`, `discord.mute.noConfirmMaxHours`, `discord.outbox.replayCap`, `discord.alertMessages.retentionDays` (D11 also builds the `DiscordAlertMessage` pruning job); ping policy on path A | Set the button hours to [2]: the next alert shows one Mute 2 h button. Set the no-confirmation limit to 0: a 1 h mute asks for Confirm. Set the replay cap to 2: a reconnect with 5 undelivered sends 2 plus "N more". Set the `alerts` ping role to none: the next High alert on path A has no mention. A High alert dropped in quiet hours with the bypass at Critical is not replayed on reconnect. Set retention to 1 day: an older row is pruned on the next run |
| D9a | `discord.ping.syncMinutes` | Shorten it: an admin demoted or deactivated in user management leaves the role within the new period |
| D10a | `discord.mute.maxHours`, `defaultHours` | Set the maximum to 24: a 3-day mute is refused on web and Discord; raise it to 72: allowed; a value above 168 is rejected. Set `defaultHours` to 2: a mute with no duration given lasts 2 h |
| DCO-F2 to F4 | `dco.f.*` thresholds (written through the D2a shared audited writer) | Set PVC warn to 70: a PVC at 75 % raises the event on the next poll; raise the cert critical days: an expiring certificate changes severity; a Sources-form save writes the `dco.setting.change` audit row |
| DCO-F5b | `dco.f.proposals.*` | Set the per-target interval to 0: a second proposal for the same target is accepted; set max pending to 1: a second pending proposal is refused; remove a namespace from the list: its pods are proposed at tier `approve` instead of `escalate` |
| D13 | `discord.chat.userDailyTokenCap`, `discord.chat.relayMaxMessages`, `relayChunkChars` | Set the cap low: the next turn over it is refused. Set the chunk size to 500: a 1,200-char reply is split into three messages. Set `relayMaxMessages` to 1: a 3,000-char reply is sent as one message plus the link to the full reply in Orion |
| D14a | `discord.link.hintMinutes` | Set to 0: a second message from an unlinked member gets the hint again |
| D14b | `discord.channel.replyLevel` | Set `off`: a bridged channel gets no reply; set `alerts`: it answers with alert-level data only |
| D15 | `discord.escalate.cooldownMinutes`, `discord.escalate.perUserPerHour` | Set to 0: a second Escalate on the same alert is allowed at once; set the per-user limit to 1: a second Escalate by that user in the hour is refused |
| D17 | `discord.tokenRotateIntervalDays`, `discord.tokenReminderLeadDays` | Set the interval so the due date is today: the next job run raises `discord.token_rotation_due`. Add a lead day matching today: the next job run raises the reminder |
| DA4 (later) | `discord.agentRequests.*` | Lower the per-user cap to 0: `/work` is refused |

### Phase 2: chat (after phase 1)

| # | Slice | Delivers | Depends on | Owner action |
|---|---|---|---|---|
| D13 | Chat in DM and ephemeral `/ask`: private room, relay, budgets from the settings, redaction, injection controls (§5.6), "no model SDK" test | Chat | D7 | Merge (security path) |
| D14a | Prisma `DiscordRoomBridge`; ingress: Message Content handling, ingress allow-list by id before reading content, linked-user filter, unlinked hint | Channel ingress | D9, D13 | Merge (migration, security path) |
| D14b | Bridge: bridge rooms, relay both ways, channel-safe toolset gated by `discord.channel.replyLevel`, banner in the room view, Bridges tab in the admin screen | Replaces Bot 1 channel chat | D14a, D10 | Merge (security path) |
| D15 | Escalate button: read-only run in a thread, per-alert limit | Replaces Bot 2 Escalate | D11, D13 | – |

### Not scheduled

- **Coding agents (§6):** slices DA0 to DA4 (§6.7). Deferred by the owner.
- **D-bk:** backup-window button (§3.4), only once the Orion action exists (DCO Q2).

### Order and cut-over

D2 and D2a, then D1, D3 and D4 go first and give alerts in a private channel and the out-of-band heartbeat with no bot. DCO-F1 to F4 follow immediately, so the first Discord alerts carry cluster health. Bot 1 can be cut over once the Discord track of phase 1 is merged: D2, D2a, D1, D3, D4, D16, D6a to D6c, D5, D8 to D10, D7, D9a, D10a, D11, D12. **Bot 1's chat has no replacement until D13 and D14** (§9). DCO-F5a, F5b and D11b, D17 and the phase-2 slices follow in the order above. D2a, D6b and D14b are the likeliest to need splitting (D2a: mechanism first, page second).

## 12. Open questions for the owner

Only items open for the current phases. Answered: building the cluster-monitor checks and how remediation works (§1.3, §1.4); deferring the coding agents (§6, whose own questions are in §6.6); pings (High and Critical mention the Orion admins role, §4.6); that every behaviour setting is runtime-manageable (§10.1).

1. Shared-channel chat (§5.4, phase 2): replies limited to alert-level data (status, open alerts, names, counts), because every channel member can read them. Is that the right level, or should shared channels get more (or less)? The proposed default stays alert-level data only; it is now an admin setting (`discord.channel.replyLevel`: `off`, `alerts`; §10.1). If the answer is "same" or "less", only the seeded default changes; "more" adds a value and its toolset to D14b.
2. Bot 1 and Orion cannot share one token, so Bot 1's chat stops at the cut-over and Orion has no chat until the phase-2 slices (§9). Accept that gap, or build D13 (DM and `/ask`) before the cut-over?
