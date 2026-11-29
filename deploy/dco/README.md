# DCO power windows: host-side reporter

A *power window* is a planned period when a normally-off host (e.g. a NAS) is on. A timer on another host
(the backup-window systemd unit) reports it to Orion, which alerts when the window is **overdue**, **orphaned**
(heartbeats stopped, e.g. the timer's host rebooted mid-window) or when the host is **on outside any window**.

Define the asset (`probe`, `expectedPower = scheduled`) and a `PowerWindow` row for it first. `bootstrap.sh`
creates the bearer token in Vault at `secret/orion/dco/window` (key `token`); BMC credentials for Redfish go to
`secret/orion/dco/bmc` (`username`, `password`: a read-only account).

## Contract

`POST /api/monitoring/security/webhooks/power-window` with `Authorization: Bearer <token>` and a JSON body:

| `event` | Effect |
|---|---|
| `open` | Starts a run; a run still open for the window is closed as `superseded`. Optional `expectedOffAt` (ISO date) |
| `heartbeat` | Refreshes the run; send one every `heartbeatEveryMin` (default 5). Optional new `expectedOffAt` |
| `close` | Ends the run. Optional `reason` (≤ 200 chars) |

`window` is the window's id or name. Answers: `200 {ok, runId}`, `400` bad body, `401` no or wrong token, `404` unknown
window or nothing open to heartbeat/close, `503` Vault unavailable.

## systemd sketch

Keep the token out of argv: put the header line `Authorization: Bearer <token>` in a root-only file and let systemd
pass it as a credential.

```ini
[Service]
LoadCredential=orion-window:/etc/orion/window-header
Environment=URL=https://orion.example.com/api/monitoring/security/webhooks/power-window
ExecStartPre=/usr/bin/curl -fsS -H @${CREDENTIALS_DIRECTORY}/orion-window -d '{"event":"open","window":"nas-backup"}' $URL
ExecStart=/usr/local/bin/backup-window-run   # sends the heartbeat every 5 min while it waits
ExecStopPost=/usr/bin/curl -fsS -H @${CREDENTIALS_DIRECTORY}/orion-window -d '{"event":"close","window":"nas-backup"}' $URL
```

Do not close the window if the host was not shut down: leave it open and Orion alerts when it runs over.
