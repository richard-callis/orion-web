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
| `open` | Starts a run; a run still open for the window is closed as `superseded`. Optional `expectedOffAt` (ISO date) |
| `heartbeat` | Refreshes the run; send one every `heartbeatEveryMin` (default 5). Optional new `expectedOffAt`. The run is overdue after `min(expectedOffAt, openedAt + maxDurationMin) + graceMin`: a heartbeat cannot extend a run past `maxDurationMin`, so size `maxDurationMin` for the longest legitimate window (a multi-day backup needs days) |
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
