#!/usr/bin/env bash
# Prepare a fresh checkout: secrets directory, config files, data directories and
# the generated vault mounts. Idempotent. Never uses sudo and never prints secrets.
set -euo pipefail

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$repo"

say() { printf '  %s\n' "$*"; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

env_file="${PENNYWORTH_ENV_FILE:-.env}"
[ -f "$env_file" ] || { cp .env.example "$env_file"; die "$env_file created from .env.example; edit it, then re-run."; }
set -a; . "$env_file"; set +a
config_dir="${PENNYWORTH_CONFIG_DIR:-config}"
vault_file="${COMPOSE_VAULT_FILE:-compose.vault.yaml}"

: "${PENNYWORTH_SECRETS_DIR:?set in .env}" "${TRANSCRIPTS_DIR:?set in .env}" "${VAULT_DIR:?set in .env}" "${VAULT_FOLDERS:?set in .env}"
case "$PENNYWORTH_SECRETS_DIR" in "$repo"*) die "PENNYWORTH_SECRETS_DIR must be outside the repository";; esac

echo "Checking prerequisites"
command -v docker >/dev/null || die "docker not found"
docker compose version >/dev/null 2>&1 || die "docker compose plugin not found"
command -v node >/dev/null || die "node (>= 24) not found; it runs scripts/paperclip-setup.mjs"
if docker info --format '{{.SecurityOptions}}' 2>/dev/null | grep -q rootless; then
  say "docker: rootless"
else
  say "docker: rootful (see nix/README.md to switch to rootless Docker)"
fi
[ -d "$TRANSCRIPTS_DIR" ] || die "TRANSCRIPTS_DIR does not exist: $TRANSCRIPTS_DIR"
[ -d "$VAULT_DIR" ] || die "VAULT_DIR does not exist: $VAULT_DIR"

echo "Secrets: $PENNYWORTH_SECRETS_DIR"
umask 077
mkdir -p "$PENNYWORTH_SECRETS_DIR"
chmod 0700 "$PENNYWORTH_SECRETS_DIR"
gen_secret() { # name
  local f="$PENNYWORTH_SECRETS_DIR/$1"
  if [ ! -s "$f" ]; then
    head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n' > "$f"
    say "generated $1"
  fi
}
placeholder() { # name content
  local f="$PENNYWORTH_SECRETS_DIR/$1"
  [ -e "$f" ] || { printf '%s' "$2" > "$f"; say "created placeholder $1"; }
}
gen_secret paperclip_auth_secret
gen_secret paperclip_agent_jwt_secret
gen_secret ops_mcp_token
gen_secret google_mcp_token
gen_secret google_auth_token     # the board's Google sign-in state and reconnect (D-36)
gen_secret calendar_mcp_token    # the Assistant's calendar writes, calendar-mcp (D-90)
gen_secret calendar_gate_token   # calendar-mcp asking the board to check a write; Settings reading its state
gen_secret slack_mcp_token
gen_secret slack_mcp_read_token    # the runner's Engineer jobs, /mcp/read on 127.0.0.1:3125 (D-51)
gen_secret telegram_mcp_token
gen_secret telegram_auth_token   # the board's Telegram sign-in state and sign-in (D-37)
gen_secret primer_mcp_token
gen_secret primer_mcp_read_token   # the runner's Engineer jobs, /mcp/read on 127.0.0.1:3123 (D-51)
gen_secret primer_auth_token       # the board's Primer sign-in state and sign-in (D-66)
gen_secret glean_mcp_token
gen_secret glean_mcp_read_token    # the runner's Engineer jobs, /mcp/read on 127.0.0.1:3126 (D-51)
gen_secret glean_auth_token      # the board's Glean sign-in state and sign-in (D-38)
gen_secret grafana_mcp_token     # the runner's Engineer jobs, on 127.0.0.1:3124
gen_secret grafana_auth_token    # the board's Grafana sign-in state and sign-in
gen_secret clickhouse_mcp_token  # the runner's Engineer jobs, on 127.0.0.1:3127 (D-57)
gen_secret clickhouse_auth_token # the board's ClickHouse sign-in state and sign-in
gen_secret cloudflare_mcp_token  # the runner's Engineer jobs, on 127.0.0.1:3128, and the Assistant (D-64)
gen_secret cloudflare_auth_token # the board's Cloudflare sign-in state and sign-in
gen_secret jira_mcp_token        # the Assistant and the Writer (D-69)
gen_secret jira_mcp_read_token   # the runner's Engineer jobs, /mcp/read on 127.0.0.1:3129 (D-69)
gen_secret jira_auth_token       # the board's Jira accounts: state, adding and removing one
gen_secret buildkite_mcp_token   # the runner's Engineer jobs, on 127.0.0.1:3130, and the Assistant (D-82)
gen_secret buildkite_auth_token  # the board's Buildkite sign-in state and sign-in
gen_secret ashby_mcp_token       # the Assistant and the Writer (D-103)
gen_secret ashby_mcp_read_token  # the runner's jobs, /mcp/read on 127.0.0.1:3131 (D-103)
gen_secret ashby_auth_token      # the board's Ashby sign-in state and sign-in
gen_secret incidentio_mcp_token  # the runner's jobs and the attack monitor, on 127.0.0.1:3132, and the Assistant (D-109)
gen_secret incidentio_auth_token # the board's incident.io sign-in state and sign-in
gen_secret github_mcp_token
gen_secret whatsapp_auth_token
gen_secret whatsapp_mcp_token
gen_secret board_internal_token   # the board's internal API (D-25)
placeholder paperclip_ops_key ""
placeholder google_oauth.json "{}"
placeholder github_token ""      # the user's gh token: scripts/github-auth.sh (D-39)
chmod 0600 "$PENNYWORTH_SECRETS_DIR"/*
mkdir -p "$PENNYWORTH_SECRETS_DIR/slack" && chmod 0700 "$PENNYWORTH_SECRETS_DIR/slack"
mkdir -p "$PENNYWORTH_SECRETS_DIR/telegram" && chmod 0700 "$PENNYWORTH_SECRETS_DIR/telegram"
mkdir -p "$PENNYWORTH_SECRETS_DIR/primer" && chmod 0700 "$PENNYWORTH_SECRETS_DIR/primer"
mkdir -p "$PENNYWORTH_SECRETS_DIR/glean" && chmod 0700 "$PENNYWORTH_SECRETS_DIR/glean"
mkdir -p "$PENNYWORTH_SECRETS_DIR/grafana" && chmod 0700 "$PENNYWORTH_SECRETS_DIR/grafana"
mkdir -p "$PENNYWORTH_SECRETS_DIR/clickhouse" && chmod 0700 "$PENNYWORTH_SECRETS_DIR/clickhouse"
mkdir -p "$PENNYWORTH_SECRETS_DIR/cloudflare" && chmod 0700 "$PENNYWORTH_SECRETS_DIR/cloudflare"
mkdir -p "$PENNYWORTH_SECRETS_DIR/jira" && chmod 0700 "$PENNYWORTH_SECRETS_DIR/jira"
mkdir -p "$PENNYWORTH_SECRETS_DIR/buildkite" && chmod 0700 "$PENNYWORTH_SECRETS_DIR/buildkite"
mkdir -p "$PENNYWORTH_SECRETS_DIR/ashby" && chmod 0700 "$PENNYWORTH_SECRETS_DIR/ashby"
mkdir -p "$PENNYWORTH_SECRETS_DIR/incidentio" && chmod 0700 "$PENNYWORTH_SECRETS_DIR/incidentio"

echo "Config"
mkdir -p "$config_dir"
for f in system routing paperclip; do
  [ -f "$config_dir/$f.yaml" ] || { cp "config/$f.example.yaml" "$config_dir/$f.yaml"; say "created $config_dir/$f.yaml"; }
done
grep -q 'names: \[\]' "$config_dir/system.yaml" && say "edit self.names/self.emails in $config_dir/system.yaml"

echo "Data"
data="${PENNYWORTH_DATA_DIR:-./data}"
mkdir -p "$data/paperclip" "$data/ops-mcp" "$data/board" "$data/primer-mcp"
mkdir -p "$PENNYWORTH_SECRETS_DIR/whatsapp"
chmod 0700 "$PENNYWORTH_SECRETS_DIR/whatsapp"
umask 022

echo "Vault and knowledge mounts"
IFS=',' read -r -a folders <<< "$VAULT_FOLDERS"
IFS=',' read -r -a bases <<< "${KNOWLEDGE_BASES:-}"
{
  echo "# Generated by scripts/bootstrap.sh from VAULT_FOLDERS and KNOWLEDGE_BASES. Do not edit; re-run bootstrap."
  echo "services:"
  echo "  ops-mcp:"
  echo "    volumes:"
  for raw in "${folders[@]}"; do
    f="$(echo "$raw" | sed 's#^/*##; s#/*$##')"
    [ -n "$f" ] || continue
    case "$f" in *..*|.*) die "invalid vault folder: $f";; esac
    if [ ! -d "$VAULT_DIR/$f" ]; then
      mkdir -p "$VAULT_DIR/$f"   # created as you, so Docker never creates it as root
      say "created vault folder $f" >&2
    fi
    printf '      - "%s:/vault/%s"\n' "$VAULT_DIR/$f" "$f"
  done
  # Reference docs for the Assistant, read-only (name=path; see .env.example).
  n=0
  for raw in "${bases[@]}"; do
    [ -n "$raw" ] || continue
    name="${raw%%=*}"; path="${raw#*=}"
    echo "$name" | grep -Eq '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$' && [ "$name" != "$raw" ] || die "invalid KNOWLEDGE_BASES entry: $raw (expected name=/path)"
    [ -d "$path" ] || die "knowledge base $name: $path does not exist"
    printf '      - "%s:/knowledge/%s:ro"\n' "$path" "$name"
    n=$((n + 1))
  done
} > "$vault_file"
say "wrote $vault_file (${#folders[@]} folders, $n knowledge bases)"

echo "Installing setup-script dependency"
[ -d services/ops-mcp/node_modules/yaml ] || npm ci --prefix services/ops-mcp --silent
[ -d services/runner/node_modules/yaml ] || npm ci --prefix services/runner --silent
for f in runner; do [ -f "$config_dir/$f.yaml" ] || { cp "config/$f.example.yaml" "$config_dir/$f.yaml"; say "created $config_dir/$f.yaml"; }; done

echo "Validating compose"
docker compose --env-file "$env_file" -f compose.yaml -f "$vault_file" config --quiet
echo "Done. Next: docker compose up -d --build, then node scripts/paperclip-setup.mjs"
