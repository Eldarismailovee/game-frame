#!/usr/bin/env bash
set -euo pipefail
umask 077

cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
env_file=/etc/myapp/.env.prod
rclone_config=/etc/myapp/rclone.conf
backup_dir=/var/backups/myapp
stage=configuration
work=

fail() {
  printf 'backup: %s\n' "$1" >&2
  exit 1
}

remove_verifier() {
  local id
  [[ -s "$work/cid" ]] || return 0
  id=$(<"$work/cid")
  [[ $id =~ ^[0-9a-f]{64}$ ]] || return 1
  docker rm -fv "$id" >/dev/null || return 1
  rm -f -- "$work/cid"
}

cleanup() {
  local status=$?
  trap - EXIT
  if [[ -n $work ]]; then
    remove_verifier || { printf 'backup: verifier cleanup failed in %s\n' "$work" >&2; exit 1; }
    rm -rf -- "$work"
  fi
  if (( status != 0 )); then
    printf 'backup: failed at %s (exit %d)\n' "$stage" "$status" >&2
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

[[ -r $env_file && -r $rclone_config ]] || fail "missing .env.prod or rclone.conf"
for tool in docker flock rclone sha256sum timeout; do
  command -v "$tool" >/dev/null || fail "missing $tool"
done
mkdir -p -- "$backup_dir"
chmod 700 "$backup_dir"
exec 9>"$backup_dir/.lock"
flock -n 9 || fail "another backup is running"

# Let Compose parse the full env file. Never execute its contents as shell code.
POSTGRES_USER=postgres
POSTGRES_DB=storyboard
R2_BUCKET=
while IFS= read -r line || [[ -n $line ]]; do
  line=${line%$'\r'}
  case "$line" in
    POSTGRES_USER=*) POSTGRES_USER=${line#*=} ;;
    POSTGRES_DB=*) POSTGRES_DB=${line#*=} ;;
    R2_BUCKET=*) R2_BUCKET=${line#*=} ;;
  esac
done < "$env_file"
[[ $POSTGRES_USER =~ ^[a-zA-Z_][a-zA-Z0-9_]*$ && $POSTGRES_DB =~ ^[a-zA-Z_][a-zA-Z0-9_]*$ ]] ||
  fail "invalid POSTGRES_USER or POSTGRES_DB"
[[ $R2_BUCKET =~ ^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$ ]] || fail "invalid R2_BUCKET"

work=$(mktemp -d "$backup_dir/.verify.XXXXXXXX")
name="myapp-$(date -u +%Y%m%dT%H%M%SZ)-${work##*.}.dump"
file="$backup_dir/$name"
object="r2:$R2_BUCKET/postgresql/$name"
remote=(rclone --config "$rclone_config" --contimeout 15s --timeout 2m --retries 3)

stage=dump
timeout 2h docker compose --env-file "$env_file" -f docker-compose.prod.yml exec -T db \
  pg_dump -Fc -U "$POSTGRES_USER" "$POSTGRES_DB" > "$work/$name"
[[ -s "$work/$name" ]] || fail "empty dump"

stage=verifier
# No published ports, host mounts or production credentials. Trust only the local socket.
id=$(docker run -d --rm --pull=never --network none --cidfile "$work/cid" \
  -e POSTGRES_HOST_AUTH_METHOD=trust -e POSTGRES_DB=restore_check \
  postgres:17-alpine postgres -c listen_addresses=)
for ((attempt=0; attempt<90; attempt++)); do
  # The image starts a temporary server during initdb. Wait for the final PID 1.
  if docker exec "$id" sh -ec 'test "$(head -n1 "$PGDATA/postmaster.pid")" = 1 &&
    pg_isready -q -U postgres -d restore_check' >/dev/null 2>&1; then
    break
  fi
  sleep 1
done
(( attempt < 90 )) || fail "verification database did not become ready"

stage=restore
# Avoid logging SQL, COPY data or table contents on restore errors.
timeout 3h docker exec -i "$id" pg_restore --exit-on-error --no-owner --no-privileges \
  -U postgres -d restore_check < "$work/$name" 2>"$work/restore.err"
stage=table_check
tables=$(docker exec "$id" psql -XAt -v ON_ERROR_STOP=1 -U postgres -d restore_check \
  -c "SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public';")
[[ $tables =~ ^[1-9][0-9]*$ ]] || fail "restored public schema is empty"
remove_verifier
mv -- "$work/$name" "$file"

stage=upload
local_sum=$(sha256sum < "$file")
"${remote[@]}" copyto --immutable "$file" "$object"
stage=readback
remote_sum=$("${remote[@]}" cat "$object" | sha256sum)
[[ $local_sum == "$remote_sum" ]] || fail "R2 SHA-256 mismatch"

stage=retention
find "$backup_dir" -maxdepth 1 -type f -name 'myapp-????????T??????Z-????????.dump' -mmin +10080 -delete
printf 'backup: verified %s tables=%s sha256=%s\n' "$name" "$tables" "${local_sum%% *}"
