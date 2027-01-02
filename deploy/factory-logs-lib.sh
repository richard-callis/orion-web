# shellcheck shell=bash
# Factory log bucket in backups (docs/design/factory-logging.md §3). Sourced by
# backup.sh and restore.sh after BACKUP_DIR is set.
#
# The bucket is synced into one directory that only grows, except for the keys
# named in the deletion list: the object deletions.jsonl in the bucket, one JSON
# object per line:
#   {"key": "<object key>", "reason": "purge|retention|re-scrub|unreferenced"}
# "key" is left out when there was never an object. Other fields are ignored here.

FACTORY_LOGS_BUCKET="${FACTORY_LOGS_S3_BUCKET:-orion-factory-logs}"
FACTORY_LOGS_DIR="$BACKUP_DIR/factory-logs"
FACTORY_LOGS_LIST="deletions.jsonl"
FACTORY_LOGS_KEPT="$FACTORY_LOGS_DIR/$FACTORY_LOGS_LIST"

# Only the local MinIO is backed up. The URL is not printed: it can hold credentials.
FACTORY_LOGS_ENDPOINT="${FACTORY_LOGS_S3_ENDPOINT:-http://minio:9000}"
[[ "${FACTORY_LOGS_ENDPOINT%/}" == http://minio:9000 ]] ||
  echo "  WARNING: FACTORY_LOGS_S3_ENDPOINT is another store: objects there are not backed up or restored; only the local bucket $FACTORY_LOGS_BUCKET is"

# Removes the directory's copies of the keys named in the given lists. Every line
# of every list is checked first: on any bad one it exits 2 and removes nothing.
# Exits 3 if a listed copy could not be removed.
factory_logs_prune() {  # <list>...
  python3 -I - "$FACTORY_LOGS_DIR" "$FACTORY_LOGS_LIST" "$@" <<'PY'
import json, os, sys
root, list_name, *lists = sys.argv[1:]
keys = []
name, n = "", 0
try:
    for name in lists:
        n = 0
        with open(name, encoding="utf-8") as f:
            for n, line in enumerate(f, 1):
                if not line.strip():
                    continue
                entry = json.loads(line)
                if entry["reason"] not in ("purge", "retention", "re-scrub", "unreferenced"):
                    raise ValueError("unknown reason")
                key = entry.get("key")
                if key is None:
                    continue
                if key == list_name or any(p in ("", ".", "..") for p in key.split("/")):
                    raise ValueError("unsafe key")
                keys.append(os.path.join(root, key).encode())
except Exception as e:
    print(f"{name}:{n}: {type(e).__name__}", file=sys.stderr)  # never the line itself
    sys.exit(2)
failed = False
for path in keys:
    try:
        if os.path.isfile(path):
            os.remove(path)
    except OSError as e:
        print(f"{os.fsdecode(path)}: {type(e).__name__}", file=sys.stderr)
        failed = True
sys.exit(3 if failed else 0)
PY
}

# Adds the lines of a checked list to the copy kept in the directory, which so
# never loses an entry, even if the bucket's list is replaced.
factory_logs_keep() {  # <list>
  touch "$FACTORY_LOGS_KEPT" &&
  awk '!seen[$0]++' "$FACTORY_LOGS_KEPT" "$1" > "$FACTORY_LOGS_KEPT.tmp" &&
  mv "$FACTORY_LOGS_KEPT.tmp" "$FACTORY_LOGS_KEPT"
}

# 0: the bucket has a deletion list, 1: it has none, 2: that cannot be told.
factory_logs_has_list() {  # <remote bucket>
  local out
  if out=$(mc stat --json "$1/$FACTORY_LOGS_LIST" 2>&1); then
    # stat also matches longer names that start the same.
    [[ "$out" == *"\"name\":\"$FACTORY_LOGS_LIST\""* ]] && return 0
    return 1
  fi
  # When the listing fails, mc reports that and then "Object does not exist" too.
  [[ "$out" != *'"Unable to list folder."'* && "$out" == *'"Object does not exist"'* ]] && return 1
  return 2
}

# mc mirror can exit 0 with files left out. Succeeds if all that is in <source>,
# the deletion list aside, is in <target> too. mc diff can exit 0 after an error.
factory_logs_complete() {  # <source> <target>
  local out
  out=$(mc diff "$1" "$2" 2>&1) || return 1
  # shellcheck disable=SC2143  # under pipefail, grep -q could SIGPIPE the first grep
  [[ -z "$(grep -E '^(<|mc: <ERROR>)' <<<"$out" | grep -v "factory-logs/$FACTORY_LOGS_LIST\$")" ]]
}

# Syncs the bucket into the directory, then applies the bucket's deletion list.
# Silent when there is no bucket and no earlier copy; warns if there is an earlier
# copy but the bucket cannot be listed. Never fails the backup.
factory_logs_backup() {  # <mc alias>
  local remote="$1/$FACTORY_LOGS_BUCKET" new="$FACTORY_LOGS_KEPT.new" rc=0
  if ! mc ls "$remote" >/dev/null 2>&1; then
    [[ ! -d "$FACTORY_LOGS_DIR" ]] || echo "  WARNING: factory logs not synced — cannot list bucket $FACTORY_LOGS_BUCKET"
    return 0
  fi
  # mc needs the target directory to exist. The list is handled below.
  if ! { mkdir -p "$FACTORY_LOGS_DIR" && chmod 700 "$FACTORY_LOGS_DIR"; }; then
    echo "  WARNING: factory log sync failed"
    return 0
  fi
  # A failed or partial sync still goes on to the deletions.
  if mc mirror --overwrite --exclude "$FACTORY_LOGS_LIST" "$remote" "$FACTORY_LOGS_DIR/" &&
     factory_logs_complete "$remote" "$FACTORY_LOGS_DIR/"; then
    echo "  ✓ Factory logs: $FACTORY_LOGS_DIR/"
  else
    echo "  WARNING: factory log sync failed or incomplete"
  fi
  factory_logs_has_list "$remote" || rc=$?
  if (( rc == 2 )); then
    echo "  WARNING: factory log deletion list could not be read — nothing deleted"
  elif (( rc == 0 )); then
    if ! command -v python3 >/dev/null 2>&1; then
      echo "  WARNING: python3 not found — factory log deletion list not applied"
    elif ! mc cat "$remote/$FACTORY_LOGS_LIST" > "$new"; then
      echo "  WARNING: factory log deletion list could not be read — nothing deleted"
    else
      factory_logs_prune "$new" || rc=$?
      if (( rc == 2 )); then
        echo "  WARNING: factory log deletion list is unreadable or malformed — nothing deleted"
      # A checked list is kept even if a copy could not be removed.
      elif ! { (( rc == 0 || rc == 3 )) && factory_logs_keep "$new" && (( rc == 0 )); }; then
        echo "  WARNING: factory log deletions incomplete"
      fi
    fi
    rm -f "$new"
  fi
}

# Uploads what the bucket lacks from the directory, without the keys on the
# deletion list: both the kept copy and the bucket's own, which may be newer than
# this backup.
factory_logs_upload() {  # <mc alias>
  local remote="$1/$FACTORY_LOGS_BUCKET" new="$FACTORY_LOGS_KEPT.new" lists=() has=0
  mc mb --ignore-existing "$remote" && mc version enable "$remote" || return 1
  [[ ! -f "$FACTORY_LOGS_KEPT" ]] || lists+=("$FACTORY_LOGS_KEPT")
  factory_logs_has_list "$remote" || has=$?
  (( has != 2 )) || return 1
  if (( has == 0 )); then
    mc cat "$remote/$FACTORY_LOGS_LIST" > "$new" || return 1
    lists+=("$new")
  fi
  if (( ${#lists[@]} )); then
    factory_logs_prune "${lists[@]}" || return 1
  fi
  if [[ -f "$new" ]]; then
    factory_logs_keep "$new" && rm -f "$new" || return 1
  fi
  [[ ! -f "$FACTORY_LOGS_KEPT" ]] || mc cp "$FACTORY_LOGS_KEPT" "$remote/$FACTORY_LOGS_LIST" || return 1
  # Keys are never reused, so an object already there is left alone; mc reports
  # each as an error. The list does change, so it is copied on its own.
  mc mirror --exclude "$FACTORY_LOGS_LIST" "$FACTORY_LOGS_DIR/" "$remote" 2>&1 |
    { grep -v 'Overwrite not allowed' || true; } || return 1
  factory_logs_complete "$FACTORY_LOGS_DIR/" "$remote" ||
    { echo "  WARNING: factory logs incomplete" >&2; return 1; }
}

# Does nothing when no backup ever held factory logs. A failure is reported and
# the rest of the restore goes on.
factory_logs_restore() {
  [[ -d "$FACTORY_LOGS_DIR" ]] || return 0
  echo "Restoring factory logs..."
  rm -f "$FACTORY_LOGS_KEPT.new"
  if command -v mc &>/dev/null &&
     mc alias set orion-logs "http://localhost:${MINIO_PORT:-9000}" \
       "${MINIO_ROOT_USER:-}" "${MINIO_ROOT_PASSWORD:-}" &&
     factory_logs_upload orion-logs; then
    echo "  ✓ Factory logs restored"
  else
    echo "  WARNING: factory logs NOT restored — needs mc, python3, a reachable MinIO and a well-formed $FACTORY_LOGS_LIST" >&2
  fi
  rm -f "$FACTORY_LOGS_KEPT.new"
}
