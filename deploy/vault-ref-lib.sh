#!/usr/bin/env bash
# Vault "reference copy" helpers, sourced by bootstrap.sh (and its test).
#
# A reference copy mirrors a secret that .env owns (.env stays the source of truth; this never
# writes .env) into Vault KV so other consumers (e.g. managed environments) can fetch it.
#
# The vault CLI runs inside the vault container, whose process has neither VAULT_TOKEN nor a
# usable VAULT_ADDR (the listener is plain http, the CLI defaults to https). So every call goes
# through vault_cli, which passes both with `exec -e`. The token comes from this shell's
# environment and secret values go over stdin (`field=-`): nothing secret is ever an argument,
# because the host's Falco records process argv into Orion's security events.
#
# Needs: COMPOSE (the docker compose command line), VAULT_TOKEN (from .env).

VAULT_CONTAINER_ADDR="${VAULT_CONTAINER_ADDR:-http://127.0.0.1:8200}"
VAULT_REF_READY=0

# vault_cli <vault args...>   stdin is passed through.
vault_cli() {
  # shellcheck disable=SC2086  # $COMPOSE is a command line, split on purpose
  VAULT_TOKEN="${VAULT_TOKEN:-}" $COMPOSE exec -T -e VAULT_TOKEN -e "VAULT_ADDR=$VAULT_CONTAINER_ADDR" vault vault "$@"
}

vault_is_unsealed() {
  local out
  out=$(vault_cli status -format=json 2>/dev/null || true) # exit 2 = sealed
  grep -q '"sealed": false' <<<"$out"
}

# Sets VAULT_REF_READY=1 when reference copies can be written; otherwise says why, once.
vault_ref_prepare() {
  VAULT_REF_READY=0
  if [[ -z "${VAULT_TOKEN:-}" ]]; then
    echo "NOTE: VAULT_TOKEN not set — Vault reference copies not written. Set it in .env and re-run bootstrap.sh."
  elif ! vault_is_unsealed; then
    echo "WARNING: Vault is sealed or unreachable — Vault reference copies not written. Re-run bootstrap.sh once it is unsealed."
  elif ! vault_cli token lookup >/dev/null 2>&1; then
    echo "WARNING: Vault rejected VAULT_TOKEN (expired, revoked or wrong) — Vault reference copies not written. Update VAULT_TOKEN in .env and re-run bootstrap.sh."
  else
    VAULT_REF_READY=1
  fi
}

# vault_put_ref <kv path> <field> <env var name>
# Writes the env var's value to <path> field <field> when Vault lacks it or holds a different
# value. Skips an unset/empty variable. Never aborts the caller; reports failures by path only.
vault_put_ref() {
  local path=$1 field=$2 var=$3 want have
  want="${!var:-}"
  [[ -n "$want" && "$VAULT_REF_READY" == 1 ]] || return 0
  have=$(vault_cli kv get -field="$field" "$path" 2>/dev/null) || have=""
  if [[ "$have" == "$want" ]]; then
    echo "Vault reference copy $path is up to date."
  elif printf '%s' "$want" | vault_cli kv put "$path" "$field=-" >/dev/null 2>&1; then
    echo "Wrote Vault reference copy $path."
  else
    echo "WARNING: could not write Vault reference copy $path (field $field) — check that VAULT_TOKEN's policy allows writes to secret/data/orion/*; re-run bootstrap.sh to retry."
  fi
  return 0
}
