# DCO power windows: host-side reporter

A *power window* is a planned period when a normally-off host (e.g. a NAS) is on. A timer on another host
(the backup-window systemd unit) reports it to Orion, which alerts when the window is **overdue**, **orphaned**
(heartbeats stopped, e.g. the timer's host rebooted mid-window) or when the host is **on outside any window**.
`bootstrap.sh` creates the bearer token in Vault at `secret/orion/dco/window` (key `token`).

## Configure

There is no form for the asset's probe, expected power, mute, power windows or the BMC settings yet: the Sources
form for BMC, windows and mute comes in a follow-up. Until then, set them in the database (`psql` in the Orion
database; the names below are examples).

```sql
-- Probe the asset and expect it to be on only inside windows. tcpPort needs the asset's primaryIp; bmcRef is the
-- BMC's host[:port], reached over HTTPS (Redfish, GET only).
UPDATE "Asset" SET probe = '{"tcpPort":443,"bmcRef":"10.0.0.5"}', "expectedPower" = 'scheduled' WHERE name = 'nas';

-- One window per planned recurring period. maxDurationMin and ownerRef are required.
INSERT INTO "PowerWindow" (id, name, "assetId", "ownerRef", "maxDurationMin", "graceMin", "heartbeatEveryMin")
SELECT gen_random_uuid()::text, 'nas-backup', id, 'systemd:backup-window@mgmt', 480, 30, 5 FROM "Asset" WHERE name = 'nas';

-- Mute host and power alerts for the asset (maintenance): until a time.
UPDATE "Asset" SET "muteUntil" = now() + interval '4 hours' WHERE name = 'nas';
```

BMC credentials (one read-only Redfish account serves every BMC) go to Vault, read from stdin so they stay out of
argv (`printf` is a shell builtin; a `"` or `\` in a value needs escaping):

```sh
read -r -p 'BMC user: ' u; read -r -s -p 'BMC password: ' p; echo
printf '{"username":"%s","password":"%s"}' "$u" "$p" | docker compose exec -T vault vault kv put secret/orion/dco/bmc -
```

BMC certificates are usually self-signed: with the default `verifyTls: true` and no pinned certificate every Redfish
call fails, and the only sign is a stale `bmc` source-health row. Pin the certificate in the `SecurityConfig` key
`dco.bmc`:

```sql
INSERT INTO "SecurityConfig" (id, key, value, "updatedAt")
VALUES (gen_random_uuid()::text, 'dco.bmc', '{"verifyTls":true,"caPem":"-----BEGIN CERTIFICATE-----..."}', now());
```

On the Orion host, copy the token into a root-only header file on the timer's host:

```sh
docker compose exec -T vault vault kv get -field=token secret/orion/dco/window | sed 's/^/Authorization: Bearer /' | ssh root@timer.example.com 'install -D -m 600 /dev/stdin /etc/orion/window-header'
```

If the timer runs on the Orion host, drop the `ssh` and keep `install -D -m 600 /dev/stdin /etc/orion/window-header`.

## Contract

`POST /api/monitoring/security/webhooks/power-window` with `Authorization: Bearer <token>` and a JSON body:

| `event` | Effect |
|---|---|
| `open` | Starts a run; a run still open for the window is closed as `superseded`. Optional `expectedOffAt` (ISO-8601 timestamp with a time zone, e.g. `2026-11-28T06:00:00Z`; `date -u +%FT%TZ`) |
| `heartbeat` | Refreshes the run; send one every `heartbeatEveryMin` (default 5). Optional new `expectedOffAt` (same format). The run is overdue after `min(expectedOffAt, openedAt + maxDurationMin) + graceMin`: a heartbeat cannot extend a run past `maxDurationMin`, so size `maxDurationMin` for the longest legitimate window (a multi-day backup needs days) |
| `close` | Ends the run. Optional `reason` (≤ 200 chars) |

`window` is the window's id or name (a name shared by two windows is refused). Answers: `200 {ok, runId}`, `400`
bad body (including malformed JSON: `event must be open, heartbeat or close`), `401` no or wrong token, `404`
unknown window or nothing open to heartbeat/close, `409` ambiguous window name, `411` no Content-Length, `413` body
over the limit, `503` Vault unavailable.

Orion also closes a run that is orphaned or overdue once its scheduled asset is seen down; a run whose owner still sends heartbeats stays open until its close. To clear a stuck run by hand, send
`{"event":"close","window":"nas-backup"}`.

## systemd sketch

Keep the token out of argv: put the header line `Authorization: Bearer <token>` in a root-only file and let systemd
pass it as a credential. The reporter calls are best effort (`-` prefix, `--max-time`): Orion being down or slow
must never stop the backup.

```ini
[Service]
LoadCredential=orion-window:/etc/orion/window-header
Environment=URL=https://orion.example.com/api/monitoring/security/webhooks/power-window
ExecStartPre=-/usr/bin/curl -fsS --max-time 10 -H @%d/orion-window -H 'Content-Type: application/json' -d '{"event":"open","window":"nas-backup"}' ${URL}
ExecStart=/usr/local/bin/backup-window-run
```

Inside `backup-window-run`, send the heartbeat while it waits (without it the run is reported orphaned after 15 min),
and `close` only once the NAS is confirmed off (e.g. its API shutdown succeeded and the host stops answering):

```sh
while sleep 300; do curl -fsS --max-time 10 -H @"$CREDENTIALS_DIRECTORY/orion-window" -H 'Content-Type: application/json' -d '{"event":"heartbeat","window":"nas-backup"}' "$URL"; done &
# ... run the backup, shut the NAS down, confirm it is off, then:
curl -fsS --max-time 10 -H @"$CREDENTIALS_DIRECTORY/orion-window" -H 'Content-Type: application/json' -d '{"event":"close","window":"nas-backup"}' "$URL"
```

Do not send `close` from `ExecStopPost`: it runs on every stop, including a reboot of the timer host or a failed
run. Do not close the window if the host was not shut down: an interrupted run stays open and Orion reports it as
orphaned (and overdue when it runs over).

## Longhorn backup jobs (slice 2a)

No new job or installer step: the existing "DCO k8s inventory sync" (every minute, per environment enabled under Sources → Kubernetes) mirrors the `longhorn` part of
`dco_k8s_snapshot` into `BackupJob` (progress, rolling rate, ETA, state) and creates the `longhorn_backups` health row on the first successful read (until then it shows
as not configured). Events: `dco.backup.stalled` (50: no progress for more than max(30 min, 3 × the observed time per 1 %), or 2 h before a pace is known (until progress has moved twice since Orion first saw the backup)),
`dco.backup.failed` (60), `dco.backup.window_overrun` (50). Rule: `dco_backup`.

To link running backups to the NAS's window, flag that window (there is no form for it yet):

```sql
UPDATE "PowerWindow" SET "linkBackups" = true WHERE name = 'nas-backup';
```

The open run's `detail` then records, per environment, the running backups (`backups`), their latest ETA (`etas`, and `backupsEtaAt` across environments) and the
done/remaining volumes of each recurring-job run (`runs`); all of it is cleared once no backup is running. The ETA is the latest known one plus, for a sequential
run, the size of the volumes still to start at the current rate. An ETA past the run's expected-off (or `maxDurationMin`) raises `dco.backup.window_overrun`
(retitled "back on schedule" if it recovers). The `dco.power.window` event carries the same fields (`backups`, `backupsEtaAt`, `backupRuns`) in its raw event.
Every backup Orion sees (all k8s-enabled environments) is assumed to target that NAS. The same per-job done/remaining summary is stored in the config key
`dco.backup.runs.<environmentId>`, and a failed Longhorn listing is recorded in `dco.backup.status.<environmentId>`.

`rateBps` is meaningful for a full backup only: for an incremental one the progress counts changed blocks while the size comes from the volume, so the rate is overstated
(the ETA, which comes from the pace of the percentage, is not).

Follow-up: the "kept on by backup X, ETA Y" line on the host page needs the host page itself (not built yet); until then the data is in the run's `detail` and the alerts above.

# Container, Vault and host-heartbeat health (slice 1d-b)

Three checks that cover the failures of 2026-11-27/28 (Orion's Postgres container removed with no alert for 3.5 days; a sealed
Vault). Everything is read-only; no new credentials.

## Expected containers

The worker reads the Orion host's containers through **docker-read-proxy** (`DOCKER_READ_URL`, set in `docker-compose.yml`; the
worker is in the proxy's `ALLOWED_CLIENTS`). Nothing is checked until you tag the host asset `docker_read` and list what must run
(a source with no host or no rows writes no health row). `project` is the compose project (`docker compose ls`), `service` the
compose service name, which survives a recreate:

Tag the host asset first. If inventory already has the Orion host (UniFi creates it as `mac:<mac>`), tag that one, so the expectations and `Asset.muteUntil` live on the same entry:

```sql
UPDATE "Asset" SET tags = array_append(tags, 'docker_read') WHERE "primaryIp" = '10.0.0.x' AND "mergedIntoId" IS NULL AND NOT 'docker_read' = ANY(tags);
```

Only when no such asset exists, create one (a second entry for a host UniFi also lists would be a duplicate):

```sql
INSERT INTO "Asset" (id, key, kind, name, tags, "expectedPower") VALUES (gen_random_uuid()::text, 'host:orion', 'host', 'orion-host', ARRAY['docker_read'], 'always_on');
```

Then list the services (adjust the `WHERE` to the asset you tagged):

```sql
INSERT INTO "ExpectedContainer" (id, "assetId", project, service)
SELECT gen_random_uuid()::text, a.id, 'deploy', s FROM "Asset" a, unnest(ARRAY['postgres', 'orion', 'orion-worker', 'vault']) AS s WHERE 'docker_read' = ANY(a.tags) AND a."mergedIntoId" IS NULL;
-- A service that is meant to be off: expectedState 'stopped' never alerts. Mute one row: enabled = false. Mute the host: Asset.muteUntil.
```

`orion-worker` runs this check, so its own loss or crash loop cannot be caught by its own row (its loop counter is also in memory): it shows only as the `containers` source going stale. The heartbeat below does not check the worker either.

| Event (source `containers`) | Raised when | Severity |
|---|---|---|
| `dco.container.missing` | no container of the service exists, for 2 min | 70 |
| `dco.container.exited` | exited, dead, created or paused, for 2 min | 70 |
| `dco.container.restarting` | restarting, or `restartCount` rising, on 3 one-minute polls in a row (one quiet poll in between is tolerated) | 70 |
| `dco.container.unhealthy` | the Docker health check reports `unhealthy`, for 2 min | 50 |

Sev 70: a service that must run and does not is the Postgres incident. Sev 50: still answering but failing its own check. One event per
container and outage (the key holds the start of the state); when the container is healthy again the same event is retitled
"(recovered)". Titles are static; only a service name that is a short slug without "scan" joins one. The `containers` source health row goes stale when the
proxy cannot be read, which is the "watcher is blind" signal, not "missing".

## Vault seal state

`dco.vault.sealed` (source `vault_seal`, **sev 90**) while `sys/seal-status` reports `sealed: true`: a sealed Vault stops every secret read and
every ExternalSecret sync, as on 2026-11-27. One event per seal, retitled "(unsealed after N min)". The event is raised only once the seal has lasted 2 min (a Vault restart is sealed until the unsealer's next poll), and not for a Vault that is not initialized yet (a fresh install). When Vault cannot be reached nothing is raised; the `vault_seal` source health row goes stale instead. Needs no configuration. The unsealer also depends on Orion, hence the heartbeat below.

## Host heartbeat (outside Orion)

`orion-heartbeat.sh` runs from a systemd timer every minute, on the host, outside every container. It checks `GET /api/health` and
`pg_isready` in the Postgres container, and after **3 failed runs in a row** (about 3 min) it notifies: once (retried on each later failed run until a configured ntfy/NOTIFY_CMD channel accepts it), then a reminder every
360 failed runs (6 h), and one "recovered" message. The installer (`bootstrap.sh`, as root, with systemd) installs the script, the unit and the timer
and enables the timer; otherwise it prints a NOTE (see "Manual install" below).

**Channel.** Always the journal (`journalctl -u orion-heartbeat`, priority `err`). Out of the box nothing else exists in the installer, so
set one in `/etc/orion/heartbeat.env` (created once, root-only; edit it, then no restart is needed):

```sh
# Same names as Orion's notification service; bootstrap copies them from deploy/.env when set.
NTFY_URL=https://ntfy.example.com
NTFY_TOPIC=orion-soc
# Optional executable, called as: page-me "<subject>" "<message>" (mail, SMS gateway, ...)
NOTIFY_CMD=/usr/local/bin/page-me
# Failed runs before the first alert.
FAIL_AFTER=3
```

systemd's `EnvironmentFile=` ignores only whole-line comments: put no `# comment` after a value, it becomes part of the value. The script exits with a journal error when `FAIL_AFTER` or `REPEAT_EVERY` is not an integer of at least 1.

Messages hold the host name and a fixed reason ("Orion /api/health is failing", "Orion's Postgres is not ready"): no URL or credential.
A failing channel is logged and does not stop the others or the count. An unconfigured ntfy/`NOTIFY_CMD` means the journal only: someone has to read it,
which is why the channel is an open question for the owner. The check cannot tell "Orion is down" from "the host is down"; a host that is off needs an
external prober (design §7 option 3), which this does not replace.

## Discord channel

`notify-discord.sh` (installed as `/usr/local/bin/orion-notify-discord`) posts the same subject and message to a Discord webhook (design `docs/design/discord-integration.md` §2.3, path C). It needs only this host, so it works with Orion, Vault and the database down. Use a webhook of its own in a private `heartbeat` channel, not the alerts webhook.

Setup, as root, after creating the webhook (Discord: channel → Integrations → Webhooks → New Webhook → Copy URL):

```sh
install -m 755 /opt/orion/deploy/dco/notify-discord.sh /usr/local/bin/orion-notify-discord   # unless bootstrap.sh ran as root (see Manual install)
read -r -s -p 'Webhook URL: ' u; echo
( umask 077; printf '%s\n' "$u" > /etc/orion/discord-heartbeat ); unset u
grep -q '^NOTIFY_CMD=' /etc/orion/heartbeat.env || printf '\nNOTIFY_CMD=/usr/local/bin/orion-notify-discord\n' >> /etc/orion/heartbeat.env   # NOTIFY_CMD takes one command: if another is set, Discord is not wired
```

A later `bootstrap.sh` run as root adds the `NOTIFY_CMD` line itself once the file exists (never over a `NOTIFY_CMD` you set; `NOTIFY_CMD` takes a single command, so another one there means Discord is not wired, and bootstrap prints a NOTE). Test it: `( set -a; . /etc/orion/heartbeat.env; /usr/local/bin/orion-notify-discord Test 'Heartbeat test' ); echo $?` and watch the channel; the exit status is 0 on success.

- **Change the target at runtime** (new channel, rotated or deleted webhook): write the new URL to the same file (`install -m 600` or the `umask 077` line above). The script reads the file on every call, so the next message goes to the new target with no restart and no redeploy. To use another path, set `DISCORD_WEBHOOK_FILE=/path` in `heartbeat.env`. Removing the file stops this channel only (ntfy and the journal go on).
- **The URL is a secret.** First line of a root-only file; the script refuses a file with any group or other permission, or not owned by root (exit 2), and follows a symlink to its target for both checks, and takes the URL from a curl config on stdin, so it is in no argv, environment, journal or output. Only `https://discord.com/api/webhooks/<id>/<token>` and `discordapp.com` URLs are accepted.
- **Behaviour.** Plain text, `**subject**` then the message, the subject cut at 200 and the message at 1700 characters (Discord's limit is 2000), with `allowed_mentions: {parse: []}`: it never pings anyone (not `@everyone`, `@here` or a role). 10 s timeout; one retry after HTTP 429, waiting the `retry_after` Discord names (a wait over 10 s is not retried). Exit 0 posted, 1 Discord or the network failed, 2 the file or URL is unusable. The heartbeat discards NOTIFY_CMD's output and only logs "NOTIFY_CMD failed" to the journal; run the script by hand to see the reason.
- If the webhook file does not exist yet, `NOTIFY_CMD` fails on each alert attempt; the heartbeat retries the alert on later failed runs only while no channel has accepted it (with ntfy working, Discord misses that alert and gets the next reminder): so create the file first (the installer wires `NOTIFY_CMD` only when it exists).

## Manual install (as root)

`bootstrap.sh` installs the heartbeat only when run as root with systemd. A non-root deploy (for example the CI runner) neither installs nor updates it, and later non-root deploys do not update `/usr/local/bin/orion-heartbeat`. As root, from the repository's `deploy/` directory:

```sh
install -m 755 dco/orion-heartbeat.sh /usr/local/bin/orion-heartbeat
install -m 755 dco/notify-discord.sh /usr/local/bin/orion-notify-discord
install -m 644 dco/orion-heartbeat.service dco/orion-heartbeat.timer /etc/systemd/system/
install -d /etc/orion
install -m 600 /dev/null /etc/orion/heartbeat.env   # then fill in DEPLOY_DIR and HEALTH_URL (and the channel)
systemctl daemon-reload && systemctl enable --now orion-heartbeat.timer
```

Re-run the first three `install` lines after a deploy that changes the script or units.
