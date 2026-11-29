#!/usr/bin/env bash
# Heartbeat notifier for Discord (docs/design/discord-integration.md §2.3 path C), used as NOTIFY_CMD of
# orion-heartbeat.sh: notify-discord.sh "<subject>" "<message>". It needs only this host: no Orion, Vault or database.
# The webhook URL is a secret. It is read from a root-only file (DISCORD_WEBHOOK_FILE in heartbeat.env, default
# /etc/orion/discord-heartbeat, first line) on every call, so replacing the file changes the target with no restart.
# The URL never reaches argv, the environment, the journal or stdout: curl takes it from a config on stdin.
# The message never pings: allowed_mentions parse [] (the heartbeat has no role id; pings are Orion's, design §4.6).
# Exit: 0 posted; 1 Discord or the network failed (after one retry on 429); 2 the file or URL is unusable.
set -u
umask 077
FILE="${DISCORD_WEBHOOK_FILE:-/etc/orion/discord-heartbeat}"
dir="" # temp dir for the request body and response, removed on exit
MAX_WAIT=10 # seconds; a 429 asking for more than this is not retried

die() { echo "notify-discord: $2" >&2; exit "$1"; }

# JSON string body of $1, cut to $2 characters: escape \ and ", newlines and tabs become \n and \t, other control characters go
esc() {
  local LC_ALL=C.UTF-8 # count characters, not bytes, so the cut never splits a UTF-8 sequence
  local s="${1:0:$2}"
  s="${s//\\/\\\\}"; s="${s//\"/\\\"}"; s="${s//$'\n'/\\n}"; s="${s//$'\t'/\\t}"
  printf '%s' "$s" | tr -d '\000-\037'
}

main() {
  [ "$#" -ge 2 ] || die 2 "usage: notify-discord.sh <subject> <message>"
  [ -f "$FILE" ] && [ -r "$FILE" ] || die 2 "webhook file $FILE is missing or unreadable"
  # stat -L: a symlink is judged by its target. The owner must be root (DISCORD_WEBHOOK_OWNER_UID is for the tests).
  local mode uid; read -r mode uid < <(stat -L -c '%a %u' "$FILE" 2>/dev/null) && [ -n "$uid" ] || die 2 "cannot stat the webhook file"
  [ $((8#$mode & 8#077)) -eq 0 ] || die 2 "webhook file must be accessible by its owner only (chmod 600)"
  [ "$uid" = "${DISCORD_WEBHOOK_OWNER_UID:-0}" ] || die 2 "webhook file must be owned by root (chown root:root)"
  local url=""; IFS= read -r url < "$FILE" || [ -n "$url" ] || die 2 "webhook file is empty"
  url="${url//[[:space:]]/}"
  [[ "$url" =~ ^https://(discord|discordapp)\.com/api/webhooks/[0-9]+/[A-Za-z0-9_-]+$ ]] || die 2 "webhook file does not hold a Discord webhook URL"

  dir="$(mktemp -d)" || die 1 "cannot create a temp dir"
  trap 'rm -rf "$dir"' EXIT
  printf '{"content":"**%s**\\n%s","allowed_mentions":{"parse":[]}}' "$(esc "$1" 200)" "$(esc "$2" 1700)" > "$dir/body"

  local try code
  for try in 1 2; do
    # config on stdin (printf is a builtin): the URL is in no argv; curl's own stderr is dropped
    code="$(printf 'url = "%s"\n' "$url" | curl -q -K - -sS --max-time 10 --connect-timeout 5 -o "$dir/resp" -w '%{http_code}' \
      -H 'Content-Type: application/json' --data-binary "@$dir/body" 2>/dev/null)" || { rc=$?; die 1 "request to Discord failed (curl exit $rc)"; }
    case "$code" in
      2??) return 0 ;;
      429) [ "$try" = 1 ] || die 1 "rate limited twice"
        local wait; wait="$(sed -n 's/.*"retry_after"[^0-9]*\([0-9][0-9]*\(\.[0-9]*\)\?\).*/\1/p' "$dir/resp" 2>/dev/null | head -n1)"
        wait="${wait:-1}"
        awk -v w="$wait" -v m="$MAX_WAIT" 'BEGIN{exit !(w<=m)}' || die 1 "rate limited for longer than ${MAX_WAIT}s"
        sleep "$wait" ;;
      *) die 1 "Discord answered HTTP $code" ;;
    esac
  done
}

[ "${BASH_SOURCE[0]}" = "$0" ] && main "$@"
