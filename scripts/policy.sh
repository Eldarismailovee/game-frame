#!/usr/bin/env bash
# Run the copy extracted from BASE_SHA, with the candidate checked out at HEAD_SHA.
set -euo pipefail
trusted=$(cd "$(dirname "$0")" && pwd)
[[ "$BASE_SHA" =~ ^[0-9a-f]{40}$ && "$HEAD_SHA" =~ ^[0-9a-f]{40}$ ]]
test "$(git rev-parse HEAD)" = "$HEAD_SHA"
base=$(git merge-base "$BASE_SHA" "$HEAD_SHA")
test -n "$base"
summary=$(mktemp)
trap 'rm -f "$summary"' EXIT
status=0
node "$trusted/check-lock.mjs" "$base" "$HEAD_SHA" | tee "$summary" || status=$?
if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then
  { echo '### Dependency policy'; echo '```text'; cat "$summary"; echo '```'; } >> "$GITHUB_STEP_SUMMARY"
fi
python3 -I -B "$trusted/check-archives.py" "$HEAD_SHA"
if ((status)); then exit "$status"; fi
flags=(--config "$trusted/.gitleaks.toml" --gitleaks-ignore-path "$trusted/.gitleaksignore"
       --ignore-gitleaks-allow --redact=100 --no-banner --max-archive-depth=2)
gitleaks git "${flags[@]}" --log-opts="$base..$HEAD_SHA" .
gitleaks dir "${flags[@]}" .
