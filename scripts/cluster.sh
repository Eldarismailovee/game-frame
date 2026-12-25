#!/usr/bin/env bash
set -euo pipefail
umask 077
export PGHOST="$PWD/.preview" PGDATABASE=postgres
export STORYBOARD_FREE_TEST_CONFIRMED=no
unset OPENAI_API_KEY SMTP_URL MAIL_FROM
if [[ ! -x /usr/lib/postgresql/18/bin/initdb ]] && ! command -v initdb >/dev/null; then
  sudo apt-get update -qq
  sudo apt-get install -y postgresql-18
fi
export PATH="/usr/lib/postgresql/18/bin:$PATH"
initdb --version | grep ' 18\.'
[[ ! -e "$PGHOST" && ! -L "$PGHOST" ]]
mkdir -m 700 "$PGHOST"
cleanup() {
  if [[ -n "${server:-}" ]]; then
    kill -TERM -- "-$server" 2>/dev/null || true
    wait "$server" || true
  fi
  if pg_ctl -D "$PGHOST/db" status >/dev/null 2>&1; then
    pg_ctl -D "$PGHOST/db" -m fast stop
  fi
}
trap cleanup EXIT
trap 'exit 1' INT TERM
# preview.sh uses --auth-local=trust --auth-host=reject and disables TCP.
sh preview.sh true
test "$(stat -c %a "$PGHOST")" = 700
test "$(psql -XAtc 'SHOW listen_addresses')" = ""
versions() {
  psql -XAt -v ON_ERROR_STOP=1 -c 'SELECT version,applied_at FROM storyboard_migrations ORDER BY version'
}
case "$1" in
  integration)
    npm test
    before=$(versions)
    test "$(cut -c1-3 <<< "$before")" = "$(seq -f '%03g' 1 8)"
    npm run migrate
    test "$(versions)" = "$before"
    ;;
  browser)
    export STORYBOARD_REPORTS_CHANNEL=registry STORYBOARD_REPORTS_RECIPIENT=review-test
    export PREVIEW_URL="https://localhost:${PORT:-4173}"
    setsid npm start &
    server=$!
    ready=false
    for _ in {1..90}; do
      kill -0 "$server"
      if mode=$(curl --noproxy '*' -kfSs --max-time 2 "$PREVIEW_URL/mode" 2>/dev/null); then
        node -e 'const m=JSON.parse(process.argv[1]); if(m.live!==false || m.reportsEnabled!==JSON.parse(process.env.STORYBOARD_REPORTS_ENABLED)) process.exit(1)' "$mode"
        ready=true
        break
      fi
      sleep 0.5
    done
    test "$ready" = true
    test "$(cut -c1-3 <<< "$(versions)")" = "$(seq -f '%03g' 1 8)"
    npm run test:browser
    ;;
  *) exit 2 ;;
esac
