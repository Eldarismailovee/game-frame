#!/usr/bin/env bash
set -euo pipefail
umask 077
case "${1:-}" in
  smoke|normal|contention|slow_sdk|step|sql|baseline|selftest|quick|all) ;;
  *) echo 'Choose smoke, normal, contention, slow_sdk, step, sql, baseline, selftest, quick or all' >&2; exit 2 ;;
esac
[[ $# = 1 && ${NODE_ENV:-} != production && -z ${OPENAI_API_KEY:-}${SMTP_URL:-}${MAIL_FROM:-}${DATABASE_URL:-}${PREVIEW_URL:-}${BASE_URL:-}${PGHOST:-} ]] || exit 2
[[ ${STORYBOARD_FREE_TEST_CONFIRMED:-no} = no && ${S6_STAND:-shared} =~ ^(shared|dedicated)$ ]] || exit 2
[[ $(id -u) != 0 ]]
if compgen -e | grep -E '^(OPENAI_|SMTP_|PGSERVICE$|PGHOSTADDR$|PGOPTIONS$|K6_HOSTS$|K6_INSECURE_SKIP_TLS_VERIFY$)' >/dev/null; then exit 2; fi
cd "$(dirname "$0")/.."
for tool in node pg_ctl initdb openssl pgbench k6; do
  command -v "$tool" >/dev/null || { echo "Missing tool: $tool" >&2; exit 2; }
done
root=$PWD
dir=$(mktemp -d /tmp/storyboard-load.XXXXXXXX)
cleanup() {
  local db="$dir/.preview/db"
  if [[ -f "$db/postmaster.pid" ]]; then
    pg_ctl -D "$db" -m fast -t 15 stop >/dev/null ||
      pg_ctl -D "$db" -m immediate -t 15 stop >/dev/null || return 1
  fi
  [[ ! -e "$db/postmaster.pid" ]] || return 1
  rm -rf -- "$dir"
}
trap cleanup EXIT
trap 'exit 1' INT TERM
cp -r src tests release examples load package.json "$dir/"
ln -s "$root/node_modules" "$dir/node_modules"
sha=$(git rev-parse --short HEAD)
digest=$(find src tests load release examples package*.json -type f ! -path '*/__pycache__/*' -print0 | sort -z | xargs -0 sha256sum | sha256sum | cut -d' ' -f1)
cd "$dir"
mkdir -m 700 .preview
initdb --version | grep ' 18\.'
initdb -D .preview/db --no-locale -E UTF8 --auth-local=trust --auth-host=reject >/dev/null
pg_ctl -D .preview/db -l .preview/server.log -o "-h '' -k $dir/.preview" start >/dev/null
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 1 \
  -keyout .preview/local.key -out .preview/local.crt -subj /CN=localhost \
  -addext 'subjectAltName=IP:127.0.0.1,DNS:localhost' 2>/dev/null
echo "revision=$sha source_sha256=$digest mode=${S6_STAND:-shared}"
sandbox=(env -i PATH="$PATH" HOME="$dir" PGUSER="$(id -un)" PGHOST="$dir/.preview" PGDATABASE=postgres
  S6_STAND="${S6_STAND:-shared}" STORYBOARD_FREE_TEST_CONFIRMED=no
  SSL_CERT_FILE="$dir/.preview/local.crt" NODE_EXTRA_CA_CERTS="$dir/.preview/local.crt")
"${sandbox[@]}" node src/migrate.ts
"${sandbox[@]}" node load/run.ts "$1"
