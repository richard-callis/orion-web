# Design: Discord integration in Orion (replaces the standalone bots)

Status: proposal, revision 2 · 2026-11-29 · docs only. Revision 2 applies the owner's answers of 2026-11-29 to revision 1's open questions and adds Discord access to the coding agents (§6). Names, hosts and IDs are placeholders (`orion.example.com`, `10.0.0.x`, `<APPLICATION_ID>`, `<GUILD_ID>`, `<CHANNEL_ID>`); no real token, ID or channel name appears here.

Goal: one Discord integration, built into Orion and installed by `deploy/bootstrap.sh`, replaces the two standalone bots. Alerts reach Discord, linked people can look at status, talk to Orion in designated private channels and DMs, and ask for coding-agent work, and nothing is possible from Discord that Orion would not allow that person to do elsewhere, with two deliberate additions to Orion itself: Ack and Mute for the `user` role (§3.2, slice D10a), and coding-agent status and requests (§6), which Orion has no web surface for today. A fresh install reaches a working integration with only the Discord-side steps that no installer can do (§8.1).

## 1. Goals, non-goals and what moves

**Goals**
1. Alert delivery to Discord with Ack, Mute, Escalate and Open-in-Orion, for SOC and DCO events, routed to channels an admin manages from Orion (§4).
2. Read-mostly commands (status, open alerts) and chat with Orion agents in DMs, ephemeral `/ask`, and designated private channels bridged to Orion rooms (§5).
3. Status, events and requests for the coding agents, always through Orion (§6).
4. Fully bootstrappable and upgradable from the installer; secrets only in Vault.
5. The out-of-band heartbeat can reach Discord while Orion, its database or Vault is down.
6. A kill switch that works when Orion is half-broken.

**Non-goals**
- Controlling hosts. No Wake-on-LAN, shutdown or Ansible from Discord (§1.1).
- Merging, approving or bypassing anything (§3.3, §6.5).
- A second LLM client. The Discord layer calls no model; chat goes through the existing room-agent path (§5.3).
- Replacing ntfy. It stays as the independent second out-of-band channel, since Discord is a third party that can be down.
- Multi-guild or public-bot use. One guild; the application is not public. Others sit in that guild; the integration's channels are private to chosen people (§4.1).

**Decided in this design (owner answers, 2026-11-29)**
- Reuse the old bot's application and token (§9). Outbound gateway, not an HTTP interactions endpoint: ingress and DMs need a gateway session.
- Ingress and egress in designated channels, with the Message Content intent (§5.4).
- Channels created and managed from an Orion admin screen (§4).
- Linked `user`-role members may Ack and Mute from Discord, max mute 7 days. Orion's alert APIs are admin-only today, so this widens Orion's own permissions (§3.2, D10a).
- Client library: `@discordjs/rest` + `@discordjs/ws` (§2.5).
- Bot 1 is retired right after the cut-over is verified; no soak period (§9).
- Annual token rotation with an Orion reminder (§8.4).

### 1.1 Bot 1 ("Discord Ansible Control Bot") → Orion

Bot 1's Discord application and token become Orion's (§9). Its behaviour moves as follows.

| Bot 1 feature | Decision | Reason |
|---|---|---|
| Slash: server status and listing from an Ansible inventory | **Moves, re-sourced.** `/status` reads Orion's DCO `Asset`, `ExpectedContainer` and `SourceHealth` rows (read-only) | Orion's inventory is the source of truth; the Ansible inventory is not in Orion |
| Slash: Wake-on-LAN, graceful shutdown with confirmation | **Dropped** as general commands | Orion is advise-only for TrueNAS and network gear and holds no write credentials. The one exception, the on-demand backup power window, may be exposed as an admin-only, confirmed, audited button **once Orion has that action** (DCO Q2); the Discord layer adds no capability of its own (§3.4). Nothing is built for it now |
| Natural-language control via Claude in one channel | **Moves as chat** (§5): DM, ephemeral `/ask`, and designated channels bridged to Orion rooms | Bot 1 called Claude directly. Orion's rule is every LLM call goes through the default provider and records usage; the room-agent path does both |
| Claude Code invocation | **Dropped** as a direct feature. Coding-agent work is available only as a request to the dispatcher through Orion (§6) | Arbitrary code execution from a chat message is outside every Orion permission tier. The dispatcher's review gate stays |
| Custom tools needing approval by DM from one approver | **Dropped; replaced.** Orion's `ToolApprovalRequest`, `ActionPolicy` tiers and plan approval stay the only approval system. Discord only notifies and deep-links (§3.3) | Two approval systems would let the weaker one win. "Deny from Discord is allowed, approve is not" |
| Role/user allow-lists | **Moves** as: linked Orion identity + live Orion role + guild and channel allow-list (§3) | Discord roles are editable by anyone with Manage Roles; they cannot be an authority |
| Rate limiting, audit log | **Moves** to `rateLimitRedis` and the hash-chained `AuditLog` (§3.5) | Already exist in Orion |
| Per-user conversation history files | **Dropped.** History lives in `ChatMessage` rows under the rule that admins do not read other users' private chats (§5.2) | Files on a host bypass that rule |

### 1.2 Bot 2 ("Cluster Monitor Bot") → Orion

Never deployed, so there is nothing to migrate. Its checks map to DCO as follows (slice names from `dco-visibility.md` §12):

| Bot 2 check (interval) | Orion today | Status |
|---|---|---|
| Nodes (60 s) | `dco.host.down` from k8s NotReady > 3 min feeding the per-asset state machine (1c/1d); `security-poll-k8s` events | Covered once the cluster env has a connected gateway |
| Pods (60 s) | `security-poll-k8s` (events) and the `dco_k8s_snapshot` data path (1b) | **Gap:** no rule for crash-looping, Pending or unready workloads |
| CoreDNS (60 s) | Orion's own CoreDNS container: `ExpectedContainer` rules (1d-b) | Orion's container covered; **gap** for the cluster's CoreDNS pods |
| Vault pods (60 s) | Orion's Vault health (1d-b); ExternalSecret / ClusterSecretStore health is 1d-c | Partly covered; the cluster's Vault pods are the pods gap |
| Longhorn (120 s) | Backup stalled/failed rules (2a); snapshot already reads Longhorn volumes | Backups covered in 2a; **gap** for volume health |
| PVCs (120 s) | Snapshot data path only | **Gap** |
| Service endpoints (120 s) | None | **Gap** |
| Certificate expiry (3600 s) | None | **Gap** |
| Tiered auto-recovery | None | Proposed **dropped** (§1.3), pending open question 1 |
| Alerts channel with Escalate button | Alert delivery + Escalate to an Orion agent (§2.4, §3.3) | Moves |

The gaps are DCO work, not Discord work, so no Discord slice depends on them (slice DCO-F, pending open question 1). Whatever rules exist raise `SecurityEvent`s and the Discord layer delivers every event the same way.

### 1.3 Auto-recovery: proposed default is "dropped", owner decision pending

Pod deletes, deployment restarts and node uncordons are write actions on the cluster. Cluster changes in this homelab go through GitOps, and restart-class tools are `destructive` in `chat-tool-policy.ts` (`DESTRUCTIVE_GATEWAY_TOOLS`). A bot token that any Discord admin can reset is the wrong place to hold that. Until open question 1 is answered, nothing here automates recovery. If the owner wants it, it belongs in an `ActionPolicy`-gated agent action in Orion (tiers `auto|approve|escalate|notify`, audited in `ActionAudit`), never triggered from a Discord button. Escalate (diagnose and recommend) stays.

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
| A. Bot (REST `POST /channels/{id}/messages`) | Normal SOC/DCO alerts, to the channels routed in §4.3 | Orion, Postgres, Redis, Vault (token), the bot | Yes (Ack, Mute, Escalate, Open) |
| B. Alert webhook (URL in Vault) | Fallback when the bot is down; the existing `NotificationChannel` Discord type | Orion, Vault | No (non-application webhooks cannot send interactive components; Open in Orion goes in the embed URL) |
| C. Heartbeat webhook | "Orion is down", "Postgres is not ready", recovery | A root-only file on the host. Nothing else | No |

- **State of the building block.** `feat/discord-alerts` had no commits beyond `main` when revision 1 was written, and `main` has only the task-event Discord webhook in `lib/notifications.ts` (URL in the `NotificationChannel` table, masked in the API), with no Discord path in `security/notification-service.ts`. This design treats that PR as path B. If it lands first, slice D1 extends it. Either way new Discord webhook URLs go to Vault, not the DB (§8).
- **One sink interface.** `sendAlert(event)` fans out to ntfy, Slack, Discord. Discord picks A when the bot reports connected (Redis flag, 90 s TTL) and B otherwise; never both for one event. Quiet hours (`socQuietHours`) and the existing priority rule apply first. A and B both pass the **private-channel guard** (§4.1): an alert is never sent to a channel not verified private.
- **Message shape.** One embed: severity colour, title, asset or source, time, a deep link to Orion. No raw payload, no IP lists, no log lines (§7.3). `allowed_mentions: { parse: [] }` on every send; a role ping only where §4.3 routes allow it.
- **Lifecycle.** `DiscordAlertMessage` maps `{dedupKey → channelId, messageId}`. A repeat updates the same message; recovery edits it ("recovered after N min", buttons removed). DCO dedup keys are per outage or per run, so this gives one message per incident.
- **Out-of-band heartbeat.** `deploy/dco/orion-heartbeat.sh` already calls `NOTIFY_CMD "<subject>" "<message>"` after ntfy. The new `deploy/dco/notify-discord.sh` is that command. It reads the webhook URL from `/etc/orion/discord-heartbeat` (root-only, 0600), builds JSON with `printf` and posts with `curl -K <file>` so the URL is never in argv, `ps` or the journal. A separate webhook and channel from path B means a leaked alert webhook cannot spoof "Orion is down" and vice versa.

### 2.4 Slash commands and interactions

- **Registration.** Guild commands only (`PUT /applications/<APPLICATION_ID>/guilds/<GUILD_ID>/commands`), never global. The manifest is code; on boot the bot hashes it, compares with `SystemSetting discord.manifestHash`, and bulk-overwrites only on change. A guild bulk overwrite removes only guild-scoped commands, so any *global* commands the old bot registered are cleared separately at cut-over (§9 step 4).
- **Commands.** `/link <code>`, `/status [asset]`, `/alerts`, `/mute <asset> <duration>`, `/ask <text>`, `/ask-new`, `/unlink`, and for the coding agents `/tasks`, `/task <ref>`, `/work` (§6). No command takes a host name that reaches a shell, a URL, a repo name or a path.
- **Buttons on alerts.** `custom_id` is `a:<action>:<shortId>`: an opaque id, never state. On click the handler loads the `DiscordAlertMessage` by `(channelId, messageId)`, so a message forged by a webhook, or a button on an old message, maps to nothing. Actions:
  - **Ack**: sets the event's acknowledgement, as the Orion UI does.
  - **Mute 1 h / 4 h**: sets `Asset.muteUntil`; bounded (§3.4). Shown only on events with an asset whose rules honour `Asset.muteUntil` (the DCO host and power state machine). SOC events (Falco, CrowdSec, Wazuh) and non-asset DCO events get no Mute button; an event-type mute would be new Orion work and is not designed here.
  - **Escalate**: asks an Orion agent for a read-only diagnosis of that event and posts the result in a thread under the alert (§5.5).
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

**Discord is a reduced-privilege surface.** A Discord session carries no Orion TOTP and no browser session, so a stolen Discord account must not equal a stolen Orion account. The effective capability is `min(Orion role, Discord ceiling)`, where the ceiling is `user` except where noted. The two exceptions to "never more than Orion allows" are Ack and Mute for `user` (below) and coding-agent status and requests (§6), which Orion has no web surface for today.

| Capability | readonly | user | admin |
|---|---|---|---|
| Open-in-Orion links | yes | yes | yes |
| `/status`, `/alerts` (alert and DCO data are admin-only in Orion) | no | no | yes |
| Ack (owner decision 7: linked `user` role may) | no | yes (needs D10a) | yes |
| Mute (default 24 h, **hard max 7 d**; owner decision 7) | no | yes (needs D10a; assets with an asset-level rule, §2.4) | yes |
| `/ask`, DM chat, bridged-channel chat | no | yes, tool policy of a `user` | same as `user` (no admin-only tools) |
| Escalate (reads alert data) | no | no | yes |
| `/tasks`, `/task` (coding-agent status, §6) | no | yes | yes (cost figures only for admin) |
| `/work` (request coding-agent work, §6) | no | no by default | yes by default (setting, open question 3) |
| Manage the integration (config, token, channels, kill switch, unlink others) | no | no | **Orion web only**, never from Discord |

**Ack and Mute for `user` widen Orion, they do not borrow from it.** Today every SOC and DCO alert route (list, ack, ack-all, detail, sources) is `requireAdmin()`, and nothing in Orion sets `Asset.muteUntil` today (the DCO host and power rules only read it). Slice D10a adds an Orion API for ack and mute at the `requireWriteAccess` level (`user` and `admin`, not `readonly`; mute capped at 7 d), and the Discord handler calls the same check, so the web and Discord paths cannot diverge. Until D10a is merged, Discord Ack and Mute are admin-only. Alert posts are visible to whoever the admin let into the channel; the screen warns when a non-admin is added to an alerts channel.

### 3.3 What is never allowed from Discord

Regardless of role, in any channel or DM:
- **Approving** anything: `ToolApprovalRequest`, `approve_execution`, plan approval, `ActionPolicy` `approve`-tier actions, containment. Orion may post a "needs approval" notice with a link; the decision happens in Orion, where TOTP and the full session apply. **Denying** is allowed (the safe direction) for `user` and up.
- Any tool in `ADMIN_ONLY_CHAT_TOOLS` or `DESTRUCTIVE_GATEWAY_TOOLS` (`chat-tool-policy.ts`), and any secret-reading or `write_secret` tool. The Discord chat toolset is built from the read-tier registry only.
- Environment, gateway, user, role, API-key, notification-channel or Discord-config changes, including channel and permission management (admin screen only).
- Anything outside Orion's own permissions: no TrueNAS, UniFi, Cloudflare or power write, no kubectl write, no shell. (Orion has no credentials for them; the design adds none.)
- Reading another user's private chats or notes.
- Everything in §6.5 for the coding agents (merging, approving or overriding gates, secrets).

### 3.4 Confirmation, power actions, rate limits

- **Confirmation** for any state change that is not Ack or a ≤ 1 h mute (longer mutes, work requests, any future power action): the bot replies ephemerally with the action in words and a Confirm button. The `custom_id` is a nonce (Redis, 60 s TTL, bound to `{discordUserId, action, args-hash}`), single use; another user clicking it, or a second click, does nothing. Confirm re-runs the authorization check.
- **Backup power window (owner: yes, conditionally).** If Orion gains the on-demand backup-window action (DCO Q2), Discord may expose it as an `admin`-only, confirmed button, shown with the linked backup state and expected off time, audited, and subject to the Orion action's own policy tier. It ships in its own slice after that action exists. Nothing is built now.
- **Rate limits** (`rateLimitRedis`, keyed on `discordUserId`): 20 interactions/min, `/ask` and channel chat 6/min and 60/day combined, `Mute` 10/h; per channel 30 chat turns/min; per guild 120 interactions/min. Over the limit: an ephemeral "slow down" (a one-line reaction in channels), no work done. LLM spend is bounded by `beginBudgetedRun` agent budgets and a per-user daily token cap (default 200 k, configurable).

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

### 4.2 The admin screen (Settings → Discord → Channels, admin only, Orion web)

Everything here is an Orion API call that writes `AuditLog` (§3.5); the Discord bot's commands cannot reach it.

| Action | Effect on Discord | Notes |
|---|---|---|
| Create category | Creates the Orion category, private | One category, id kept in `discord.config` |
| Create channel | Text channel under the category (copies its private overwrites), then the form's roles and users are added | Purpose, direction (egress, ingress, both), initial visibility |
| Rename | Renames, keeps the id mapping | Orion stores ids; a rename in Discord never changes routing |
| Archive | Moves to a second private `archive` category (created with the default set, §4.5), `@everyone` stays denied, send is denied for everyone but the bot, routes and bridges are detached | **Nothing is deleted** from Orion; the bot has no delete wrapper. Deleting the channel is a human act in Discord |
| Visibility | Edits overwrites: chosen **roles** (picked from the guild's role list) and chosen **users** (picked only from *linked* Orion users) | The guild member list is not read, so no Server Members intent |
| Routes | Maps Orion event types and severities to channels (§4.3) | Per route: min severity, role ping allowed or not |
| Room bridges | Bridges an Orion room to an ingress/egress channel (§5.4) | Shows the "everyone in the channel can read this room" warning and requires the admin to confirm it |
| Reconcile / Test | Re-applies stored overwrites; sends a test message through the guard | |

### 4.3 Routing and bridges

- `DiscordRoute { match: {eventType glob, minSeverity, source?}, channelId, pingRole? }`: the first matching routes win; more than one may match. No match falls to the default alerts channel; with none configured, only ntfy.
- Event families that route: SOC and DCO `SecurityEvent`s; dispatcher task events (§6.4); `discord.token_rotation_due`; `discord.channel_public`.
- `DiscordRoomBridge { roomId, channelId, mode }` (§5.4).
- The **heartbeat** channel is outside routing: path C writes to its own webhook only.

### 4.4 Bot permissions needed and least privilege

Creating a channel with overwrites needs Manage Channels, and **editing permission overwrites needs Manage Roles** (Discord documents the permission-overwrite endpoint as Manage Roles; confirm during the manual test of D8, §8.5). Manage Roles is dangerous because it also lets a bot create and edit roles *below its own*. So:

| Permission | Why | How it is limited |
|---|---|---|
| View Channels, Send Messages, Embed Links | Post alerts and replies | By channel override on the Orion category only (below) |
| Create Public Threads, Send Messages in Threads | Escalate threads, task threads | Same |
| Manage Channels | Create, rename, move channels | **Category-level only** after setup |
| Manage Roles | Set channel permission overwrites | **Category-level only** after setup; the bot's role sits **lowest** in the role list, so it can manage no existing role; the code has no role-endpoint wrapper (a test asserts it); it refuses to touch any channel not in `DiscordChannel` or the Orion category |
| **Not requested** | Administrator, Manage Webhooks, Manage Guild, Mention Everyone, Manage Messages, Read Message History, Attach Files, Server Members and Presence intents | Webhooks stay hand-made (§8.1); the bot never fetches history |

**Narrowing step (installer flow, §8.2).** Setup needs a guild-level Manage Channels to *create the category*. So the invite asks for the setup integer, the bot creates the category and default channels (§4.5), and the screen then shows **"Narrow permissions"**: the owner removes Manage Channels and Manage Roles (and View/Send/Embed) from the bot role and grants them as overrides on the Orion category, which channels created under it inherit (rule 1 of §4.1). Because Discord lets only an administrator set Manage Roles in an overwrite, the owner sets the bot role's category overwrite by hand, on both the Orion category and the `archive` category; the step shows how. The screen checks the bot's effective guild-level permissions and shows narrowed or not. If Discord does not allow the bot to create channels with category-scoped rights only (confirm in the throwaway-guild test), the fallback is: owner-created category, bot scoped to it from the start, channel creation tested the same way; if that also fails, guild-level Manage Channels, and possibly guild-level Manage Roles, stay and the screen says which.

Permission integers: setup = `309506100240` (View, Send, Embed, Create Public Threads, Send in Threads, Manage Channels, Manage Roles); steady state, guild level = none; steady state on the Orion category = `309506100240` (the setup set: `309237664768` plus Manage Channels `16` plus Manage Roles `268435456`).

### 4.5 Bootstrappable default channel set

On first setup (button "Create default set", idempotent, re-runnable): one private category (plus a second private `archive` category, empty, for §4.2 Archive; Discord categories cannot nest), and under the first an `alerts` channel (SOC and DCO events, severity high and up, egress plus buttons), an `events` channel (lower severities), an `ops` channel (ingress and egress, bridged to a new dedicated "Ops" Orion room), an `agents` channel (dispatcher task events, §6.4), and one `heartbeat` channel (webhook only, hand-made, §8.1). Names are defaults the admin may change. Default routes are created with them. Nothing in the default set is public. Re-running creates only what is missing by purpose key, never duplicates.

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
- **Channel-safe toolset.** Because the output is visible to everyone in the channel, a bridged-channel turn runs with the triggering user's Orion permissions *and* a reduced set limited to data already allowed in alerts (§7.3): status, open alerts, asset and event names and counts. The set follows the §3.2 role rule: for a triggering `user` or `readonly` member the admin-only alert and status tools are absent. Tools that return logs, notes, chats, hosts' details, or secrets are not in the set. DM and ephemeral `/ask` keep the full read tier. Open question 7 asks whether that is the right level.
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

## 6. Coding agents from Discord (the agent dispatcher)

Orion already has a client for the dispatcher's request API (`lib/dispatcher-requests.ts`): `GET /api/v1/requests` returns an overview (paused, requests in the last 24 h and the limit, open and the limit, spend and the limit) and per-request state (`ref`, `repo`, `branch`, `task_id`, `state`, `pr_url`, `gate { state, round, owner_merges }`, `usage`); `POST` creates a request (`repo`, `ref`, `title`, `problem`, `evidence`) and answers 202, or 409 for a ref still open, or 429 (limit), 503 (paused or review gate off), 400, 401, 404. It is configured only by `DISPATCHER_REQUESTS_URL`, `_TOKEN` and `_REPO`; today the self-improvement job is its only user. **The dispatcher's read API and review gate are unchanged by this design.** The dispatcher opens a PR; its review gate runs; the owner merges. The same role rules apply to any later web view of these requests.

### 6.1 What a Discord user can do

| Command | Who | Does |
|---|---|---|
| `/tasks` | linked `user`+ | Lists open and recent requests: ref, state, gate state and round, PR link (allow-listed origin, §6.4), "waiting for owner merge" when `gate.state` is `approved` and `gate.owner_merges` is true. Spend figures for admins only. Read from Orion's cache of the dispatcher read API |
| `/task <ref>` | linked `user`+ | One request's state, gate history as stored, PR link |
| Task events | Channel members | An `agents` channel receives state and gate changes (§6.4) |
| `/work` | admin by default (open question 3) | Opens a modal to request new work (§6.2) |

### 6.2 How a request becomes a dispatched task

Never directly from the bot to the dispatcher. The bot container has no dispatcher token and no network route to it.

1. `/work` opens a Discord modal: **title** (≤ 120) and **problem** (≤ 2,000; the dispatcher accepts 8,000). No repo, ref, branch, evidence or attachment field exists.
2. Orion checks the user (linked, live role ≥ the setting, §3.2), the quotas (§6.3) and the `listRequests()` overview (paused? daily, open or USD limit reached?). Orion answers ephemerally with a **preview**: the exact title and problem text, the repo (the single configured one), quota left, and the statement "A coding agent will open a pull request; its review gate and the owner's merge are unchanged; you cannot merge or approve from Discord". A disabled review gate shows only as a 503 when the worker sends the request (step 4), and is relayed as "paused or review gate off".
3. **Confirm** (nonce bound to the text hash, §3.4) re-runs every check, then writes an `AgentWorkRequest { id, userId, source: 'discord', title, problem, status: 'pending' }` row and audits `discord.work.request`. The bot does nothing else.
4. A **worker job** (the worker gets `DISPATCHER_REQUESTS_URL`, `_TOKEN` and `_REPO` in its own `environment` block in the compose file, not in `x-orion-env`, so the web and discord containers do not receive them; today no service has them) takes pending rows, re-checks the user, quota and overview, builds the dispatcher request itself (`repo` from config; `ref` = `dc-<short id>` of `[A-Za-z0-9_-]`; `evidence` = Orion-written header naming the requesting Orion user id, the source `discord`, and the unverified text), calls `createRequest`, and stores `task_id`, `branch` and the outcome (accepted, duplicate with PR, limit, paused, invalid). It posts the outcome through the send queue (§2.1) to the requester and to the `agents` channel: an ephemeral follow-up only while the interaction token is under 15 min old, otherwise a DM.
5. The request is made with **Orion's** dispatcher credential, so the dispatcher sees Orion, not a person. Attribution therefore lives in Orion: `AgentWorkRequest.userId`, the `AuditLog`, and the `evidence` header.

Text typed by a human in a modal is the task statement, like a web form. It is **never** built from channel messages, bridged-room text, agent output or alert fields, and the Discord chat toolset has no tool that creates a request (§6.5), so a prompt-injected turn cannot start one.

### 6.3 Who may request work, confirmation, limits, repos

- **Who:** linked, active, not locked, Orion role `admin` by default; an admin setting `discord.agentRequests.minRole` can lower it to `user` (open question 3). `readonly` never. A role change removes the capability at the next click.
- **Confirmation:** always, as above; plus an optional setting that holds every Discord-originated request as `awaiting_admin` until an admin confirms it in the Orion web UI (proposed for `user`-role requesters).
- **Limits** (all in Orion, on top of the dispatcher's own caps and pause switch, which still decide): per user 3/day and 1/hour; across Discord 5/day; one open request per ref. Orion reads the dispatcher overview first and refuses with the dispatcher's own reason when it is paused, at its daily or open count, or over its USD cap; a 429 or 503 from the dispatcher is relayed plainly, never retried automatically.
- **Repos:** only the one repo in `DISPATCHER_REQUESTS_REPO`. A Discord user cannot name a repo, ref or base. A short allow-list is open question 4.
- **Approval rules apply unchanged:** the PR is reviewed by the dispatcher's gate and merged by the owner. A request cannot ask for, and Discord cannot grant, a lighter path. Paths only the owner merges (deployment, CI, migrations, security and login code, dependencies, the gateway and executor) are still the owner's call at merge.

### 6.4 How agent output reaches Discord

A worker job polls the dispatcher read API (every 2 minutes while the `agents` route exists), diffs against `DiscordTaskMessage { taskId, lastState, lastGateState, lastRound, channelId, messageId }`, and posts or edits **one message per task**, routed like alerts (§4.3) through the private-channel guard. It covers every request in the configured repo or only those from Discord (open question 5).

The v1 message carries **structured fields only**: Orion's own stored title, `ref`, state, gate state and round, spend for admins, and the PR link. The dispatcher's read API returns no free text from agents, so none is shown (open question 8). Rules for anything agent- or PR-derived, now and if that changes:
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

## 7. Security review

### 7.1 Token and permissions

| Item | Choice |
|---|---|
| Bot token | Vault `secret/orion/discord` key `bot_token`. Read at container boot and on version change with the scoped read-only token (never the shared `VAULT_TOKEN`, never agent-reachable). Never in `.env`, argv, the DB, logs or `custom_id`. The reused token's old location is wiped at cut-over (§9) |
| Vault write | `writeVaultSecret` / `updateVaultSecret` from the setup page (admin only; agents have no tool for the Discord path) |
| Application | Reused Bot 1 application: confirm **Public Bot off**, OAuth2 code grant off, guild install only |
| Privileged intents | **Message Content on** (§5.4); Presence and Server Members off |
| Permissions | §4.4: setup integer `309506100240`, steady state per-category `309506100240`; none at guild level |
| Channel scope | The bot sees only the Orion category (§5.4), enforced by Discord permissions and again by id in code |
| Webhooks | Created by hand (§8.1) so the bot needs no Manage Webhooks: one for alerts fallback, one for the heartbeat |

### 7.2 What an attacker could do

| Attacker | Can | Cannot / limit |
|---|---|---|
| Holds the bot token (leak) | Post as the bot, read new messages in the Orion category live, create or edit channels in the category, DM people who share the guild, open a competing gateway session | Make Orion act: Orion acts only on events its own session receives and on rows it made. Fix: reset the token (kills it at once), then rotate (§8.4). The Manage Roles/Channels rights are category-scoped, which bounds the blast radius |
| Compromised guild member (not linked) | See a channel only if given visibility; click buttons | Act: no identity; one hourly "link" hint |
| Compromised **linked** member's Discord account | Ack, ≤ 7 d mutes (hide a real problem, so bounded, audited and visible in the channel), `/ask` and channel chat as that user within the channel-safe set, and if `admin`, request a coding task (quota-limited, reviewed, owner-merged) | Approve, merge, run destructive tools, read secrets, read others' private chats, manage the integration. Orion's own login and TOTP are unaffected |
| Guild admin / Manage Webhooks / Manage Roles | Read the channels, change visibility, post fake alerts via a webhook | Make a fake alert's buttons work (no `DiscordAlertMessage` row); change anyone's Orion role; make Orion send into a channel that has become public (the guard blocks and alerts) |
| Guild admin invites a second bot or renames channels | Confusion, impersonation | Orion posts only to stored ids, not names |
| Author of text in a bridged channel | Try to steer an agent for other members | Tools are read-tier channel-safe, run with the triggering user's rights, with input quoted (§5.6) |
| Discord outage or ban | Alerts degrade to ntfy | Heartbeat still reaches ntfy; `source_stale` fires |

Residual risks, accepted: Discord (a third party) sees alert metadata, DM chat text and bridged-channel text; a Discord-side admin can read or open the channels (§4.1).

### 7.3 Alert content policy

Embeds carry: severity, event type, asset or source name, relative time, deep link. Not: IPs, MACs, flow or log excerpts, secrets, user names, container env, incident narratives. The same policy bounds replies in bridged channels (§5.4). The Orion page behind the link applies Orion's auth. A "detail level" setting is out of scope for v1.

### 7.4 Kill switch

Three layers, independent:
1. **Orion**: `SystemSetting discord.killSwitch = true` (Settings → Discord → "Disable now", or `psql`). Checked on every interaction, message, send and every 60 s by the idle loop; the bot disconnects and paths A and B stop. Works with Vault down. It also stops dispatcher posts and `/work`.
2. **Host**: `docker compose stop discord`; to stay stopped across deploys, remove `discord` from `COMPOSE_PROFILES` in `.env`.
3. **Discord**: Reset Token (kills the bot at once), kick the bot, delete the webhooks. Deleting the heartbeat webhook, or removing `/etc/orion/discord-heartbeat`, stops path C only.

## 8. Bootstrap

### 8.1 Manual steps (Discord's UI; once, ~10 min)

Discord forbids creating applications or bots by API with a user token, so these cannot be scripted. The installer prints this list and the setup page shows it as a checklist. Two cases.

**Existing bot (this install: Bot 1's application).** Skip creating an application. Instead: (1) Developer Portal → the existing application: copy the Application ID; Bot tab → **Public Bot off**; turn on **Message Content Intent** only; (2) Installation: Guild Install only, default scopes `bot` and `applications.commands`; (3) review the bot's **role in the guild** (it was built for host control): remove everything but the permissions of §4.4 and move the role to the bottom of the role list; (4) the token is moved to Vault in the cut-over (§9), not re-issued here; (5) webhooks made for Bot 1 point at its own channels; create new ones in the Orion `alerts` and `heartbeat` channels after the default set exists, and delete the old ones on the owner's approval at retirement (§9 step 5).

**Fresh install, no existing bot.**
1. Enable **Developer Mode** (User Settings → Advanced). Create a server, or choose an existing one.
2. Developer Portal → New Application. Copy the **Application ID**.
3. Bot tab → Reset Token → copy it once. **Public Bot off**. Turn on **Message Content Intent** only (Presence, Server Members stay off).
4. Installation: Guild Install only; scopes `bot` and `applications.commands`; permissions integer `309506100240` (setup).
5. Invite with the URL the installer or setup page prints:
   `https://discord.com/oauth2/authorize?client_id=<APPLICATION_ID>&scope=bot%20applications.commands&permissions=309506100240`
6. Create the default channels from the Orion admin screen (§4.5) after the token is saved (§8.2). Then apply the **Narrow permissions** step (§4.4).
7. For the heartbeat channel and, optionally, the alerts channel: Integrations → Webhooks → New Webhook; copy each URL (a secret).

### 8.2 Installer flow

1. `deploy/bootstrap.sh` (no Discord input): adds the `discord` profile to `COMPOSE_PROFILES`, brings up the idle container, mints the read-only Vault policy and token of §2.1, and prints "Discord: not configured, see docs/design/discord-integration.md §8". Idempotent.
2. **Configure**, via either path writing the same places:
   - **Setup page** (admin): Settings → Discord: (a) Application ID, which shows the invite URL; (b) paste the bot token, written to Vault server-side and discarded; (c) **Verify**: `GET /users/@me`, `GET /users/@me/guilds`, application flags (Message Content on?); (d) pick the guild; (e) **Create default set** (§4.5); (f) **Narrow permissions** check; (g) paste webhook URLs to Vault keys `alerts_webhook`, `heartbeat_webhook` (under `secret/orion/discord-webhooks`), after reading each webhook's `channel_id` (`GET /webhooks/{id}/{token}` needs no auth) and refusing unless it is the matching Orion channel (`alerts`, `heartbeat`) and the guard passes for it; (h) **Register commands**; (i) **Send test alert**. Non-secret ids go to `SystemSetting discord.config`.
   - **Headless**: `deploy/discord-bootstrap.sh`, modelled on `authentik-oidc-bootstrap.sh`: token from `--token-file` (root-owned, 0600), a hidden prompt, or stdin; never argv. It verifies against Discord (`curl -H @file`), writes Vault, prints the invite URL and the guild/channel ids it sees, and with `--heartbeat-webhook-file` (same channel check, so it needs the `heartbeat` channel and the token) installs `/etc/orion/discord-heartbeat` (0600) and a drop-in `NOTIFY_CMD=/opt/orion/deploy/dco/notify-discord.sh`. `--adopt --old-unit <unit>` refuses to proceed while that systemd unit is active (§9). Exit 0 updated, 3 nothing changed.
3. The idle loop sees the new Vault version, connects, registers commands, and sets the `discord` source healthy.
4. Each admin links their own Discord account (§3.1).

### 8.3 Upgrades

- The image is the Orion image, so it upgrades with every `deploy.sh`; `depends_on: orion healthy` means migrations ran first.
- Command changes re-register by manifest hash. New required **permissions or intents** change `REQUIRED_PERMISSIONS` or `REQUIRED_INTENTS`; the setup page compares with the value recorded at install and shows "re-authorise: use this URL" or "enable X in the portal". A release never *adds* an intent or a role-management permission without a design change.
- Rollback: set the kill switch (instant) or deploy the previous image.

### 8.4 Token and webhook rotation

- **Annual** rotation. `SystemSetting discord.tokenRotatedAt` is set whenever a token is saved from Orion (at adoption it is "now"; the admin may enter the real date); `discord.tokenRotateBy` defaults to +365 days and is editable. A worker job raises a `discord.token_rotation_due` event at 30 days, 7 days and daily once overdue; it routes through the normal sink, so it reaches **ntfy and the in-app notices as well as Discord** (Discord may be the thing that is broken).
- **Bot token**: Developer Portal → Reset Token (the old one dies at once; the bot disconnects, alerts fall to path B), paste the new one in the setup page (or `discord-bootstrap.sh --rotate`). Vault KV v2 keeps versions; destroy the old one afterwards.
- **Webhooks**: delete and recreate in Discord, update the setup page, re-run the heartbeat host-file step.
- **Suspected leak**: reset first, rotate second, then read the `AuditLog` for the window.

### 8.5 Testing

| Level | What |
|---|---|
| Unit, in CI | Authorization matrix: every command, button and channel message × {unlinked, readonly, user, admin, inactive, locked}; nonce reuse, expiry, wrong-user click; link-code single use; alert and task formatters (no mentions, no raw payload, links only to allow-listed origins); chunking; manifest hash; private-channel guard (public by inheritance, role drift); no role-endpoint wrapper; bot role and setup-admin overwrites do not block the guard; no model SDK import and no `room-agents` import in the bot; `readonly` and `user` cannot read admin-only alert data (`/status`, `/alerts`, Escalate, channel-safe tools) while `user` can Ack and Mute; work-request quotas and that no chat tool can create one |
| Integration, in CI | Discord REST and gateway faked: idle → configured → connected; kill switch; 429 `Retry-After`; duplicate event handled once; outbox replay; message in a non-ingress channel dropped before content is read; dispatcher faked (202, 409, 429, 503) |
| Container smoke (CI) | The `discord` service starts unconfigured and reports healthy |
| Shell | `notify-discord.sh` against a local HTTP listener: URL never in argv, non-zero exit on failure |
| Manual, once per release that touches it | A throwaway guild and a separate application: invite, create default set, **category-scoped Manage Channels/Roles still allow channel creation and overwrites**, narrow step, **edit overwrites on a channel created after narrowing**, **archive a channel after narrowing**, link, `/status`, alert with each button, recovery edit, DM and channel chat, a channel made public by hand is blocked, `/work` against a stub dispatcher, kill switch, bot-down fallback, heartbeat with Orion stopped |

## 9. Cut-over and retirement of the standalone bots

Nothing is deleted by an agent or by the installer. The owner runs or approves each step. Bot 2 was never deployed.

**Why order matters.** Bot 1 and Orion would share one application and token. Discord sends each event to every session on a token, so two live sessions both receive every message and both would answer. Bot 1 must be **stopped before Orion's gateway connects**. Alerts reach ntfy only until step 4: path B needs a guard-verified channel, which needs the token.

**Cut-over (owner, ~15 min, brief gap in bot replies):**
1. **Prepare Orion without a token:** deploy the integration (slices D1–D14 and D16), then do only §8.2 (a). Steps (c)–(f), (h), (i) and the heartbeat file need the token or the `heartbeat` channel and wait for step 4. Note the unit: `systemctl status <bot-unit>`; `systemctl cat <bot-unit>` for its unit and secrets file.
2. **Stop and disable Bot 1:** `sudo systemctl disable --now <bot-unit>`. Confirm: `systemctl is-active <bot-unit>` reports inactive and the process is gone. Nothing is deleted yet.
3. **Move the token into Vault** from its secrets file with `discord-bootstrap.sh --adopt --old-unit <bot-unit> --token-file <path>` (it refuses if the unit is active). Optionally, and recommended because the token has sat in a file on a host: Reset Token in the portal first and use the new one; that also makes any copy of the old token useless, so the old bot cannot come back by accident.
4. **Verify** (§8.5 manual list on the live guild): connect, create the default set, create the alerts and heartbeat webhooks in the new Orion channels (§8.1 fresh-install step 7), save them through §8.2 (g) and install the heartbeat file, register commands, clear Bot 1's global commands if any (`GET /applications/<APPLICATION_ID>/commands`; if non-empty, with the owner's approval `PUT /applications/<APPLICATION_ID>/commands` with `[]`; `--adopt` lists them), link, `/status`, an alert with buttons, DM chat, channel chat, narrow permissions.
5. **Retire Bot 1 right after verification (no soak period):** it is already stopped and disabled. Remove its files on the owner's approval: unit file, virtualenv, secrets file and its per-user history and audit files (archive them first if the owner wants the record; they hold other people's messages). Revoke what it used on hosts: the SSH key and any `sudoers.d` rule for Ansible, Wake-on-LAN and shutdown, from `authorized_keys` and `sudoers.d`.
6. **Rollback until step 5 deletes files:** set the kill switch (or `docker compose stop discord`), reset the token if Orion used the old one and issue a new one for Bot 1, then `systemctl enable --now <bot-unit>`. Bot 1's commands re-register on its start; if step 4 cleared its global commands, it re-registers those too.

**Bot 2 (never deployed):** nothing is running. In the cluster GitOps repo, confirm no manifests, ServiceAccount, ClusterRole (pod-delete, rollout-restart and node-uncordon permissions are the notable part) or Vault role for it were ever committed; delete any that were through a normal GitOps PR, never `kubectl`. Reset the Discord token of its application if one was created.

## 10. Data model and configuration summary

| Item | Where | Notes |
|---|---|---|
| `DiscordIdentity { id, discordUserId @unique, userId @unique → User, linkedAt }` | Prisma | Cascade on user delete |
| `DiscordAlertMessage { id, dedupKey, channelId, messageId, createdAt }`, unique `(channelId, messageId)`, index `dedupKey` | Prisma | Pruned after 30 d. Button authority comes from this table |
| `DiscordChannel { id, discordChannelId @unique, purposeKey @unique, name, direction, status active\|archived\|blocked, verifiedPrivateAt }` | Prisma | Every bot channel action must match a row |
| `DiscordChannelAccess { channelId, kind role\|user, discordId }` | Prisma | The allow-list the guard and Reconcile compare against |
| `DiscordRoute { id, eventType, minSeverity, source?, channelId, pingRole }` | Prisma | §4.3 |
| `DiscordRoomBridge { roomId @unique, channelId, mode, enabledBy, enabledAt }` | Prisma | §5.4 |
| `AgentWorkRequest { id, userId, source, title, problem, status, taskId, branch, outcome, createdAt }` | Prisma | §6.2; the worker sends it |
| `DiscordTaskMessage { taskId @unique, lastState, lastGateState, lastRound, channelId, messageId }` | Prisma | §6.4 |
| Delivery outbox | Existing `SecurityEvent` rows: at or above the alert severity with no `DiscordAlertMessage` for its `dedupKey` = undelivered | No new queue |
| Secrets | Vault `secret/orion/discord`: `bot_token` (container only); `secret/orion/discord-webhooks`: `alerts_webhook`, `heartbeat_webhook` | KV v2 versions |
| Non-secret config | `SystemSetting`: `discord.config`, `discord.enabled`, `discord.killSwitch`, `discord.manifestHash`, `discord.tokenRotatedAt`, `discord.tokenRotateBy`, `discord.agentRequests.*` | Admin-only API |
| Transient state | Redis: link codes, confirm nonces, interaction and message dedupe, gateway lease, connected flag, guard cache, send queue (request and result keys) | TTLs as above |
| Source health | `discord` catalog entry | Stale → ntfy |
| Code | `apps/web/src/discord/` (entry, handlers, authz), `lib/discord/` (client wrapper, formatter, sink, channel manager, guard), `app/api/discord/*`, a worker job for work requests and task events, `deploy/discord-bootstrap.sh`, `deploy/dco/notify-discord.sh` | |
| Dependency | `@discordjs/rest`, `@discordjs/ws` (§2.5) | Owner-only path |

## 11. Slice plan

Each slice is under about 300 added lines including tests, in dependency order. "Owner" marks paths only the owner merges (migrations, deployment, security and login code, dependencies, installer, agent tools). A slice that grows past the limit is split before it is built.

| # | Slice | Delivers | Depends on | Owner action |
|---|---|---|---|---|
| D1 | `fetch` webhook client (429 handling, no secrets in errors) + alert formatter + sink interface; webhook URLs from Vault; extends `feat/discord-alerts` if landed | Path B | – | Merge (security path); webhook into Vault |
| D2 | Prisma: `DiscordIdentity`, `DiscordAlertMessage`, `DiscordChannel`, `DiscordChannelAccess`, `DiscordRoute`, `DiscordRoomBridge`; `discord` catalog source | Foundation | – | Merge (migration) |
| D3 | `deploy/dco/notify-discord.sh` + README + shell tests | Path C | – | Merge (deployment); create webhook |
| D4 | Admin API `/api/discord/*`: token and webhooks to Vault, kill switch, `tokenRotatedAt`; no secret returned | Setup backend | D1, D2 | Merge (security path) |
| D6a | `discord` compose service, idle-until-configured, scoped Vault policy and token, Redis lease and send queue, health file, `bootstrap.sh` profile and periodic Vault token | Container that runs and does nothing | D2, D4 | Merge (deployment) |
| D6b | Add `@discordjs/rest` + `ws`; `lib/discord/client.ts`; gateway connect and resume, command registration by hash, kill switch, `discord` source health | Connected bot | D6a | Merge (dependency) |
| D6c | Admin API: verify (incl. intent flag), guilds and roles, test alert, all through the send queue and the container (§2.1), so the web process never holds the token | Setup verification | D4, D6b | Merge (security path) |
| D5 | Settings → Discord page: checklist (§8.1), invite URL, steps (a)–(i), link-my-account | Setup UI | D4, D6c | – |
| D7 | `/link`, `/unlink`, `authorize(user, action)`, confirm nonces, rate limits, audit | Authorization core | D2, D6b | Merge (security path) |
| D8 | Channel manager (category with overwrites; channels created under it without overwrites, then access added; rename, archive, set access), private-channel guard, no-role-endpoint test, audit | Backend for §4 | D2, D6b | Merge (security path) |
| D9 | Admin API and routing resolver: channels, access, routes, drift, Reconcile, default set creation (§4.5), narrow-permissions check | §4 API | D8 | – |
| D10 | Admin screen UI: Channels, Access, Routes, Bridges, warnings | §4 UI | D9, D5 | – |
| D10a | Orion-side ack and mute API at `requireWriteAccess` level (`user`+`admin`; mute capped 7 d), shared check for web and Discord (§3.2); first writer of `Asset.muteUntil`, with a web control for admins and users | Owner decision 7 | D2 | Merge (security path) |
| D11 | Bot alerts: Ack, Mute (buttons and `/mute`), Open, recovery edit, outbox replay, routing, webhook fallback with last-verified guard | Path A with buttons | D1, D7, D9, D10a | – |
| D12 | `/status`, `/alerts` from DCO tables (admin-only, §3.2) | Replaces Bot 1 status | D7 | – |
| D13 | Chat in DM and ephemeral `/ask`: private room, relay, budgets, redaction, injection controls (§5.6), "no model SDK" test | Chat | D7 | Merge (security path) |
| D14 | Channel ingress and bridge: Message Content handling, ingress allow-list by id, bridge rooms, channel-safe toolset, banner in the room view, unlinked hint | Replaces Bot 1 channel chat | D9, D13 | Merge (security path) |
| D15 | Escalate button: read-only run in a thread, per-alert limit | Replaces Bot 2 Escalate | D11, D13 | – |
| D16 | `deploy/discord-bootstrap.sh` (headless, `--adopt --old-unit` which also lists and offers to clear Bot 1's global commands, rotate, webhook channel check) + `docs/DISCORD.md` runbook (§8, §9) | Scripted bootstrap and cut-over | D3, D4 | Merge (installer); run the cut-over |
| D17 | Token rotation reminder job (`discord.token_rotation_due`) | §8.4 | D4 | – |
| DA0 | Compose: the three `DISPATCHER_REQUESTS_*` variables in `orion-worker`'s own environment block (not `x-orion-env`), values from `deploy/.env` | Token only in the worker | – | Merge (deployment) |
| DA1 | Prisma `AgentWorkRequest`, `DiscordTaskMessage`; worker sender job (re-checks, builds the request, stores outcome) with quotas | Request path to the dispatcher via Orion | D2, D7, DA0 | Merge (migration, security path) |
| DA2 | Task events: worker poller of the dispatcher read API, one message per task, untrusted-text rules (§6.4), `agents` route | Events in Discord | DA1, D9, D11 | – |
| DA3 | `/tasks`, `/task` (read-only, per-role) | Status from Discord | DA2, D7 | – |
| DA4 | `/work` modal, preview, confirm, quotas, optional admin hold; admin-screen settings for `minRole` and caps | Requesting work | DA1, D7 | Merge (security path) |
| DCO-F | **DCO follow-up, not Discord:** workload, PVC, endpoint, certificate and Longhorn-volume rules (§1.2) | Bot 2 parity | DCO 1b, 1d-c | Pending open question 1 |
| D-bk | Backup-window button (§3.4) | Only once the Orion action exists | DCO Q2 | Not scheduled |

Order and cut-over: D1, D2 and D3 are independent and go first. Bot 1 can be cut over once D1–D14 and D16 are merged (alerts, status, chat in DM and channels, channel management); D15, D17 and DA* follow. D6b and D14 are the likeliest to need splitting.

## 12. Open questions for the owner

1. The old cluster-monitor bot checked crashing pods, full or stuck PVCs, unreachable service endpoints, certificate expiry and Longhorn volume health; Orion doesn't check all of these yet — build them into Orion? It also restarted things on its own (deleted stuck pods, restarted deployments, uncordoned nodes) — should Orion do that automatically, never, or only through its approval-gated agent actions?
2. Which severity may ping a Discord role, and who is in that role? (Channels are private, so the ping reaches only people who can see the channel.)
3. Coding-agent requests (§6.3): admins only (proposed), or also `user`-role members? If `user`, must an admin confirm each request in the Orion web UI before it is sent to the dispatcher?
4. Coding-agent repos: only the single repo configured for the dispatcher today (proposed), or a short allow-list the dispatcher also accepts?
5. Task events channel (§6.4): all dispatcher requests in that repo, including Orion's own self-improvement ones, or only those requested from Discord?
6. Limits for Discord-originated requests: 3 per user per day, 1 per hour and 5 per day across Discord, on top of the dispatcher's own caps. Right numbers? Should Orion also cap spend?
7. Shared-channel chat (§5.4): replies limited to alert-level data (status, open alerts, names, counts), because every channel member can read them. Is that the right level, or should shared channels get more (or less)?
8. Agent-written text: Discord shows only state, gate result and links (proposed). Should it also show agent summaries if the dispatcher is changed to provide them, with the untrusted-text rules of §6.4?
