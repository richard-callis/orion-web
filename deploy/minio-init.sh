#!/bin/sh
# The minio-init service (docker-compose.yml). Creates the buckets, versioned, and the two accounts
# of the factory log bucket (docs/design/factory-logging.md §3). Runs on every start: it never
# deletes or empties anything. Secrets reach mc on stdin (printf is a shell builtin), so they are
# never in a process list or in this log.
set -eu

printf '%s\n%s\n' "${MINIO_ROOT_USER:-}" "${MINIO_ROOT_PASSWORD:-}" | mc alias set myminio http://minio:9000
mc mb myminio/orion-audit-logs --ignore-existing
mc version enable myminio/orion-audit-logs
echo 'MinIO bucket orion-audit-logs initialized with versioning'

endpoint=${FACTORY_LOGS_S3_ENDPOINT:-http://minio:9000}
bucket=${FACTORY_LOGS_S3_BUCKET:-orion-factory-logs}
put_id=${FACTORY_LOGS_S3_ACCESS_KEY_ID:-}
get_id=${FACTORY_LOGS_S3_READ_ACCESS_KEY_ID:-}
if [ "${endpoint%/}" != http://minio:9000 ]; then
  echo 'factory logs: FACTORY_LOGS_S3_ENDPOINT is another store; create the bucket and its accounts there'
  exit 0
fi
# The audit bucket has its own rules; one shared id would give the web container the put right.
if [ "$bucket" = orion-audit-logs ] || [ "$bucket" = "${AUDIT_EXPORT_S3_BUCKET:-orion-audit-logs}" ]; then
  echo 'factory logs: ERROR: FACTORY_LOGS_S3_BUCKET must not be the audit bucket' >&2
  exit 1
fi
if [ -n "$put_id" ] && [ "$put_id" = "$get_id" ]; then
  echo 'factory logs: ERROR: FACTORY_LOGS_S3_ACCESS_KEY_ID and FACTORY_LOGS_S3_READ_ACCESS_KEY_ID must differ' >&2
  exit 1
fi
mc mb "myminio/$bucket" --ignore-existing
mc version enable "myminio/$bucket"

# account <put|get> <access key id> <secret> <object actions>
account() {
  if [ -z "$2" ] || [ -z "$3" ]; then
    echo "factory logs: $1 account not configured (its FACTORY_LOGS_S3_* key is not set); deploy/bootstrap.sh generates it"
    return 0
  fi
  # ListBucket: without it a missing object answers 403, not 404. No delete action for either.
  cat > "${TMPDIR:-/tmp}/policy.json" <<EOF
{"Version":"2012-10-17","Statement":[
  {"Effect":"Allow","Action":[$4],"Resource":["arn:aws:s3:::$bucket/*"]},
  {"Effect":"Allow","Action":["s3:ListBucket"],"Resource":["arn:aws:s3:::$bucket"]}]}
EOF
  mc admin policy create myminio "orion-factory-logs-$1" "${TMPDIR:-/tmp}/policy.json"
  # On an existing user this sets the secret again, so a changed one takes effect.
  printf '%s\n%s\n' "$2" "$3" | mc admin user add myminio
  # Attach only adds: an id that was once the other account must lose that account's policy.
  other=get; [ "$1" = put ] || other=put
  out=$(mc admin policy detach myminio "orion-factory-logs-$other" --user "$2" 2>&1) || { echo "$out" >&2; exit 1; }
  # Attaching an attached policy is an error.
  if ! out=$(mc admin policy attach myminio "orion-factory-logs-$1" --user "$2" 2>&1); then
    case $out in
      *'already in effect'*) ;;
      *) echo "$out" >&2; exit 1 ;;
    esac
  fi
  echo "factory logs: $1 account ready on bucket $bucket"
}

account put "$put_id" "${FACTORY_LOGS_S3_SECRET_ACCESS_KEY:-}" '"s3:PutObject","s3:GetObject"'
account get "$get_id" "${FACTORY_LOGS_S3_READ_SECRET_ACCESS_KEY:-}" '"s3:GetObject"'
