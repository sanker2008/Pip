#!/usr/bin/env bash
set -euo pipefail

# Install or upgrade the Pip HTTPS Relay systemd service on Ubuntu/Debian.
# Preserves /etc/pip-relay/relay.env (signing key) and /var/lib/pip-relay/sync (Bot Sync vaults).

usage() {
  cat <<'EOF'
Usage: sudo bash scripts/install-relay.sh [https://relay.example.com]

Arguments:
  https://relay.example.com   Required on first install; optional on upgrade
                              (omit on upgrade to preserve existing relay.env).
EOF
}

if [[ "${1:-}" == "-h" || "${1:-}" == "--help" ]]; then
  usage
  exit 0
fi

if [[ "${EUID:-$(id -u)}" -ne 0 ]]; then
  echo "Error: please run as root (e.g. sudo bash scripts/install-relay.sh ...)." >&2
  exit 1
fi

for cmd in node npm openssl systemctl; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    echo "Error: required command '$cmd' not found in PATH." >&2
    exit 1
  fi
done

node_bin="$(command -v node)"
node_major="$("$node_bin" -p 'process.versions.node.split(".")[0]')"
if [[ ! "$node_major" =~ ^[0-9]+$ || "$node_major" -lt 22 ]]; then
  echo "Error: Node.js 22+ is required (found $("$node_bin" -v))." >&2
  exit 1
fi

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd "$script_dir/.." && pwd)"
for required in package.json package-lock.json relay/server.mjs relay/pip-relay.service.example lib/access.mjs web/pip.html; do
  if [[ ! -e "$repo_root/$required" ]]; then
    echo "Error: missing '$required' under '$repo_root'. Run from a full Pip checkout." >&2
    exit 1
  fi
done

origin_arg="${1:-}"
env_dir="/etc/pip-relay"
env_file="$env_dir/relay.env"
install_dir="/opt/pip-relay"
service_file="/etc/systemd/system/pip-relay.service"

if [[ -n "$origin_arg" ]]; then
  if [[ ! "$origin_arg" =~ ^https://[^/[:space:]]+$ ]]; then
    echo "Error: relay origin must be an HTTPS root URL without trailing slash or path (e.g. https://relay.example.com)." >&2
    exit 1
  fi
elif [[ ! -e "$env_file" ]]; then
  echo "Error: first install requires the relay origin URL." >&2
  usage >&2
  exit 1
fi

stage_dir="$(mktemp -d)"
cleanup() {
  rm -rf "$stage_dir" "${install_dir}.new"
}
trap cleanup EXIT

cp "$repo_root/package.json" "$repo_root/package-lock.json" "$stage_dir/"
(
  cd "$stage_dir"
  npm ci --omit=dev
)

if ! id -u pip-relay >/dev/null 2>&1; then
  useradd --system --user-group --shell /usr/sbin/nologin pip-relay
fi

install -d -m 0755 "${install_dir}.new/lib"
cp -R "$repo_root/relay" "$repo_root/web" "$stage_dir/node_modules" "$repo_root/package.json" "${install_dir}.new/"
rm -rf "${install_dir}.new/relay/data"
install -m 0644 "$repo_root/lib/access.mjs" "${install_dir}.new/lib/access.mjs"
chown -R root:root "${install_dir}.new"

rm -rf "${install_dir}.old"
if [[ -e "$install_dir" ]]; then
  mv "$install_dir" "${install_dir}.old"
fi
mv "${install_dir}.new" "$install_dir"
rm -rf "${install_dir}.old"

install -d -m 0750 "$env_dir"
if [[ ! -e "$env_file" ]]; then
  umask 077
  cookie_key="$(openssl rand -hex 32)"
  printf 'PIP_RELAY_ORIGIN=%s\nPIP_RELAY_COOKIE_KEY=%s\nPORT=18776\n' "$origin_arg" "$cookie_key" > "$env_file"
  chown root:root "$env_file"
  chmod 0600 "$env_file"
elif [[ -n "$origin_arg" ]]; then
  current_origin="$(grep -E '^PIP_RELAY_ORIGIN=' "$env_file" | head -n1 | cut -d= -f2- || true)"
  if [[ "$current_origin" != "$origin_arg" ]]; then
    tmp_env="$(mktemp)"
    grep -vE '^PIP_RELAY_ORIGIN=' "$env_file" > "$tmp_env" || true
    printf 'PIP_RELAY_ORIGIN=%s\n' "$origin_arg" >> "$tmp_env"
    chown root:root "$tmp_env"
    chmod 0600 "$tmp_env"
    mv "$tmp_env" "$env_file"
    echo "Updated PIP_RELAY_ORIGIN in $env_file (existing cookie key preserved)."
  fi
fi

escaped_node="$(printf '%s\n' "$node_bin" | sed 's/[\/&]/\\&/g')"
sed "s|/usr/bin/node|$escaped_node|g" "$repo_root/relay/pip-relay.service.example" > "$service_file"
chmod 0644 "$service_file"

systemctl daemon-reload
systemctl enable pip-relay
systemctl restart pip-relay

relay_port="$(grep -E '^PORT=' "$env_file" | head -n1 | cut -d= -f2- || true)"
relay_port="${relay_port:-18776}"

if command -v curl >/dev/null 2>&1; then
  for _ in $(seq 1 20); do
    if curl -fsS -o /dev/null "http://127.0.0.1:${relay_port}/link/00000000000000000000000000000000/pair"; then
      break
    fi
    sleep 0.25
  done
  pair_code="$(curl -sS -o /dev/null -w '%{http_code}' "http://127.0.0.1:${relay_port}/link/00000000000000000000000000000000/pair")"
  sync_header="$(curl -sS -D - -o /dev/null "http://127.0.0.1:${relay_port}/link/sync/0000000000000000000000000000000000000000000000000000000000000000" | tr -d '\r' | grep -i '^x-pip-sync:' || true)"
  echo "Loopback check: pair=$pair_code ${sync_header:-missing x-pip-sync}"
fi

echo "pip-relay status: $(systemctl is-active pip-relay)"
echo "Next: configure Nginx with relay/nginx.conf.example and run certbot --nginx --redirect -d <your-domain>."
