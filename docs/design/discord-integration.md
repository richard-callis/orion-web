# Design: Discord integration in Orion (replaces the standalone bots)

Status: proposal, revision 1 · 2026-11-29 · docs only. Names, hosts and IDs are placeholders (`orion.example.com`, `10.0.0.x`, `<APPLICATION_ID>`, `<GUILD_ID>`, `<CHANNEL_ID>`); no real token, ID or channel name appears here.

Goal: one Discord integration, built into Orion and installed by `deploy/bootstrap.sh`, replaces the two standalone bots. Alerts reach Discord, a linked person can look at status and talk to an Orion agent from Discord, and nothing is possible from Discord that Orion would not allow that person to do elsewhere. A fresh install can reach a working integration with only the Discord-side steps that no installer can do (§7.1).

## 1. Goals, non-goals and what moves

**Goals**
1. Alert delivery to Discord with Ack, Mute, Escalate and Open-in-Orion, for SOC and DCO events.
2. A minimal, read-mostly command set (status, open alerts) and private chat with Orion agents.
3. Fully bootstrappable and upgradable from the installer; secrets only in Vault.
4. The out-of-band heartbeat can reach Discord while Orion, its database or Vault is down.
5. A kill switch that works when Orion is half-broken.

**Non-goals**
- Controlling hosts. No Wake-on-LAN, shutdown or Ansible from Discord (§1.1).
- Auto-recovery of the cluster. No pod deletes, restarts or uncordons from Discord.
- A second LLM client. The Discord layer calls no model; chat goes through the existing room-agent path (§5).
- Replacing ntfy. It stays as the independent second out-of-band channel, since Discord is a third party that can be down.
- Multi-guild or public-bot use. One private guild; the application is not public.

### 1.1 Bot 1 ("Discord Ansible Control Bot") → Orion

| Bot 1 feature | Decision | Reason |
|---|---|---|
| Slash: server status and listing from an Ansible inventory | **Moves, re-sourced.** `/status` reads Orion's DCO `Asset`, `ExpectedContainer` and `SourceHealth` rows (read-only) | Orion's inventory is the source of truth; the Ansible inventory is not in Orion |
| Slash: Wake-on-LAN, graceful shutdown with confirmation | **Dropped** as general commands | Orion is advise-only for TrueNAS and network gear and holds no write credentials. Power actions are outside Orion's permissions. The one exception, the on-demand backup power window, is not an Orion action yet (DCO Q2). If Orion gains it, Discord may expose it only as an admin-only, confirmed, audited button on that single action (§3.4). Nothing is built for it now |
| Natural-language control via Claude in one channel | **Moves as chat** (§5): DM and ephemeral `/ask` to Orion agents. No shared-channel chat by default | Bot 1 called Claude directly. Orion's rule is every LLM call goes through the default provider and records usage; the room-agent path does both |
| Claude Code invocation | **Dropped** | Arbitrary code execution from a chat message is outside every Orion permission tier. Orion's own Claude Code integration runs inside the sidecar and executor with their own gates |
| Custom tools needing approval by DM from one approver | **Dropped; replaced.** Orion's `ToolApprovalRequest`, `ActionPolicy` tiers and plan approval stay the only approval system. Discord only notifies and deep-links (§3.3) | Two approval systems would let the weaker one win. The approver-by-DM idea is kept as "deny from Discord is allowed, approve is not" |
| Role/user allow-lists | **Moves** as: linked Orion identity + live Orion role + guild and channel allow-list (§3) | Discord roles are editable by anyone with Manage Roles; they cannot be an authority |
| Rate limiting, audit log | **Moves** to `rateLimitRedis` and the hash-chained `AuditLog` (§3.5) | Already exist in Orion |
| Per-user conversation history files | **Dropped.** History lives in the user's private Orion chat room (`ChatMessage`), under the existing rule that admins do not read other users' chats (§5) | Files on a host bypass that rule |

### 1.2 Bot 2 ("Cluster Monitor Bot") → Orion

Never deployed, so there is nothing to migrate. Its checks map to DCO as follows (DCO slice names from `dco-visibility.md` §12):

| Bot 2 check (interval) | Orion today | Status |
|---|---|---|
| Nodes (60 s) | `dco.host.down` from k8s NotReady > 3 min feeding the per-asset state machine (1c/1d); `security-poll-k8s` events | Covered once the cluster env has a connected gateway |
| Pods (60 s) | `security-poll-k8s` (events) and the `dco_k8s_snapshot` data path (1b) | **Gap:** no rule for crash-looping, Pending or unready workloads |
| CoreDNS (60 s) | Orion's own CoreDNS container: `ExpectedContainer` rules, shipped in 1d-b | Orion's container covered; **gap** for the cluster's CoreDNS pods |
| Vault pods (60 s) | Orion's Vault health shipped in 1d-b; ExternalSecret / ClusterSecretStore health is 1d-c | Partly covered; the cluster's Vault pods are the same gap as pods |
| Longhorn (120 s) | Backup stalled/failed rules (2a); snapshot already reads Longhorn volumes | Backups covered in 2a; **gap** for volume health (degraded, faulted) |
| PVCs (120 s) | Snapshot data path only | **Gap** |
| Service endpoints (120 s) | None (the power probe is TCP to a host, not a service check) | **Gap** |
| Certificate expiry (3600 s) | None | **Gap** |
| Tiered auto-recovery | None, and not planned | **Dropped** (§1.3) |
| Alerts channel with Escalate button | Alert delivery + Escalate to an Orion agent (§2.4, §3.3) | Moves |

The gaps are DCO work (workload, PVC, endpoint, certificate and Longhorn-volume rules over the existing snapshot), not Discord work. They are listed as **DCO-follow-up** in §10 so the Discord slices do not depend on them: whatever rules exist raise `SecurityEvent`s, and the Discord layer delivers every event the same way.

### 1.3 Why auto-recovery is dropped

Pod deletes, deployment restarts and node uncordons are write actions on the cluster. Cluster changes in this homelab go through GitOps, and restart-class tools are `destructive` in `chat-tool-policy.ts` (`DESTRUCTIVE_GATEWAY_TOOLS`). A bot with a token that any Discord admin can reset is the wrong place to hold that. If the owner wants tiered recovery later, it belongs in an `ActionPolicy`-gated agent action in Orion (tiers `auto|approve|escalate|notify`, audited in `ActionAudit`), never triggered from a Discord button. Escalate (diagnose and recommend) stays.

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
  GW <-- WebSocket, outbound --> BOT
  BOT -- in-process lib calls --> PG
  BOT --> RD
  BOT -- token at boot --> V
  WEB -- alerts via bot or webhook --> GW
  WEB --> WH
  HB -- root-only file, no Orion --> WH
```

### 2.1 Where the gateway connection runs: a dedicated container

A new compose service `discord`, same image as `orion` (`ghcr.io/${GITHUB_ORG}/orion-web`), `command: node discord.js`, `restart: unless-stopped`, under a `discord` profile that `bootstrap.sh` enables by default. Not the worker, because:
- The worker owns every cron job and drains for up to 75 s on stop; a gateway session riding on it drops on every deploy and on every worker crash from an unrelated job.
- It loads a ~3 GB injection model. The bot needs ~150 MB.
- A Discord outage or a library bug must not be able to stall task execution, and the reverse.
- The kill switch and `docker compose stop discord` should remove the integration without touching the worker.

It reuses the Orion image's database, Redis and mTLS Vault-certificate settings, but **not** the shared `VAULT_TOKEN` of `x-orion-env`, which can be a broad break-glass token (see the comment in `lib/vault.ts`). `bootstrap.sh` mints a policy `orion-discord-read` (read on `secret/data/orion/discord` only) and a token for it, stored like the other generated secrets in `deploy/.env` (root-only), and passes only that token to this service. It has `depends_on: orion: service_healthy` and a heartbeat-file healthcheck like the worker's. It has **no published port and no ingress route**: Discord is reached outbound only. Orion needs no public endpoint for it.

**Rejected: Discord HTTP interactions endpoint.** It needs a public HTTPS URL reachable by Discord (a Traefik route, a WAF rule, signature verification on the request path) and cannot deliver DMs, so chat would need a gateway anyway. See Q3.

### 2.2 Idle-until-configured, single instance, restart and HA

- The container always starts. With no `secret/orion/discord` token, or `discord.killSwitch` set, it idles healthy and re-checks every 60 s (the DCO pattern: always present, idle until configured). Configuring needs no compose change or restart. It reconnects when the Vault secret's version or the config revision changes.
- **One instance.** The guild is one shard. A Redis lease (`discord:gateway-lock`, 30 s TTL, refreshed) stops a rolling deploy or a stray second container from holding two sessions; interaction ids are also de-duplicated in Redis (`SET NX`, 5 min). Active/active is not a goal.
- Restart: Docker restarts the process; the client resumes the session or re-identifies. Alerts raised while it is down are not lost: delivery is driven from `SecurityEvent` rows (outbox, §2.3), so on reconnect the bot sends what was not delivered, newest first, capped at 20 with one "N more" line.
- HA is the webhook fallback (§2.3) plus the heartbeat path. A dead bot degrades alerts to plain webhook posts; it never silences them.
- Health: a `discord` source in the DCO catalog (`SourceHealth`), `lastSeenAt` = last successful gateway heartbeat ack or REST send. If it goes stale, `source_stale` fires and reaches ntfy (not Discord, which is the thing that is down).

### 2.3 Alert delivery: bot first, webhook as fallback, heartbeat independent

Three paths, one rule: **the path that must work when Orion is down must not use Orion.**

| Path | Used for | Depends on | Carries buttons |
|---|---|---|---|
| A. Bot (REST `POST /channels/{id}/messages`) | Normal SOC/DCO alerts | Orion, Postgres, Redis, Vault (token), the bot | Yes (Ack, Mute, Escalate, Open) |
| B. Alert webhook (URL in Vault) | Fallback when the bot is down; today's `NotificationChannel` Discord type and the in-flight `feat/discord-alerts` | Orion, Vault | No (only application-owned webhooks may send components, and these are plain channel webhooks) |
| C. Heartbeat webhook | "Orion is down", "Postgres is not ready", recovery | A root-only file on the host. Nothing else | No |

- **State of the building block.** `feat/discord-alerts` has not landed: as of this writing its branch has no commits beyond `main`, and `main` has only the task-event Discord webhook in `lib/notifications.ts` (webhook URL in the `NotificationChannel` table, masked in the API) and no Discord path in `security/notification-service.ts` (ntfy and Slack from env only). This design treats that PR as path B. If it lands first, slice D1 extends it; if not, D1 is the same thing, kept small. Either way new Discord webhook URLs go to Vault, not the DB (§7).
- **One sink interface.** `sendAlert(event)` fans out to ntfy, Slack, Discord. Discord picks A when the bot reports connected (Redis flag with a 90 s TTL) and B otherwise. Never both for one event. Quiet hours (`socQuietHours`) and the existing priority rule apply first.
- **Message shape.** One embed: severity colour, title, asset or source, time, a deep link to Orion (`https://orion.example.com/...`). No raw payload, no IP lists, no log lines (§6.3). `allowed_mentions: { parse: [] }` on every send; a role ping only for the one configured critical role.
- **Lifecycle.** `DiscordAlertMessage` maps `{dedupKey → channelId, messageId}`. A repeat updates the same message; recovery edits it ("recovered after N min", button row removed). Because DCO dedup keys are per outage or per run, this gives one message per incident.
- **Out-of-band heartbeat.** `deploy/dco/orion-heartbeat.sh` already calls `NOTIFY_CMD "<subject>" "<message>"` after ntfy. The new `deploy/dco/notify-discord.sh` is that command. It reads the webhook URL from `/etc/orion/discord-heartbeat` (root-only, mode 0600), builds JSON with `printf` and posts it with `curl -K <file>` so the URL is never in argv, in `ps`, or in the journal. The heartbeat script needs no change. A separate webhook and channel from path B means a leaked alert webhook cannot spoof "Orion is down" and vice versa.

### 2.4 Slash commands and interactions

- **Registration.** Guild commands only (`PUT /applications/<APPLICATION_ID>/guilds/<GUILD_ID>/commands`), never global, so the commands never exist in any other server. The command manifest is code. On boot, the bot hashes it, compares with `SystemSetting discord.manifestHash`, and bulk-overwrites only on change. The setup page has a "Re-register" button.
- **Commands (v1).** `/link <code>`, `/status [asset]`, `/alerts`, `/mute <asset|event> <duration>`, `/ask <text>`, `/ask-new` (fresh chat), `/unlink`. No command takes a host name that reaches a shell, a URL, or a path.
- **Buttons on alerts.** `custom_id` is `a:<action>:<shortId>`: an opaque id, never state, never a host name. On click the handler loads the `DiscordAlertMessage` by `(channelId, messageId)`, so a message forged by a webhook, or a button on an old message, maps to nothing and does nothing. Actions:
  - **Ack**: sets the event's acknowledgement, as the Orion UI does.
  - **Mute 1 h / 4 h**: sets `Asset.muteUntil` (or an event-type mute); bounded (§3.4).
  - **Escalate**: asks an Orion agent for a read-only diagnosis of that event and posts the result in a thread under the alert (§5.4).
  - **Open in Orion**: a link button (no interaction). It needs the bot; the webhook path puts the URL in the embed.
- **Always answer within 3 s.** Handlers `deferReply` (ephemeral where the answer is personal), then follow up. Slow work (Escalate, `/ask`) never blocks the gateway loop.

## 3. Identity and authorization

### 3.1 Linking a Discord user to an Orion user

Orion's login is SSO (Authentik OIDC) or local; Discord has no way to prove who someone is to Orion. So the link is made from the **Orion side while logged in**, and the Discord side is attested by the signed interaction payload:

1. In Orion, Settings → Discord → "Link my account" (any role) shows a one-time code (8 chars, 10 min TTL, single use). Only a hash is stored (Redis).
2. In Discord the person runs `/link <code>` (ephemeral reply). Discord supplies the user id in the interaction; the bot cannot be spoofed on it.
3. Orion creates `DiscordIdentity { discordUserId @unique, userId, linkedAt }`, and audits `discord.link`.

Never matched by Discord username, display name, email or guild role. One Discord id ↔ one Orion user; an Orion user may link at most one Discord id. `/unlink`, deactivating the Orion user (`active=false`), a login lockout (`lockedUntil`), or an admin "unlink" removes the capability immediately.

### 3.2 Roles: live, and capped

Every interaction re-reads the `User`: `role` (`admin|user|readonly`, recomputed from Authentik groups at each login), `active`, `lockedUntil`. Nothing about the user is cached in the bot or in `custom_id`.

**Discord is a reduced-privilege surface.** A Discord session carries no Orion TOTP and no browser session, so a stolen Discord account must not equal a stolen Orion account. The effective capability is `min(Orion role, Discord ceiling)` where the ceiling is `user`:

| Capability | readonly | user | admin |
|---|---|---|---|
| `/status`, `/alerts`, open links | yes | yes | yes |
| Ack | no | yes | yes |
| Mute (≤ 24 h default, hard max 7 d) | no | yes (assets they may see) | yes |
| `/ask` and DM chat | no (no tools for readonly anyway) | yes, tool policy of a `user` | same as `user` (no admin-only tools) |
| Escalate | no | yes | yes |
| Manage the integration (config, token, kill switch, unlink others) | no | no | **Orion web only**, never from Discord |

### 3.3 What is never allowed from Discord

Regardless of role, in any channel or DM:
- **Approving** anything: `ToolApprovalRequest`, `approve_execution`, plan approval, `ActionPolicy` `approve`-tier actions, containment. Orion may post a "needs approval" notice with a link; the decision happens in Orion, where TOTP and the full session apply. **Denying** is allowed (the safe direction) for `user`-role and up.
- Any tool in `ADMIN_ONLY_CHAT_TOOLS` or `DESTRUCTIVE_GATEWAY_TOOLS` (`chat-tool-policy.ts`), and any `write_secret` or secret-reading tool. The Discord chat toolset is built from the read-tier registry only.
- Environment, gateway, user, role, API-key, notification-channel or Discord-config changes.
- Anything outside Orion's own permissions: no TrueNAS, UniFi, Cloudflare or power write, no kubectl write, no shell. (Orion has no credentials for them; the design adds none.)
- Reading another user's chats or private notes.

### 3.4 Confirmation, power actions, rate limits

- **Confirmation** for any state change that is not Ack or a ≤ 1 h mute (longer mutes, any future power action): the bot replies ephemerally with the action in words and a Confirm button. The `custom_id` is a nonce (Redis, 60 s TTL, bound to `{discordUserId, action, args-hash}`), single use; a different user clicking it, or a second click, does nothing. Confirm re-runs the authorization check; it does not trust the first check.
- **Power actions** exist in Discord only to the extent Orion already permits them: today none. If the on-demand backup window becomes an Orion action, it is `admin`-only, confirmed, shown with the linked backup state and expected off time, audited, and requires the Orion action's own policy tier; the Discord layer adds no new capability and ships in a separate slice.
- **Rate limits** (`rateLimitRedis`, keyed on `discordUserId`): 20 interactions/min, `/ask` 6/min, 60 `/ask`/day, `Mute` 10/h; per-guild 120 interactions/min. Over the limit: an ephemeral "slow down", no work done. LLM spend is bounded by the existing `beginBudgetedRun` agent budgets; there is a per-user daily token cap (default 200 k, configurable).

### 3.5 Audit

Every command and button, allowed or denied, writes an `AuditLog` row (hash-chained, `logAudit`): `discord.<command|button>`, the Orion user id, `discordUserId`, interaction id, outcome (`allowed|denied:<reason>`), target ids. Never message text or tokens (chat content is already in the user's private room). Admins see the audit log in Orion; the bot adds no log file on the host.

## 4. Alert-channel visibility (who reads what)

Discord channel permissions, not Orion roles, decide who can read the alerts channel. So alert content is written for the least-trusted reader of that channel (§6.3). The linking step decides who can *act*; being in the guild gives no Orion access at all. Unlinked users get one ephemeral "link your account" reply and nothing else. The bot ignores guilds other than `<GUILD_ID>` (leaves any it is added to) and channels not on the allow-list.

## 5. Chat with Orion agents and Nova

### 5.1 Surfaces

| Surface | Default | Why |
|---|---|---|
| **DM to the bot** | on | Private to the person; message content is delivered for DMs without the privileged Message Content intent |
| **`/ask` in any allowed channel** | on, **ephemeral** reply | Only the asker sees the answer; works without the privileged intent |
| **@mention of the bot in a channel** | **off** | The reply would be visible to everyone in the channel |
| Shared ops channel bridged to an Orion room | **off**, Q5 | Everyone in the channel would read the room; needs room membership design |

### 5.2 Per-user privacy and history

Each linked user gets one private `ChatRoom` (type `direct`, name `discord:<userId>`) with exactly two members: the user and their agent (Nova or the agent they choose with `/ask agent:<name>`). `requireRoomMember` already gives "no admin bypass". The bot never reads or relays any room the user is not a member of. History is the room's `ChatMessage`s and the existing compaction; `/ask-new` opens a fresh room and leaves the old one for the user to delete in Orion. There are no history files on the host.

### 5.3 Path and cost

Inbound text becomes a `ChatMessage` (`senderType: 'human'`, `userId` = the linked user) followed by the same `triggerRoomAgentReplies` the web handler calls. Replies arrive on the room's Redis channel (`subscribeToChatRoom`) and the bot relays them: split at 1,900 chars on paragraph boundaries, capped at 3 messages, then a link to the full reply in Orion. Budgets, token accounting and the default provider are inherited from that path; the Discord layer imports no model SDK, and a test asserts it. Replies go through `redactSecrets` before sending.

### 5.4 Escalate

Escalate posts a task to an Orion agent with the event's id (not its raw text) and a read-only toolset; the result is posted in a thread under the alert, with a link. It is the one action that spends tokens on behalf of an alert, so it is rate-limited per alert (one run per alert per 15 min) as well as per user.

### 5.5 Prompt injection from Discord text

Threat: someone in the guild, or text inside an alert (a hostname, a log line), tries to steer an agent.

1. **Only linked users' own messages reach a model**, as the *user turn*, never concatenated into a system prompt, tagged `[via Discord]`.
2. **The bot never reads channel history or other people's messages**: it has no Read Message History permission and no Message Content intent. The usual vector, text a victim's agent reads that another member wrote, does not exist. Replied-to messages, quoted text, embeds, attachments and link previews are ignored.
3. **Alert fields are untrusted.** Escalate passes ids; the agent fetches fields through the existing tools, which pass external text through `sanitize-context` and the injection classifier. A flagged field is withheld, as for notes.
4. **A successful injection is bounded** by the chat tool policy (§3.3): read-tier tools only, `checkToolPermission` and environment tiers still apply, no secrets, no write tools. The worst case is a read of what that user may already read.
5. **Output is neutralised**: no mentions (`allowed_mentions` empty), embeds suppressed on agent text, markdown links outside the Orion origin stripped, secrets redacted.
6. The inbound text is scored by the classifier for logging; a high score does not block, it removes tools for that turn.

## 6. Security review

### 6.1 Token and permissions

| Item | Choice |
|---|---|
| Bot token | Vault `secret/orion/discord` key `bot_token`. Read at container boot and on version change with the scoped read-only token above (never the shared `VAULT_TOKEN`, never agent-reachable). The token itself is never in `.env`, argv, the DB, logs or `custom_id` |
| Vault write | `writeVaultSecret` / `updateVaultSecret` from the setup page (admin only; agents have no tool for the Discord path) |
| Application | Private (Public Bot off), OAuth2 code grant off, guild install only |
| Privileged intents | **All off** (Presence, Server Members, Message Content). Non-privileged only: Guilds and Direct Messages (DM text is delivered without Message Content). Guild Messages is not requested: channel @mention chat is off (§5.1), and slash commands and button clicks arrive as interactions regardless of intents |
| Permissions | View Channels, Send Messages, Embed Links only: integer `19456`. No Read Message History, Mention Everyone, Manage Webhooks, Manage Messages, Attach Files, Administrator |
| Channel scope | After inviting, remove the three permissions from the bot role and grant them by channel override on the alerts channel only (§7.1). The bot then cannot see any other channel |
| Webhooks | Created by hand (§7.1) so the bot needs no Manage Webhooks. One for alerts, one for heartbeat |

### 6.2 What an attacker could do

| Attacker | Can | Cannot / limit |
|---|---|---|
| Holds the bot token (leak) | Post as the bot (phishing in a trusted voice), read new alerts live, DM people who share the guild, open a competing gateway session | Make Orion do anything: Orion acts only on interactions its own gateway session receives from Discord and on rows it created, never on messages a token holder posts. Fix: reset the token (kills it at once), then rotate (§7.4) |
| Compromised guild member (not linked) | Read the alerts channel if allowed by Discord perms; click buttons | Act: no identity, one ephemeral "link" reply |
| Compromised **linked** member's Discord account | Ack, ≤ 7 d mutes (muting an alert hides a real problem, so mutes are bounded, audited and shown in the channel), `/ask` read-tier chat as that user | Approve, run destructive tools, read secrets, read others' chats, manage the integration. Orion's own login and TOTP are unaffected |
| Guild admin / Manage Webhooks | Post fake alerts via a webhook; edit channel perms; add or remove roles | Make a fake alert's buttons work (no `DiscordAlertMessage` row; webhooks cannot send components); change anyone's Orion role (roles come from Orion) |
| Guild admin invites a second bot or renames channels | Confusion, impersonation | Orion posts only to ids in config, not names; the guild allow-list is by id |
| Discord outage or ban | Alerts degrade to ntfy | Heartbeat still reaches ntfy; `source_stale` fires |

Residual risks, accepted: Discord (a third party) sees alert metadata and the DM chat text; an attacker holding a *Discord-side* admin account can read the alerts channel.

### 6.3 Alert content policy

Embeds carry: severity, event type, asset or source name, relative time, deep link. Not: IPs, MACs, flow or log excerpts, secrets, user names, container env, incident narratives. The Orion page behind the link applies Orion's auth. A "detail level" setting (`minimal` default) is out of scope for v1.

### 6.4 Kill switch

Three layers, independent of each other:
1. **Orion**: `SystemSetting discord.killSwitch = true` (Settings → Discord → "Disable now", or `psql`). Checked on every interaction, every send and every 60 s by the idle loop; the bot disconnects and path A/B stop. Works with Vault down.
2. **Host**: `docker compose stop discord`; to stay stopped across deploys, `docker compose --profile discord` is removed from `COMPOSE_PROFILES` in `.env`.
3. **Discord**: Reset Token (kills the bot at once), kick the bot, delete the webhooks. Deleting the heartbeat webhook, or removing `/etc/orion/discord-heartbeat`, stops path C only.

## 7. Bootstrap

### 7.1 From zero: the unavoidable manual steps (once, ~10 min, Discord's UI)

These cannot be scripted: Discord forbids creating applications or bots with a user token or API. The installer prints this list, and the setup page shows it as a checklist. Everything after step 7 is scripted (§7.2).

1. In the Discord app, enable **User Settings → Advanced → Developer Mode** (to copy ids). Create a server for Orion, or choose an existing private one.
2. **Developer Portal** (`https://discord.com/developers/applications`) → New Application → name it. Copy the **Application ID**.
3. **Bot** tab → Reset Token → copy it once (it is not shown again). Turn **Public Bot off**. Leave all three **Privileged Gateway Intents off**.
4. **Installation** tab → install contexts: Guild Install only; default scopes `bot` and `applications.commands`; default permissions as in §6.1 (`19456`).
5. Invite with the URL the installer or setup page prints for the Application ID:
   `https://discord.com/oauth2/authorize?client_id=<APPLICATION_ID>&scope=bot%20applications.commands&permissions=19456`
6. Create a text channel for alerts, and optionally another for the heartbeat (separate so it cannot be confused with the first). Channel settings → Permissions: allow the bot's role View Channel, Send Messages, Embed Links on **these channels only**, then remove those three from the role itself.
7. Per channel: Integrations → Webhooks → New Webhook; copy each URL (it is a secret).

### 7.2 Installer flow

1. `deploy/bootstrap.sh` (no Discord input needed): adds the `discord` profile to `COMPOSE_PROFILES`, brings up the idle container, mints the read-only Vault policy and token of §2.1 (the only secret it creates; no Discord credential exists yet), and prints "Discord: not configured, see docs/design/discord-integration.md §7". Idempotent on re-run. A fresh install therefore always has the service; it does nothing until configured.
2. **Configure**, either of two paths that write the same places:
   - **Setup page** (admin): Settings → Discord. Steps: (a) enter Application ID → shows the invite URL; (b) paste the bot token → written to Vault `secret/orion/discord` `bot_token` server-side and discarded; (c) **Verify**: `GET /users/@me` (token valid), `GET /users/@me/guilds` (bot is in a guild); (d) pick the guild and channels from the lists the bot can see; (e) paste webhook URLs → Vault keys `alerts_webhook`, `heartbeat_webhook`; (f) **Register commands**; (g) **Send test alert** (path A, then B, and C if the host file exists). Non-secret ids go to `SystemSetting discord.config`; booleans `discord.enabled` and `discord.killSwitch` live there too.
   - **Headless**: `deploy/discord-bootstrap.sh`, modelled on `authentik-oidc-bootstrap.sh`: token from `--token-file` (root-owned, 0600), a hidden prompt, or stdin; never argv. It verifies against Discord (`curl -H @file`), writes Vault, prints the invite URL and the guild/channel ids it sees, and with `--heartbeat-webhook-file` installs `/etc/orion/discord-heartbeat` (0600) and a drop-in `NOTIFY_CMD=/opt/orion/deploy/dco/notify-discord.sh` for `orion-heartbeat.service`. Exit 0 = updated, 3 = nothing changed. Ids are passed to the Orion API (admin session or the setup token), not written to the DB by the script.
3. The idle loop sees the new Vault version, connects, registers commands if the manifest hash changed, and sets the `discord` source healthy.
4. Each admin links their own Discord account (§3.1).

The heartbeat host file is copied from Vault while Vault works (the DCO README already does the same for the window token); because it is a file, it keeps working when Vault, Postgres or Orion are down.

### 7.3 Upgrades

- The image is the Orion image, so it upgrades with every `deploy.sh`. `depends_on: orion healthy` means migrations have run first.
- Command changes re-register by manifest hash. New required **permissions or intents** change `REQUIRED_PERMISSIONS`; the setup page compares it with the value recorded at install and shows "re-authorise: use this URL". Changing intents is a developer-portal step; the release note says so. A release never *adds* a privileged intent without a design change.
- Rollback: set the kill switch (instant) or deploy the previous image; the old bot version simply ignores unknown rows.

### 7.4 Token and webhook rotation

- **Bot token**: Developer Portal → Reset Token (old token dies immediately; the bot disconnects, alerts fall to path B), then paste the new one in the setup page (or `discord-bootstrap.sh --rotate`). Vault KV v2 keeps versions; destroy the old version afterwards. The container reconnects on the version change. Interval: Q10.
- **Webhooks**: delete and recreate in Discord (the URL changes), update the setup page, and re-run the host-file step for the heartbeat webhook.
- **Suspected leak**: reset first, rotate second, then read the `AuditLog` for the window.

### 7.5 Testing

| Level | What |
|---|---|
| Unit, in CI | Authorization matrix: every command and button × {unlinked, readonly, user, admin, inactive, locked}; nonce reuse, expiry, wrong-user click; link-code single use and expiry; alert formatter (no mentions, no raw payload, URL only to the Orion origin); chunking; manifest hash; the "no model SDK import" check |
| Integration, in CI | Discord REST stubbed with a local HTTP server and a fake gateway: boot idle → configured → connected; kill switch stops sends; 429 `Retry-After` honoured; duplicate interaction id handled once; outbox replay after reconnect |
| Container smoke (CI) | The `discord` service starts unconfigured and reports healthy |
| Shell | `notify-discord.sh` against a local HTTP listener: URL never in argv (`ps` while sending), non-zero exit when the post fails |
| Manual, once per release that touches it | A throwaway guild and a separate test application: invite, link, `/status`, alert with each button, recovery edit, `/ask` in DM, kill switch, bot-down fallback to path B, heartbeat path with Orion stopped |

## 8. Migration and retirement of the two standalone bots

Nothing is deleted by an agent or by the installer. The owner runs these; every step before "Delete" is reversible.

**Bot 1 (systemd, Python), after the Orion integration has run for the soak period (Q9):**
1. Note what is installed: `systemctl status <bot-unit>`; `systemctl cat <bot-unit>` for the unit file and its secrets file.
2. Stop and disable: `sudo systemctl disable --now <bot-unit>`. The unit file, virtualenv and data stay on disk.
3. In the old application's Developer Portal page: **Reset Token** (the old token is dead even if a copy exists), and remove the bot from the guild if the Orion bot uses a new application (recommended, Q1).
4. Revoke what the bot used on hosts: the SSH key and any sudoers rule it used for Ansible, WoL and shutdown; remove them from `authorized_keys` and `sudoers.d`.
5. Archive, then decide: its audit log and per-user history files hold other people's messages. Move them to cold storage; retention is the owner's call (Q9).
6. **Delete** (owner only, later): the unit file, virtualenv, secrets file and the old application.

**Bot 2 (never deployed):** nothing is running. In the cluster GitOps repo, confirm no manifests, ServiceAccount, ClusterRole (the pod-delete, rollout-restart and node-uncordon permissions are the notable part) or Vault role for it were ever committed; delete any that were, through a normal GitOps PR, never by `kubectl`. Reset the Discord token of its application if one was created.

**Order:** install the Orion integration, link the owner, run the manual test list (§7.5), run both in parallel for the soak period (Bot 1 is idle, so there is no conflict as long as it uses a different application), then retire Bot 1. Rollback at any point before step 6: `systemctl enable --now <bot-unit>` and, if the token was reset, issue a new one.

## 9. Data model and configuration summary

| Item | Where | Notes |
|---|---|---|
| `DiscordIdentity { id, discordUserId @unique, userId @unique → User, linkedAt }` | Prisma, migration | Cascade on user delete |
| `DiscordAlertMessage { id, dedupKey, channelId, messageId, createdAt }`, unique on `(channelId, messageId)`, indexed on `dedupKey` | Prisma, migration | Pruned after 30 d. Button authority comes from this table |
| Delivery outbox | The existing `SecurityEvent` rows: an event at or above the alert severity with no `DiscordAlertMessage` for its `dedupKey` is undelivered. No new queue | One delivery source, not a second queue |
| Secrets | Vault `secret/orion/discord`: `bot_token`, `alerts_webhook`, `heartbeat_webhook` | Versioned KV v2 |
| Non-secret config | `SystemSetting`: `discord.config` (application id, guild id, channel ids, role id, required-permission value), `discord.enabled`, `discord.killSwitch`, `discord.manifestHash` | Admin-only API |
| Transient state | Redis: link codes, confirm nonces, interaction dedupe, gateway lease, connected flag | TTLs as above |
| Source health | `discord` catalog entry | Stale → ntfy |
| Code | `apps/web/src/discord/` (entry, handlers, authz), `lib/discord/` (REST client, formatter, sink), `app/api/discord/*` (setup), compose service, `deploy/discord-bootstrap.sh`, `deploy/dco/notify-discord.sh` | |
| Dependency | `discord.js` (pinned), or a minimal REST + gateway client (Q8) | Dependency changes are an owner-only path |

## 10. Slice plan

Each slice is under about 300 added lines including tests, in dependency order. "Owner" marks paths only the owner merges (migrations, deployment, security and login code, dependencies, installer).

| # | Slice | Delivers | Depends on | Tests | Owner action |
|---|---|---|---|---|---|
| D1 | Discord REST client (429 handling, no secrets in errors) + alert formatter + sink interface; Discord webhook URLs read from Vault; extends `feat/discord-alerts` if it has landed | Path B for SOC/DCO alerts | – | Formatter fixtures (no mentions, redaction, origin-only links); 429; no URL in logs | Merge (security path); enter webhook in Vault |
| D2 | Prisma: `DiscordIdentity`, `DiscordAlertMessage`; `discord` source in the catalog | Foundation | – | `prisma validate`; migration; catalog row | Merge (migration) |
| D3 | `deploy/dco/notify-discord.sh` + README section + shell tests | Path C: heartbeat reaches Discord with Orion down | – | URL not in argv; failure exit; message built from subject and message only | Merge (deployment); create webhook, install host file |
| D4 | Admin API `/api/discord/*`: save token and webhooks to Vault, verify, list guilds/channels, test alert, kill switch, rotate (no secret ever returned) | Setup backend | D1, D2 | Admin-only; GET never returns secrets; token not in logs; kill switch | Merge (security path) |
| D5 | Settings → Discord page: checklist of §7.1, invite URL, steps (a)–(g), link-my-account code | Setup UI | D4 | Component tests for each step state, error banner | – |
| D6 | `discord` compose service + `apps/web/src/discord` entry: idle-until-configured, scoped read-only Vault token and policy from `bootstrap.sh`, Redis lease and dedupe, health file, command registration by hash, kill switch, `discord` source health; `bootstrap.sh` enables the profile; dependency added | Bot runtime that connects and does nothing else | D2, D4 | Idle→connected→killed with fake gateway; lease; container smoke | Merge (deployment, dependency) |
| D7 | Identity: `/link`, `/unlink`, `authorize(user, action)` with the §3.2 table, confirmation nonce engine, per-user rate limits, `AuditLog` entries | Authorization core | D2, D6 | Full matrix; nonce reuse and wrong user; link code single use | Merge (security path) |
| D8 | Bot-delivered alerts: Ack, Mute, Open, recovery edit, outbox replay, webhook fallback switch | Path A with buttons | D1, D6, D7 | Forged message does nothing; mute bound; fallback when disconnected; replay cap | – |
| D9 | `/status`, `/alerts` from DCO tables (read-only) | Replaces Bot 1 status/list | D7 | Per-role output; unknown asset; no host name reaches a shell | – |
| D10 | Chat: per-user private room, DM and ephemeral `/ask`, relay with chunking, budgets, redaction, injection controls, "no model SDK" test | Chat | D7 | Admin cannot read the room; tool set excludes admin and destructive tools; `@everyone` in reply neutralised; budget stops a run | Merge (security path) |
| D11 | Escalate button: read-only agent run in a thread, per-alert limit | Replaces Bot 2 Escalate | D8, D10 | One run per alert per 15 min; ids not raw text passed | – |
| D12 | `deploy/discord-bootstrap.sh` (headless install, rotate) + `docs/DISCORD.md` runbook (§7, §8) | Fully scripted bootstrap and retirement notes | D3, D4 | Script with a stubbed Discord; token only via file or stdin; idempotent exit codes | Merge (installer); run on a fresh host |
| DCO-F | **DCO follow-up, not Discord:** workload, PVC, endpoint, certificate-expiry and Longhorn-volume rules (§1.2 gaps) | Bot 2 parity | DCO 1b, 1d-c | Fixtures per rule | Approve (Q6) |

Slices D1, D2 and D3 are independent and can go first; D6 is the largest and may need splitting if it exceeds the limit.

## 11. Open questions for the owner

1. Create a new Discord application for Orion (recommended: clean token, intents and commands) or reuse Bot 1's application?
2. Alerts: one channel for everything, or split by severity (heartbeat always separate)? Which severity may ping a role, and who is in that role?
3. Is outbound-only gateway the right call? Choosing instead Discord's HTTP interactions endpoint would mean a public HTTPS route to Orion for Discord and no DM chat.
4. Is Discord an acceptable recipient of alert metadata (asset names, event types) and DM chat text, and does anyone besides you sit in the guild?
5. Chat surfaces: DM and ephemeral `/ask` only (recommended), or also a shared ops channel bridged to an Orion room that everyone in the channel can read?
6. Approve the DCO follow-up (DCO-F) for pods, PVCs, endpoints, certificates and Longhorn volumes, and decide whether tiered auto-recovery is dropped for good or later becomes an `ActionPolicy`-gated Orion agent action, never a Discord button.
7. Should `user`-role members be able to Ack and Mute from Discord, or admins only? Maximum mute length (7 d proposed)?
8. Is adding `discord.js` acceptable, or do you prefer a minimal in-repo REST and gateway client to keep the dependency surface small?
9. Soak period before Bot 1 is retired, and retention for its audit log and per-user history files (archive, delete, or keep)?
10. Token rotation interval (annual proposed), and should Orion remind you when it is due?
11. When Orion gains an on-demand backup power window action (DCO Q2), may Discord expose it as an admin-only confirmed button, or must power stay web-only?
