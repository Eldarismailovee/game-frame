#!/usr/bin/env bash
# Install binaries on the disposable hosted runner only. The test creates its own cluster.
set -euo pipefail
if [[ -x /usr/lib/postgresql/18/bin/initdb && -x /usr/lib/postgresql/18/bin/pgbench ]]; then
  exit 0
fi
[[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_ENVIRONMENT:-} == github-hosted ]]
grep -qx 'VERSION_CODENAME=noble' /etc/os-release
keyring=$(mktemp -d)
export GNUPGHOME="$keyring"
curl -fsSL --retry 3 https://www.postgresql.org/media/keys/ACCC4CF8.asc | gpg --batch --import
gpg --batch --export B97B0AFCAA1A47F044F244A07FCC7D46ACCC4CF8 > "$keyring/pgdg.gpg"
test -s "$keyring/pgdg.gpg"
sudo install -m 644 "$keyring/pgdg.gpg" /etc/apt/keyrings/storyboard-pgdg.gpg
echo 'deb [signed-by=/etc/apt/keyrings/storyboard-pgdg.gpg] https://apt.postgresql.org/pub/repos/apt noble-pgdg main' |
  sudo tee /etc/apt/sources.list.d/storyboard-pgdg.list >/dev/null
sudo apt-get update -qq
sudo mkdir -p /etc/postgresql-common
echo 'create_main_cluster = false' | sudo tee -a /etc/postgresql-common/createcluster.conf >/dev/null
sudo apt-get install -y --no-install-recommends postgresql-18 postgresql-client-18
