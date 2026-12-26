#!/usr/bin/env bash
# Apply on the VPS only. --print renders a policy without touching the firewall.
set -euo pipefail
umask 077
case "${1:-}" in
  --apply) [[ $EUID == 0 ]] || exit 1 ;;
  --print) ;;
  *) echo 'Usage: cloudflare-firewall.sh --print|--apply' >&2; exit 2 ;;
esac
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
for family in 4 6; do
  curl -fsSL --proto '=https' --proto-redir '=https' --max-time 30 --retry 2 \
    "https://www.cloudflare.com/ips-v$family" >"$tmp/v$family"
done
python3 - "$tmp" <<'PY'
import ipaddress
import pathlib
import sys

directory = pathlib.Path(sys.argv[1])
for family in (4, 6):
    path = directory / f"v{family}"
    nets = [ipaddress.ip_network(s.strip()) for s in path.read_text().splitlines() if s.strip()]
    if not nets or any(net.version != family or not net.is_global or
                       net.prefixlen < (8 if family == 4 else 16) for net in nets):
        sys.exit("Invalid Cloudflare ranges")
    path.write_text("".join(f"{net}\n" for net in nets))
PY
cat >"$tmp/guard" <<NFT
add table inet myapp_guard
delete table inet myapp_guard
table inet myapp_guard {
  chain web {
    type filter hook prerouting priority -150; policy accept;
    fib daddr type local tcp dport { 80, 443 } ip saddr { $(paste -sd, "$tmp/v4") } accept
    fib daddr type local tcp dport { 80, 443 } ip6 saddr { $(paste -sd, "$tmp/v6") } accept
    fib daddr type local tcp dport { 80, 443 } counter drop
  }
}
NFT
if [[ $1 == --print ]]; then
  cat "$tmp/guard"
  exit 0
fi
grep -q '^IPV6=yes$' /etc/default/ufw || { echo "Enable IPv6 in UFW first" >&2; exit 1; }
nft --check -f "$tmp/guard"
nft -f "$tmp/guard"
install -m 600 "$tmp/guard" /etc/myapp/cloudflare.nft.new
mv /etc/myapp/cloudflare.nft.new /etc/myapp/cloudflare.nft
while IFS= read -r net; do
  ufw allow proto tcp from "$net" to any port 80,443 comment 'myapp Cloudflare'
done < <(cat "$tmp/v4" "$tmp/v6")
