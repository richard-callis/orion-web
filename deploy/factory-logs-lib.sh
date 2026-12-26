# shellcheck shell=bash
# Factory log bucket in backups (docs/design/factory-logging.md §3). Sourced by
# backup.sh and restore.sh after BACKUP_DIR is set.
#
# The bucket is synced into one directory that only grows, except for the keys
# named in the deletion list: the object deletions.jsonl in the bucket, one JSON
# object per line:
#   {"key": "<object key>", "reason": "purge|retention|re-scrub|unreferenced"}
# "key" is left out when there was never an object. Other fields are ignored here.

FACTORY_LOGS_BUCKET="orion-factory-logs"
FACTORY_LOGS_DIR="$BACKUP_DIR/factory-logs"
FACTORY_LOGS_LIST="deletions.jsonl"
FACTORY_LOGS_KEPT="$FACTORY_LOGS_DIR/$FACTORY_LOGS_LIST"

# Removes the directory's copies of the keys named in the given lists. Every line
# of every list is checked first: on any bad one it fails and removes nothing.
factory_logs_prune() {  # <list>...
  python3 -I - "$FACTORY_LOGS_DIR" "$FACTORY_LOGS_LIST" "$@" <<'PY'
import json, os, sys
root, list_name, *lists = sys.argv[1:]
keys = []
try:
    for name in lists:
        with open(name, encoding="utf-8") as f:
            for line in f:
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
except Exception:
    sys.exit(1)
for path in keys:
    if os.path.isfile(path):
        os.remove(path)
PY
}

# Adds the lines of a checked list to the copy kept in the directory, which so
# never loses an entry, even if the bucket's list is replaced.
factory_logs_keep() {  # <list>
  touch "$FACTORY_LOGS_KEPT" &&
  awk '!seen[$0]++' "$FACTORY_LOGS_KEPT" "$1" > "$FACTORY_LOGS_KEPT.tmp" &&
  mv "$FACTORY_LOGS_KEPT.tmp" "$FACTORY_LOGS_KEPT"
}

# Syncs the bucket into the directory, then applies the bucket's deletion list.
# Silent when there is no bucket. Never fails the backup.
factory_logs_backup() {  # <mc alias>
  local remote="$1/$FACTORY_LOGS_BUCKET" new="$FACTORY_LOGS_KEPT.new"
  if ! mc ls "$remote" >/dev/null 2>&1; then
    [[ ! -d "$FACTORY_LOGS_DIR" ]] || echo "  WARNING: factory logs not synced — cannot list bucket $FACTORY_LOGS_BUCKET"
    return 0
  fi
  # mc needs the target directory to exist. The list is handled below.
  if ! { mkdir -p "$FACTORY_LOGS_DIR" && chmod 700 "$FACTORY_LOGS_DIR" &&
         mc mirror --overwrite --exclude "$FACTORY_LOGS_LIST" "$remote" "$FACTORY_LOGS_DIR/"; }; then
    echo "  WARNING: factory log sync failed"
    return 0
  fi
  echo "  ✓ Factory logs: $FACTORY_LOGS_DIR/"
  if mc stat "$remote/$FACTORY_LOGS_LIST" >/dev/null 2>&1; then
    if ! { mc cat "$remote/$FACTORY_LOGS_LIST" > "$new" && factory_logs_prune "$new" && factory_logs_keep "$new"; }; then
      echo "  WARNING: factory log deletion list is unreadable or malformed — nothing deleted"
    fi
    rm -f "$new"
  fi
}

# Uploads the directory to the bucket, without the keys on the deletion list: both
# the kept copy and the bucket's own, which may be newer than this backup.
factory_logs_upload() {  # <mc alias>
  local remote="$1/$FACTORY_LOGS_BUCKET" new="$FACTORY_LOGS_KEPT.new" lists=()
  mc mb --ignore-existing "$remote" && mc version enable "$remote" || return 1
  [[ ! -f "$FACTORY_LOGS_KEPT" ]] || lists+=("$FACTORY_LOGS_KEPT")
  if mc stat "$remote/$FACTORY_LOGS_LIST" >/dev/null 2>&1; then
    mc cat "$remote/$FACTORY_LOGS_LIST" > "$new" || return 1
    lists+=("$new")
  fi
  if (( ${#lists[@]} )); then
    factory_logs_prune "${lists[@]}" || return 1
  fi
  if [[ -f "$new" ]]; then
    factory_logs_keep "$new" && rm -f "$new" || return 1
  fi
  mc mirror --overwrite "$FACTORY_LOGS_DIR/" "$remote"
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
