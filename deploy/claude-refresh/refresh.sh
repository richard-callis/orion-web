#!/bin/sh
set -e

# Every 6h: a real authenticated Claude call (not `claude --version`, which neither refreshes
# nor validates anything). The result is logged and recorded in STATUS_FILE for alerting.
#
# Token: the shared Vault token via Orion (ORION_URL + ORION_MCP_TOKEN), else the legacy
# credentials file. CLAUDE_REFRESH_ONCE=1 runs one check and exits (used by the tests).
STATUS_FILE="${CLAUDE_TOKEN_STATUS_FILE:-/claude-creds/token-status.json}"

# If credentials are pre-seeded via bind mount, symlink them to Claude's expected location
if [ -f /claude-creds/.claude/.credentials.json ]; then
  mkdir -p /root/.claude
  cp /claude-creds/.claude/.credentials.json /root/.claude/.credentials.json
fi

# Prints the Vault token, or nothing (no token, Orion unreachable, Vault unavailable).
fetch_vault_token() {
  [ -n "$ORION_MCP_TOKEN" ] && [ -n "$ORION_URL" ] || return 0
  node -e '
    fetch(process.env.ORION_URL + "/api/internal/claude-token", {
      headers: { authorization: "Bearer " + process.env.ORION_MCP_TOKEN },
      signal: AbortSignal.timeout(10000),
    }).then(async (r) => {
      if (!r.ok) return
      const j = await r.json()
      if (typeof j.token === "string") process.stdout.write(j.token)
    }).catch(() => {})
  ' 2>/dev/null || true
}

# write_status <ok: true|false> <source> <error>
write_status() {
  mkdir -p "$(dirname "$STATUS_FILE")"
  STATUS_OK="$1" STATUS_SOURCE="$2" STATUS_ERROR="$3" node -e '
    const e = process.env
    const rec = { ok: e.STATUS_OK === "true", checkedAt: new Date().toISOString(), source: e.STATUS_SOURCE }
    if (e.STATUS_ERROR) rec.error = e.STATUS_ERROR
    process.stdout.write(JSON.stringify(rec) + "\n")
  ' > "$STATUS_FILE.tmp" && mv "$STATUS_FILE.tmp" "$STATUS_FILE" \
    || echo "[claude-refresh] Warning: could not write $STATUS_FILE"
}

check_auth() {
  TOKEN="$(fetch_vault_token)"
  if [ -n "$TOKEN" ]; then SOURCE=vault; else SOURCE=credentials-file; fi
  OUT_FILE="$(mktemp)"; ERR_FILE="$(mktemp)"
  RC=0
  # Subshell: force OAuth (an API key in the environment would mask a bad token)
  ( unset ANTHROPIC_API_KEY CLAUDE_CODE_OAUTH_TOKEN
    [ -z "$TOKEN" ] || export CLAUDE_CODE_OAUTH_TOKEN="$TOKEN"
    exec timeout 90 claude -p 'Reply with exactly: OK' --max-turns 1 --output-format json ) \
    > "$OUT_FILE" 2> "$ERR_FILE" || RC=$?
  if [ "$RC" -eq 0 ] && ! grep -q '"is_error": *true' "$OUT_FILE"; then
    echo "[claude-refresh] Auth check OK (source=$SOURCE)"
    write_status true "$SOURCE" ""
    # Copy refreshed credentials back to shared volume
    if [ -f /root/.claude/.credentials.json ]; then
      mkdir -p /claude-creds/.claude
      cp /root/.claude/.credentials.json /claude-creds/.claude/.credentials.json
      echo "[claude-refresh] Credentials written to /claude-creds/.claude/.credentials.json"
    fi
  else
    # First stderr line, else the CLI's JSON error result; tokens redacted, length capped
    MSG="$(grep -m1 . "$ERR_FILE" || true)"
    if [ -z "$MSG" ]; then
      MSG="$(node -e 'try { const j = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); process.stdout.write(String(j.result || "")) } catch {}' "$OUT_FILE" | grep -m1 . || true)"
    fi
    [ -n "$MSG" ] || MSG="claude exited with status $RC"
    MSG="$(printf '%s' "$MSG" | sed 's/sk-ant-[A-Za-z0-9_-]*/[redacted]/g' | cut -c1-200)"
    echo "[claude-refresh] ERROR: Claude auth check failed (source=$SOURCE): $MSG"
    write_status false "$SOURCE" "$MSG"
  fi
  rm -f "$OUT_FILE" "$ERR_FILE"
  TOKEN=""
}

echo "[claude-refresh] Starting auth check loop (interval: 6h)"

while true; do
  echo "[claude-refresh] $(date): Checking Claude auth..."
  check_auth

  [ "${CLAUDE_REFRESH_ONCE:-0}" = "1" ] && exit 0
  echo "[claude-refresh] Next check in 6 hours"
  sleep 21600
done
