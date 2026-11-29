#!/usr/bin/env bash
# Host-level dead-man check for the Orion host (docs/design/dco-visibility.md §7, deploy/dco/README.md).
# Orion cannot report its own outage, so this runs from a systemd timer outside every container: it checks
# Orion's /api/health and Postgres readiness, and after FAIL_AFTER failed runs in a row it notifies the owner
# through the journal and, when configured, ntfy or NOTIFY_CMD. Reads only: curl to /api/health and `docker compose exec -T postgres pg_isready` (as root, through the Docker CLI).
# State: two small files in STATE_DIR. A failing run is counted; one OK run resets and, if an alert went out, says so.
set -u
STATE_DIR="${STATE_DIR:-/var/lib/orion-heartbeat}"
DEPLOY_DIR="${DEPLOY_DIR:-/opt/orion/deploy}"
HEALTH_URL="${HEALTH_URL:-http://127.0.0.1:3000/api/health}"
FAIL_AFTER="${FAIL_AFTER:-3}"       # consecutive failed runs (one per minute) before the first alert
REPEAT_EVERY="${REPEAT_EVERY:-360}" # then one reminder per this many failed runs (6 h)
NTFY_URL="${NTFY_URL:-}"            # same names as Orion's own notification service
NTFY_TOPIC="${NTFY_TOPIC:-orion-soc}"
NOTIFY_CMD="${NOTIFY_CMD:-}"        # optional executable, called as: NOTIFY_CMD "<subject>" "<message>"

# prints ok or the short failing reasons, joined by "; "; never a URL or a credential
check() {
  local why=""
  curl -fsS --max-time 10 -o /dev/null "$HEALTH_URL" 2>/dev/null || why="Orion /api/health is failing"
  timeout 20 docker compose -f "$DEPLOY_DIR/docker-compose.yml" --env-file "$DEPLOY_DIR/.env" exec -T postgres pg_isready -U orion -q >/dev/null 2>&1 || why="${why:+$why; }Orion's Postgres is not ready"
  echo "${why:-ok}"
}

# decide <failed runs so far> <alerted: 0|1> <result: ok|fail>  →  alert | remind | recovered | none
decide() {
  local fails="$1" alerted="$2" result="$3"
  if [ "$result" = ok ]; then [ "$alerted" = 1 ] && echo recovered || echo none; return; fi
  fails=$((fails + 1))
  if [ "$fails" -eq "$FAIL_AFTER" ] || { [ "$fails" -gt "$FAIL_AFTER" ] && [ "$alerted" != 1 ]; }; then echo alert # not yet delivered: retry
  elif [ "$fails" -gt "$FAIL_AFTER" ] && [ $(((fails - FAIL_AFTER) % REPEAT_EVERY)) -eq 0 ]; then echo remind
  else echo none; fi
}

# <priority 1-5> <subject> <message>; the journal always, other channels best effort.
# Returns non-zero when an external channel is configured and none of them got the message.
notify() {
  local configured=0 delivered=0
  echo "<$([ "$1" -ge 4 ] && echo 3 || echo 5)>orion-heartbeat: $2: $3" >&2
  if [ -n "$NTFY_URL" ]; then configured=1
    if curl -fsS --max-time 10 -H "Title: $2" -H "Priority: $1" -d "$3" "${NTFY_URL%/}/$NTFY_TOPIC" >/dev/null 2>&1; then delivered=1; else echo "<4>orion-heartbeat: ntfy notification failed" >&2; fi
  fi
  if [ -n "$NOTIFY_CMD" ]; then configured=1
    if "$NOTIFY_CMD" "$2" "$3" >/dev/null 2>&1; then delivered=1; else echo "<4>orion-heartbeat: NOTIFY_CMD failed" >&2; fi
  fi
  [ "$configured" = 0 ] || [ "$delivered" = 1 ]
}

main() {
  local v
  for v in FAIL_AFTER REPEAT_EVERY; do
    case "${!v}" in ''|*[!0-9]*) echo "<3>orion-heartbeat: $v must be a positive integer" >&2; exit 1 ;; esac
    [ "${!v}" -ge 1 ] || { echo "<3>orion-heartbeat: FAIL_AFTER and REPEAT_EVERY must be >= 1" >&2; exit 1; }
  done
  mkdir -p "$STATE_DIR" || { echo "<3>orion-heartbeat: cannot create $STATE_DIR" >&2; exit 1; }
  local fails=0 alerted=0 out host; host="$(hostname 2>/dev/null || echo orion-host)"
  [ -f "$STATE_DIR/fails" ] && fails="$(cat "$STATE_DIR/fails")"; [ -f "$STATE_DIR/alerted" ] && alerted=1
  case "$fails" in ''|*[!0-9]*) fails=0 ;; esac
  out="$(check)"
  if [ "$out" = ok ]; then
    case "$(decide "$fails" "$alerted" ok)" in recovered) notify 3 "Orion recovered on $host" "Orion's health endpoint and Postgres answer again." ;; esac
    rm -f "$STATE_DIR/fails" "$STATE_DIR/alerted"; return 0
  fi
  case "$(decide "$fails" "$alerted" fail)" in
    alert) notify 5 "Orion is down on $host" "$out; $((fails + 1)) checks in a row failed. Orion cannot alert about this itself." && : > "$STATE_DIR/alerted" ;;
    remind) notify 4 "Orion is still down on $host" "$out; $((fails + 1)) checks in a row have failed." ;;
  esac
  echo $((fails + 1)) > "$STATE_DIR/fails"
}

[ "${BASH_SOURCE[0]}" = "$0" ] && main "$@"
