#!/bin/sh
set -e

# Every 6h: a real authenticated Claude call (not `claude --version`, which neither refreshes
# nor validates anything). The result is logged and recorded in STATUS_FILE for alerting.
#
# Token: the shared Vault token via Orion (ORION_URL + ORION_MCP_TOKEN), else the legacy
# credentials file. CLAUDE_REFRESH_ONCE=1 runs one check and exits (used by the tests).
STATUS_FILE="${CLAUDE_TOKEN_STATUS_FILE:-/claude-creds/token-status.json}"

CREDS_DIR="${CLAUDE_CREDS_DIR:-/claude-creds}"

# Prints the Vault token on stdout. Exit 0: token printed. 3: Vault has no token (404).
# 4: could not tell (Orion unreachable, 401, 5xx...); the reason goes to stderr.
fetch_vault_token() {
  node -e '
    fetch(process.env.ORION_URL + "/api/internal/claude-token", {
      headers: { authorization: "Bearer " + process.env.ORION_MCP_TOKEN },
      signal: AbortSignal.timeout(10000),
    }).then(async (r) => {
      if (r.status === 404) process.exit(3)
      if (!r.ok) { console.error("HTTP " + r.status); process.exit(4) }
      const j = await r.json()
      if (typeof j.token !== "string" || !j.token) { console.error("empty response"); process.exit(4) }
      process.stdout.write(j.token)
    }).catch((e) => { console.error(String((e && e.cause && e.cause.code) || (e && e.message) || e)); process.exit(4) })
  '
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
  TOKEN=""; SOURCE=credentials-file
  rm -f "$HOME/.claude/.credentials.json" "$HOME/.claude/.credentials.json.orig"
  if [ -n "$ORION_MCP_TOKEN" ] && [ -n "$ORION_URL" ]; then
    VT_ERR="$(mktemp)"
    TRIES="${CLAUDE_REFRESH_VAULT_TRIES:-6}"; N=0; VRC=4
    while [ "$N" -lt "$TRIES" ]; do
      N=$((N + 1)); VRC=0
      TOKEN="$(fetch_vault_token 2> "$VT_ERR")" || VRC=$?
      [ "$VRC" -eq 4 ] || break
      [ "$N" -ge "$TRIES" ] || sleep "${CLAUDE_REFRESH_VAULT_DELAY:-20}"
    done
    if [ "$VRC" -eq 4 ]; then
      REASON="$(grep -m1 . "$VT_ERR" | cut -c1-100 || true)"
      rm -f "$VT_ERR"
      echo "[claude-refresh] ERROR: cannot reach Orion for the Vault token ($REASON)"
      write_status false orion-unreachable "cannot reach Orion for the Vault token ($REASON)"
      return 0
    fi
    rm -f "$VT_ERR"
    [ "$VRC" -ne 0 ] || [ -z "$TOKEN" ] || SOURCE=vault
  fi
  if [ "$SOURCE" != vault ] && [ -f "$CREDS_DIR/.credentials.json" ]; then
    # The legacy login lives at the volume root (orion-claude mounts it as /root/.claude)
    mkdir -p "$HOME/.claude"
    cp "$CREDS_DIR/.credentials.json" "$HOME/.claude/.credentials.json"
    cp "$CREDS_DIR/.credentials.json" "$HOME/.claude/.credentials.json.orig"
  fi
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
    # Copy refreshed credentials back to the shared volume, only if the CLI changed the file and
    # the volume copy is still the one we read (orion-claude may have rotated it meanwhile)
    if [ "$SOURCE" = credentials-file ] && [ -f "$HOME/.claude/.credentials.json.orig" ] \
      && ! cmp -s "$HOME/.claude/.credentials.json" "$HOME/.claude/.credentials.json.orig" \
      && cmp -s "$CREDS_DIR/.credentials.json" "$HOME/.claude/.credentials.json.orig"; then
      cp "$HOME/.claude/.credentials.json" "$CREDS_DIR/.credentials.json.tmp" \
        && mv "$CREDS_DIR/.credentials.json.tmp" "$CREDS_DIR/.credentials.json"
      echo "[claude-refresh] Credentials written to $CREDS_DIR/.credentials.json"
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
  rm -f "$OUT_FILE" "$ERR_FILE" "$HOME/.claude/.credentials.json.orig"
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
