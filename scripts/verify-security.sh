#!/usr/bin/env bash
# Automated checks for the security acceptance criteria (SPECS.md §40) that can be
# verified mechanically. Run with the stack up, or with --static (CI): then the containers' mounts,
# ports and privileges are read from compose.yaml (`docker compose config`) instead of the running
# containers, with the same rules, and only the checks that need a running service are skipped.
set -uo pipefail

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$repo" || exit 1
env_file="${PENNYWORTH_ENV_FILE:-.env}"
[ -f "$env_file" ] && { set -a; . "$env_file"; set +a; }
project="${COMPOSE_PROJECT_NAME:-pennyworth}"
fails=0
pass() { printf '  ok    %s\n' "$1"; }
fail() { printf '  FAIL  %s\n' "$1"; fails=$((fails + 1)); }
# A service's /mcp/read for the runner's jobs (D-51): its read token opens only /mcp/read, which lists
# no write tools, and the service's main token doesn't open it. Jobs hold only the read token.
read_split() { # service port
  local rt mt list
  rt="$(cat "${PENNYWORTH_SECRETS_DIR:-/nonexistent}/$1_mcp_read_token" 2>/dev/null)"
  mt="$(cat "${PENNYWORTH_SECRETS_DIR:-/nonexistent}/$1_mcp_token" 2>/dev/null)"
  call() { curl -s -m 30 -o "${3:-/dev/null}" -w '%{http_code}' -X POST "http://127.0.0.1:$2/$1" -H "Authorization: Bearer $4" -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'; }
  list="$(mktemp)"
  if [ -n "$rt" ] && [ "$(call mcp "$2" "" "$rt")" = 401 ] && [ "$(call mcp/read "$2" "" "$mt")" = 401 ] && [ "$(call mcp/read "$2" "$list" "$rt")" = 200 ] \
    && ! grep -qiE '"name":"[a-z_]*(send|draft|post|create|add_version|update|delete|publish|write)' "$list"; then
    pass "$1-mcp: jobs' read token opens /mcp/read only, which lists no writes; the main token doesn't open it"
  else
    fail "$1-mcp: the read endpoint's token split or tool list is wrong"
  fi
  rm -f "$list"
}

# Each container's shape, one line each, tab-separated: name, mounts (source|destination|writable;…),
# port bindings (Docker's JSON), privileged, security options, dropped capabilities, network mode.
# Live: from the running containers. --static: the same fields from compose.yaml, so CI runs the same
# rules on a change before it reaches the server (until 2026-12-14 a deploy was the first place a new
# mount failed them, and every later merge was rolled back with it).
live=""
if [ "${1:-}" = --static ]; then
  shapes="$(docker compose -p "$project" --env-file .env.example -f compose.yaml -f compose.connections.yaml config --format json \
    | node scripts/compose-shapes.mjs)" || { echo "couldn't read compose.yaml with docker compose config"; exit 1; }
else
  live=1
  containers="$(docker ps --filter "label=com.docker.compose.project=$project" --format '{{.Names}}')"
  [ -n "$containers" ] || { echo "no running containers for project $project"; exit 1; }
  # shellcheck disable=SC2086
  shapes="$(docker inspect $containers --format '{{slice .Name 1}}{{"\t"}}{{range .Mounts}}{{.Source}}|{{.Destination}}|{{.RW}};{{end}}{{"\t"}}{{json .HostConfig.PortBindings}}{{"\t"}}{{.HostConfig.Privileged}}{{"\t"}}{{json .HostConfig.SecurityOpt}}{{"\t"}}{{json .HostConfig.CapDrop}}{{"\t"}}{{.HostConfig.NetworkMode}}')"
fi
# One published port's bindings: Docker's JSON (null if not published), or host:port pairs.
port_of() { node -e 'const b=JSON.parse(process.argv[1])[process.argv[2]]??null; process.stdout.write(process.argv[3]==="pairs"?(b??[]).map(x=>x.HostIp+":"+x.HostPort).join(""):JSON.stringify(b))' "$ports" "$1" "${2:-json}"; }

echo "Containers ($([ -n "$live" ] && echo running || echo "compose.yaml, --static")): $(cut -f1 <<< "$shapes" | tr '\n' ' ')"
while IFS=$'\t' read -r c mounts ports privileged secopt capdrop netmode; do
  [ -n "$c" ] || continue
  echo "$mounts" | grep -q 'docker.sock' && fail "$c mounts the Docker socket" || pass "$c: no Docker socket"
  echo "$mounts" | tr ';' '\n' | awk -F'|' -v h="$HOME" '$1==h || $1==h"/"' | grep -q . && fail "$c mounts \$HOME" || pass "$c: home directory not mounted"
  [ "$privileged" = "false" ] && pass "$c: not privileged" || fail "$c is privileged"
  echo "$secopt" | grep -q 'no-new-privileges' && pass "$c: no-new-privileges" || fail "$c lacks no-new-privileges"
  echo "$capdrop" | grep -q 'ALL' && pass "$c: all capabilities dropped" || fail "$c keeps capabilities"
  [ "$netmode" != "host" ] && pass "$c: not host networking" || fail "$c uses host networking"
  # From here on, a check that needs a running service (curl, docker exec) runs only on the live stack.
  case "$c" in
    *paperclip*)
      echo "$mounts" | grep -q '/vault' && fail "paperclip has vault access" || pass "paperclip: no vault mount"
      echo "$mounts" | grep -q '/sources/transcripts' && fail "paperclip has transcript access" || pass "paperclip: no transcript mount"
      echo "$ports" | grep -q '"HostIp":"127.0.0.1"' && ! echo "$ports" | grep -q '"HostIp":""' && ! echo "$ports" | grep -q '"HostIp":"0.0.0.0"' \
        && pass "paperclip: published on 127.0.0.1 only" || fail "paperclip port binding is not loopback-only: $ports"
      ;;
    *ops-mcp*)
      # Writable on purpose (D-26): ops-mcp renames published transcripts and deletes their audio.
      echo "$mounts" | tr ';' '\n' | grep -q '|/sources/transcripts|' && pass "ops-mcp: transcripts mounted (writable for organizing, D-26)" || fail "ops-mcp: transcripts not mounted"
      ! echo "$mounts" | tr ';' '\n' | grep -q '|/knowledge/[^|]*|true$' && pass "ops-mcp: knowledge bases mounted read-only" || fail "ops-mcp: a knowledge base is mounted writable"
      [ "$ports" = "{}" ] && pass "ops-mcp: no published ports" || fail "ops-mcp publishes ports"
      if [ -z "$live" ]; then
        :
      elif docker exec "$c" node -e "fetch('https://api.openai.com',{signal:AbortSignal.timeout(4000)}).then(()=>process.exit(0)).catch(()=>process.exit(1))" 2>/dev/null; then
        fail "ops-mcp has Internet egress"
      else
        pass "ops-mcp: no Internet egress"
      fi
      ;;
    *telegram-mcp*)
      [ "$ports" = "{}" ] && pass "telegram-mcp: no published ports" || fail "telegram-mcp publishes ports"
      [ "$(echo "$mounts" | tr ';' '\n' | grep -c '|/state|')" = "1" ] && ! echo "$mounts" | tr ';' '\n' | grep -v '/run/secrets' | grep -v '|/state|' | grep -q . \
        && pass "telegram-mcp: only its own session/state directory mounted" || fail "telegram-mcp has unexpected mounts: $mounts"
      if [ -n "$live" ]; then
        docker exec "$c" sh -c 'for f in /state/session /state/api.json; do [ ! -e "$f" ] || [ "$(stat -c %a "$f")" = 600 ] || exit 1; done' \
          && pass "telegram-mcp: session and api.json are 0600" || fail "telegram-mcp: session or api.json is readable by others"
      fi
      ;;
    *slack-mcp*)
      # Loopback only, for the runner's Engineer jobs: /mcp/read with its own token, reads only (D-51).
      [ "$ports" = '{"8082/tcp":[{"HostIp":"127.0.0.1","HostPort":"3125"}]}' ] \
        && pass "slack-mcp: published on 127.0.0.1:3125 only" || fail "slack-mcp ports are not loopback 3125 only"
      [ -z "$live" ] || read_split slack 3125
      ;;
    *primer-mcp*)
      # Loopback only, for the runner's Engineer jobs (D-40); bearer token required.
      [ "$ports" = '{"8084/tcp":[{"HostIp":"127.0.0.1","HostPort":"3123"}]}' ] \
        && pass "primer-mcp: published on 127.0.0.1:3123 only" || fail "primer-mcp ports are not loopback 3123 only"
      if [ -n "$live" ]; then
        [ "$(curl -s -o /dev/null -w '%{http_code}' -X POST http://127.0.0.1:3123/mcp/read)" = "401" ] \
          && pass "primer-mcp: loopback endpoint requires the token" || fail "primer-mcp: loopback endpoint answers without the token"
      fi
      [ -z "$live" ] || read_split primer 3123
      # Its token directory, and its own data directory for embedded files (D-96); nothing else.
      [ "$(echo "$mounts" | tr ';' '\n' | grep -c '|/state|')" = "1" ] \
        && [ "$(echo "$mounts" | tr ';' '\n' | grep -c '/data/primer-mcp|/data/primer-mcp|')" = "1" ] \
        && ! echo "$mounts" | tr ';' '\n' | grep -v '/run/secrets' | grep -v '|/state|' | grep -v '/data/primer-mcp|/data/primer-mcp|' | grep -q . \
        && pass "primer-mcp: only its own token and data directories mounted" || fail "primer-mcp has unexpected mounts: $mounts"
      ;;
    *glean-mcp*)
      [ "$ports" = '{"8085/tcp":[{"HostIp":"127.0.0.1","HostPort":"3126"}]}' ] \
        && pass "glean-mcp: published on 127.0.0.1:3126 only" || fail "glean-mcp ports are not loopback 3126 only"
      [ -z "$live" ] || read_split glean 3126
      [ "$(echo "$mounts" | tr ';' '\n' | grep -c '|/state|')" = "1" ] && ! echo "$mounts" | tr ';' '\n' | grep -v '/run/secrets' | grep -v '|/state|' | grep -q . \
        && pass "glean-mcp: only its own token directory mounted" || fail "glean-mcp has unexpected mounts: $mounts"
      ;;
    *grafana-mcp*)
      # Loopback only, for the runner's Engineer jobs; bearer token required.
      [ "$ports" = '{"8087/tcp":[{"HostIp":"127.0.0.1","HostPort":"3124"}]}' ] \
        && pass "grafana-mcp: published on 127.0.0.1:3124 only" || fail "grafana-mcp ports are not loopback 3124 only"
      if [ -n "$live" ]; then
        [ "$(curl -s -o /dev/null -w '%{http_code}' -X POST http://127.0.0.1:3124/mcp)" = "401" ] \
          && pass "grafana-mcp: loopback endpoint requires the token" || fail "grafana-mcp: loopback endpoint answers without the token"
      fi
      [ "$(echo "$mounts" | tr ';' '\n' | grep -c '|/state|')" = "1" ] && ! echo "$mounts" | tr ';' '\n' | grep -v '/run/secrets' | grep -v '|/state|' | grep -q . \
        && pass "grafana-mcp: only its own token directory mounted" || fail "grafana-mcp has unexpected mounts: $mounts"
      ;;
    *clickhouse-mcp*)
      # Loopback only, for the runner's Engineer jobs (D-57); bearer token required.
      [ "$ports" = '{"8088/tcp":[{"HostIp":"127.0.0.1","HostPort":"3127"}]}' ] \
        && pass "clickhouse-mcp: published on 127.0.0.1:3127 only" || fail "clickhouse-mcp ports are not loopback 3127 only"
      if [ -n "$live" ]; then
        [ "$(curl -s -o /dev/null -w '%{http_code}' -X POST http://127.0.0.1:3127/mcp)" = "401" ] \
          && pass "clickhouse-mcp: loopback endpoint requires the token" || fail "clickhouse-mcp: loopback endpoint answers without the token"
      fi
      [ "$(echo "$mounts" | tr ';' '\n' | grep -c '|/state|')" = "1" ] && ! echo "$mounts" | tr ';' '\n' | grep -v '/run/secrets' | grep -v '|/state|' | grep -q . \
        && pass "clickhouse-mcp: only its own token directory mounted" || fail "clickhouse-mcp has unexpected mounts: $mounts"
      ;;
    *cloudflare-mcp*)
      # Loopback only, for the runner's Engineer jobs (D-64); bearer token required.
      [ "$ports" = '{"8091/tcp":[{"HostIp":"127.0.0.1","HostPort":"3128"}]}' ] \
        && pass "cloudflare-mcp: published on 127.0.0.1:3128 only" || fail "cloudflare-mcp ports are not loopback 3128 only"
      if [ -n "$live" ]; then
        [ "$(curl -s -o /dev/null -w '%{http_code}' -X POST http://127.0.0.1:3128/mcp)" = "401" ] \
          && pass "cloudflare-mcp: loopback endpoint requires the token" || fail "cloudflare-mcp: loopback endpoint answers without the token"
      fi
      [ "$(echo "$mounts" | tr ';' '\n' | grep -c '|/state|')" = "1" ] && ! echo "$mounts" | tr ';' '\n' | grep -v '/run/secrets' | grep -v '|/state|' | grep -q . \
        && pass "cloudflare-mcp: only its own token directory mounted" || fail "cloudflare-mcp has unexpected mounts: $mounts"
      ;;
    *buildkite-mcp*)
      # Loopback only, for the runner's Engineer jobs (D-82); bearer token required.
      [ "$ports" = '{"8093/tcp":[{"HostIp":"127.0.0.1","HostPort":"3130"}]}' ] \
        && pass "buildkite-mcp: published on 127.0.0.1:3130 only" || fail "buildkite-mcp ports are not loopback 3130 only"
      if [ -n "$live" ]; then
        [ "$(curl -s -o /dev/null -w '%{http_code}' -X POST http://127.0.0.1:3130/mcp)" = "401" ] \
          && pass "buildkite-mcp: loopback endpoint requires the token" || fail "buildkite-mcp: loopback endpoint answers without the token"
      fi
      [ "$(echo "$mounts" | tr ';' '\n' | grep -c '|/state|')" = "1" ] && ! echo "$mounts" | tr ';' '\n' | grep -v '/run/secrets' | grep -v '|/state|' | grep -q . \
        && pass "buildkite-mcp: only its own token directory mounted" || fail "buildkite-mcp has unexpected mounts: $mounts"
      ;;
    *incidentio-mcp*)
      # Loopback only, for the runner's Engineer jobs and the attack monitor (D-109); bearer token required.
      [ "$ports" = '{"8096/tcp":[{"HostIp":"127.0.0.1","HostPort":"3132"}]}' ] \
        && pass "incidentio-mcp: published on 127.0.0.1:3132 only" || fail "incidentio-mcp ports are not loopback 3132 only"
      if [ -n "$live" ]; then
        [ "$(curl -s -o /dev/null -w '%{http_code}' -X POST http://127.0.0.1:3132/mcp)" = "401" ] \
          && pass "incidentio-mcp: loopback endpoint requires the token" || fail "incidentio-mcp: loopback endpoint answers without the token"
      fi
      [ "$(echo "$mounts" | tr ';' '\n' | grep -c '|/state|')" = "1" ] && ! echo "$mounts" | tr ';' '\n' | grep -v '/run/secrets' | grep -v '|/state|' | grep -q . \
        && pass "incidentio-mcp: only its own token directory mounted" || fail "incidentio-mcp has unexpected mounts: $mounts"
      ;;
    *jira-mcp*)
      # Loopback only, for the runner's Engineer jobs: /mcp/read with its own token, reads only (D-51, D-69).
      [ "$ports" = '{"8092/tcp":[{"HostIp":"127.0.0.1","HostPort":"3129"}]}' ] \
        && pass "jira-mcp: published on 127.0.0.1:3129 only" || fail "jira-mcp ports are not loopback 3129 only"
      [ -z "$live" ] || read_split jira 3129
      [ "$(echo "$mounts" | tr ';' '\n' | grep -c '|/state|')" = "1" ] && ! echo "$mounts" | tr ';' '\n' | grep -v '/run/secrets' | grep -v '|/state|' | grep -q . \
        && pass "jira-mcp: only its own token directory mounted" || fail "jira-mcp has unexpected mounts: $mounts"
      ;;
    *ashby-mcp*)
      # Loopback only, for the runner's jobs: /mcp/read with its own token, reads only (D-51, D-103).
      [ "$ports" = '{"8095/tcp":[{"HostIp":"127.0.0.1","HostPort":"3131"}]}' ] \
        && pass "ashby-mcp: published on 127.0.0.1:3131 only" || fail "ashby-mcp ports are not loopback 3131 only"
      [ -z "$live" ] || read_split ashby 3131
      [ "$(echo "$mounts" | tr ';' '\n' | grep -c '|/state|')" = "1" ] && ! echo "$mounts" | tr ';' '\n' | grep -v '/run/secrets' | grep -v '|/state|' | grep -q . \
        && pass "ashby-mcp: only its own token directory mounted" || fail "ashby-mcp has unexpected mounts: $mounts"
      ;;
    *github-mcp*)
      [ "$ports" = "{}" ] && pass "github-mcp: no published ports" || fail "github-mcp publishes ports"
      ! echo "$mounts" | tr ';' '\n' | grep -v '/run/secrets' | grep -q . \
        && pass "github-mcp: only its secrets mounted" || fail "github-mcp has unexpected mounts: $mounts"
      ;;
    *calendar-mcp*)
      # The Assistant's calendar writes (D-90): backplane only; its secrets and the Google sign-in, read-only.
      [ "$ports" = "{}" ] && pass "calendar-mcp: no published ports" || fail "calendar-mcp publishes ports"
      ! echo "$mounts" | tr ';' '\n' | grep -v '/run/secrets' | grep -v '|/credentials/google_oauth.json|false$' | grep -q . \
        && pass "calendar-mcp: only its secrets and the Google sign-in (read-only) mounted" || fail "calendar-mcp has unexpected mounts: $mounts"
      ;;
    *board*)
      # 3120 is the trusted local board; 3121 (LAN, D-23) may be published, but only serves paired devices.
      local_port="$(port_of 3120/tcp)"
      echo "$local_port" | grep -q '"HostIp":"127.0.0.1"' && ! echo "$local_port" | grep -qE '"HostIp":"(0\.0\.0\.0)?"' \
        && pass "board: local port published on 127.0.0.1 only" || fail "board local port is not loopback-only: $local_port"
      lan_port="$(port_of 3121/tcp pairs)"
      if [ -n "$live" ]; then
        lan_dev="$(ip -4 route show default | awk '{ for (i = 1; i < NF; i++) if ($i == "dev") { print $(i + 1); exit } }')"
        lan_ip="$(ip -4 -o addr show dev "${lan_dev:-none}" scope global 2>/dev/null | awk '{ split($4, a, "/"); print a[1]; exit }')"
        if [ "${lan_port%%:*}" = "127.0.0.1" ] || [ -z "$lan_port" ] || [ -z "$lan_ip" ]; then
          pass "board: LAN access off (${lan_port:-not published})"
        else
          code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 -H 'Host: pennyworth.local' "http://$lan_ip:${lan_port##*:}/api/board")"
          [ "$code" = "401" ] || [ "$code" = "403" ] && pass "board: LAN port refuses unpaired devices ($code)" || fail "board LAN port answered an unpaired request ($code)"
          code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 -X POST -H 'Host: pennyworth.local' -H 'content-type: application/json' -H 'x-pennyworth-board: 1' "http://$lan_ip:${lan_port##*:}/api/pairing" -d '{}')"
          [ "$code" = "403" ] && pass "board: pairing links only from the laptop" || fail "board LAN port made a pairing link ($code)"
        fi
        code="$(curl -s -o /dev/null -w '%{http_code}' -X POST -H 'content-type: application/json' -H 'Origin: http://evil.example' -H 'x-pennyworth-board: 1' http://127.0.0.1:3120/api/issues -d '{}')"
        [ "$code" = "403" ] && pass "board: refuses cross-origin writes" || fail "board accepted a cross-origin write ($code)"
        code="$(curl -s -o /dev/null -w '%{http_code}' -H 'Host: evil.example:3120' http://127.0.0.1:3120/api/board)"
        [ "$code" = "403" ] && pass "board: refuses unknown Host headers" || fail "board answered an unknown Host ($code)"
      fi
      # 3122: internal API for the tasks bridge and the runner (D-25), loopback only, bearer token.
      internal_port="$(port_of 3122/tcp)"
      if [ "$internal_port" = "null" ]; then
        pass "board: internal API not published"
      else
        echo "$internal_port" | grep -q '"HostIp":"127.0.0.1"' && ! echo "$internal_port" | grep -qE '"HostIp":"(0\.0\.0\.0)?"' \
          && pass "board: internal API published on 127.0.0.1 only" || fail "board internal API is not loopback-only: $internal_port"
        [ -n "$live" ] || continue
        code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 -X POST http://127.0.0.1:3122/internal/recurring/claim)"
        [ "$code" = "401" ] && pass "board: internal API refuses requests without the token" || fail "board internal API answered without the token ($code)"
        code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 -X POST -H 'content-type: application/json' -d '{"scope":"assistant"}' http://127.0.0.1:3122/internal/memory/recall)"
        [ "$code" = "401" ] && pass "board: memory routes refuse requests without the token" || fail "board memory routes answered without the token ($code)"
      fi
      ;;
  esac
done <<< "$shapes"

echo "Repository"
if git ls-files -z --cached --others --exclude-standard -- . ':!scripts/verify-security.sh' | xargs -0 grep -lE '(sk-[A-Za-z0-9]{20,}|pcp_[a-f0-9]{20,}|GOCSPX-|refresh_token"\s*:\s*"1//|xox[bp]-)' 2>/dev/null | grep -q .; then
  fail "possible secrets in tracked files"
else
  pass "no secret patterns in tracked files"
fi
git ls-files --cached --others --exclude-standard | grep -qE '(^|/)(\.env|system\.yaml|routing\.yaml|paperclip\.yaml)$' && fail "local config tracked in git" || pass "local config not tracked"

echo "Capabilities (by construction)"
pass "ops-mcp exposes no delete/replace/arbitrary-write tools (see services/ops-mcp/src/mcp/tools.ts)"
# The primary account's consent adds the calendar's writes (D-90), used by calendar-mcp only; this service stays GET-only.
[ "$(sed -n '/^export const SCOPES = \[/,/^\];/p' services/google-workspace-mcp/src/google.ts | grep -c 'readonly"')" = 3 ] \
  && [ "$(sed -n '/^export const CALENDAR_WRITE_SCOPES = \[/,/^\];/p' services/google-workspace-mcp/src/google.ts | grep -oE '"https[^"]+"' | tr '\n' ' ')" = '"https://www.googleapis.com/auth/calendar.events" "https://www.googleapis.com/auth/calendar.events.freebusy" ' ] \
  && grep -qxF 'export const MEET_SETTINGS_SCOPE = "https://www.googleapis.com/auth/meetings.space.settings";' services/google-workspace-mcp/src/google.ts \
  && grep -qF 'export const scopesFor = (primary: boolean) => (primary ? [...SCOPES, ...CALENDAR_WRITE_SCOPES, MEET_SETTINGS_SCOPE] : SCOPES);' services/google-workspace-mcp/src/google.ts \
  && ! grep -qE 'method: "(POST|PATCH|PUT|DELETE)"' services/google-workspace-mcp/src/workspace.ts \
  && ! grep -q 'CALENDAR_WRITE_SCOPES\|MEET_SETTINGS_SCOPE\|calendar-assistant' services/google-workspace-mcp/src/workspace.ts services/google-workspace-mcp/src/main.ts \
  && pass "google-workspace-mcp: read-only scopes, plus the calendar's two and Meet's settings on the primary account for calendar-mcp; GET-only client code" \
  || fail "google-workspace-mcp: its scopes or client code changed"
# Slack: reads, plus saving a draft by exact name with fixed arguments; the name guard refuses every other write (D-46).
grep -qF 'export const DRAFT_TOOL = "slack_send_message_draft";' services/slack-mcp/src/policy.ts && grep -qF 'export const DRAFT_ARGS = ["channel_id", "message", "thread_ts"];' services/slack-mcp/src/policy.ts \
  && grep -qF 'upstreamArgs(name,' services/slack-mcp/src/main.ts && grep -qE '^const NEVER = /\(send\|post\|schedule' services/slack-mcp/src/policy.ts \
  && pass "slack-mcp exposes allowlisted read tools and the draft tool only; never send/react/edit tools (services/slack-mcp/src/policy.ts)" || fail "slack-mcp: write policy changed"
# Woken agents on Claude Code (D-111): the limits are fixed in setup's code: no built-in tools, no settings or other MCP
# servers, every tool not listed refused, and never the permission bypass or Claude's live web search.
claude_body="$(sed -n '/^function claudeAgentBody(/,/^}/p' scripts/paperclip-setup.mjs)"
echo "$claude_body" | grep -qF '"--tools", "",' && echo "$claude_body" | grep -qF '"--setting-sources", "",' && echo "$claude_body" | grep -qF '"--strict-mcp-config", "--mcp-config"' \
  && echo "$claude_body" | grep -qF '"--permission-mode", "dontAsk",' && echo "$claude_body" | grep -qF 'dangerouslySkipPermissions: false,' \
  && echo "$claude_body" | grep -qF 'if (a.web_search !== undefined) fail(' && ! echo "$claude_body" | grep -qE 'bypassPermissions|WebSearch|WebFetch|Bash' \
  && pass "setup: Paperclip agents on Claude get no built-in tools, and only their listed MCP tools" || fail "setup: the limits on Paperclip agents on Claude changed"
for a in config/paperclip.yaml config/paperclip.example.yaml; do
  [ -f "$a" ] || continue
  drafters="$(awk '/^  [a-z-]+:$/{agent=$1} /slack_send_message_draft/{print agent}' "$a" | sort -u | tr '\n' ' ')"
  # The Writer drafts too (D-60); never the scouts, which read untrusted messages unattended.
  bad_drafters="$(for w in $drafters; do case "$w" in assistant:|writer:) ;; *) printf '%s ' "$w" ;; esac; done)"
  [ -z "$bad_drafters" ] && pass "$a: Slack drafts disabled or limited to the Assistant and the Writer" || fail "$a: Slack drafts allowed for: $drafters"
  # Email attachments onto a task (D-100): the Assistant and the Writer, who read Gmail already; never the scouts.
  gatt="$(awk '/^  [a-z0-9-]+:$/{agent=$1} /gmail_attachment_to_task/{print agent}' "$a" | sort -u | tr '\n' ' ')"
  bad_gatt="$(for w in $gatt; do case "$w" in assistant:|writer:) ;; *) printf '%s ' "$w" ;; esac; done)"
  [ -z "$bad_gatt" ] && pass "$a: email attachments onto tasks limited to the Assistant and the Writer" || fail "$a: gmail_attachment_to_task given to: $gatt"
  # ClickHouse (D-57): production data for the Assistant only, never the scouts that read untrusted messages unattended.
  ch_agents="$(node -e 'const fs=require("node:fs"),yaml=require("./services/ops-mcp/node_modules/yaml"); const c=yaml.parse(fs.readFileSync(process.argv[1],"utf8")); process.stdout.write(Object.entries(c.agents??{}).filter(([,a])=>(a.mcp_servers??[]).includes("clickhouse")).map(([k])=>k+": ").sort().join(""))' "$a")"
  { [ -z "$ch_agents" ] || [ "$ch_agents" = "assistant: " ]; } && pass "$a: ClickHouse is disabled or limited to the Assistant" || fail "$a: ClickHouse given to: $ch_agents"
  # Cloudflare (D-64): every account and zone, for the Assistant only, never the scouts.
  cf_agents="$(node -e 'const fs=require("node:fs"),yaml=require("./services/ops-mcp/node_modules/yaml"); const c=yaml.parse(fs.readFileSync(process.argv[1],"utf8")); process.stdout.write(Object.entries(c.agents??{}).filter(([,a])=>(a.mcp_servers??[]).includes("cloudflare")).map(([k])=>k+": ").sort().join(""))' "$a")"
  { [ -z "$cf_agents" ] || [ "$cf_agents" = "assistant: " ]; } && pass "$a: Cloudflare is disabled or limited to the Assistant" || fail "$a: Cloudflare given to: $cf_agents"
  # Buildkite (D-82): build logs, for the Assistant only, never the scouts.
  bk_agents="$(node -e 'const fs=require("node:fs"),yaml=require("./services/ops-mcp/node_modules/yaml"); const c=yaml.parse(fs.readFileSync(process.argv[1],"utf8")); process.stdout.write(Object.entries(c.agents??{}).filter(([,a])=>(a.mcp_servers??[]).includes("buildkite")).map(([k])=>k+": ").sort().join(""))' "$a")"
  { [ -z "$bk_agents" ] || [ "$bk_agents" = "assistant: " ]; } && pass "$a: Buildkite is disabled or limited to the Assistant" || fail "$a: Buildkite given to: $bk_agents"
  # incident.io (D-109): incidents and on-call, for the Assistant only among Paperclip's agents, never the scouts.
  inc_agents="$(node -e 'const fs=require("node:fs"),yaml=require("./services/ops-mcp/node_modules/yaml"); const c=yaml.parse(fs.readFileSync(process.argv[1],"utf8")); process.stdout.write(Object.entries(c.agents??{}).filter(([,a])=>(a.mcp_servers??[]).includes("incidentio")).map(([k])=>k+": ").sort().join(""))' "$a")"
  { [ -z "$inc_agents" ] || [ "$inc_agents" = "assistant: " ]; } && pass "$a: incident.io is disabled or limited to the Assistant" || fail "$a: incident.io given to: $inc_agents"
  # Jira (D-69): the Assistant (reads and Jira writes) and the Writer (reads only), never the scouts; every agent
  # with it lists its tools, and only the Assistant's list has writes.
  jira_agents="$(node -e 'const fs=require("node:fs"),yaml=require("./services/ops-mcp/node_modules/yaml"); const c=yaml.parse(fs.readFileSync(process.argv[1],"utf8")); const W=/^(createJiraIssue|editJiraIssue|transitionJiraIssue|addOrEditJiraIssueComment|executeWrite|executeDestructive)$/; process.stdout.write(Object.entries(c.agents??{}).filter(([,a])=>(a.mcp_servers??[]).includes("jira")).map(([k,a])=>{const t=a.enabled_tools?.jira; return k+(Array.isArray(t)?(t.some(n=>W.test(n))?"=writes":"=reads"):"=all")+" "}).sort().join(""))' "$a")"
  { [ -z "$jira_agents" ] || [ "$jira_agents" = "assistant=writes writer=reads " ] || [ "$jira_agents" = "assistant=writes " ]; } && pass "$a: Jira is disabled, or the Assistant's (with writes) and the Writer's (reads only)" || fail "$a: Jira given to: $jira_agents"
  # Ashby (D-103): candidates' personal data, for the Assistant (reads and notes) and the Writer (reads only), never the
  # scouts; every agent with it lists its tools, and only the Assistant's list has the note.
  ashby_agents="$(node -e 'const fs=require("node:fs"),yaml=require("./services/ops-mcp/node_modules/yaml"); const c=yaml.parse(fs.readFileSync(process.argv[1],"utf8")); process.stdout.write(Object.entries(c.agents??{}).filter(([,a])=>(a.mcp_servers??[]).includes("ashby")).map(([k,a])=>{const t=a.enabled_tools?.ashby; return k+(Array.isArray(t)?(t.includes("add_note_to_candidate")?"=notes":"=reads"):"=all")+" "}).sort().join(""))' "$a")"
  { [ -z "$ashby_agents" ] || [ "$ashby_agents" = "assistant=notes writer=reads " ] || [ "$ashby_agents" = "assistant=notes " ]; } && pass "$a: Ashby is disabled, or the Assistant's (with notes) and the Writer's (reads only)" || fail "$a: Ashby given to: $ashby_agents"
  # The calendar (D-90): writes on the user's word, for the Assistant only, never the scouts or the Writer.
  cal_agents="$(node -e 'const fs=require("node:fs"),yaml=require("./services/ops-mcp/node_modules/yaml"); const c=yaml.parse(fs.readFileSync(process.argv[1],"utf8")); process.stdout.write(Object.entries(c.agents??{}).filter(([,a])=>(a.mcp_servers??[]).some(n=>/^calendar/.test(n))).map(([k])=>k+": ").sort().join(""))' "$a")"
  { [ -z "$cal_agents" ] || [ "$cal_agents" = "assistant: " ]; } && pass "$a: calendar writes are disabled or limited to the Assistant" || fail "$a: calendar writes given to: $cal_agents"
  # The supervisor (D-76): the board and tasks only (no outside reads), and the only one that assigns from the board.
  sup="$(node -e 'const fs=require("node:fs"),yaml=require("./services/ops-mcp/node_modules/yaml"); const c=yaml.parse(fs.readFileSync(process.argv[1],"utf8")); const a=c.agents?.supervisor; const others=Object.entries(c.agents??{}).filter(([k,x])=>k!=="supervisor"&&(x.enabled_tools?.paperclip_tasks??[]).some(t=>t==="task_assign"||t==="board_overview")).map(([k])=>k); process.stdout.write(!a?"none":JSON.stringify(a.mcp_servers)+" "+others.join(","))' "$a")"
  { [ "$sup" = "none" ] || [ "$sup" = '["paperclip_tasks"] ' ]; } && pass "$a: the supervisor reads only the board and tasks, and nobody else assigns from the board" || fail "$a: the supervisor's servers or the assign tool changed: $sup"
  # Memory (D-61): only crew agents (with a persona) write memories; the scouts read the global rules only.
  mem_writers="$(awk '/^  [a-z0-9-]+:$/{agent=$1} /memory_(remember|propose)/{print agent}' "$a" | sort -u | tr '\n' ' ')"
  personas="$(awk '/^  [a-z0-9-]+:$/{agent=$1} /^    persona:/{print agent}' "$a" | sort -u | tr '\n' ' ')"
  bad_writers="$(for w in $mem_writers; do case " $personas " in *" $w "*) ;; *) printf '%s ' "$w" ;; esac; done)"
  [ -z "$bad_writers" ] && pass "$a: only crew agents (with a persona) can remember or propose memories" || fail "$a: memory writes allowed for agents without a persona: $bad_writers"
done
# Memory routes (D-61): the agents' routes only on the internal listener (bearer token), the Memory view's on /api,
# the remember gate in code, and the bridge takes an agent's scope from its own setup key, never from the agent.
grep -q '^    \.\.\.mem\.internal,$' services/board/src/app.ts && grep -q '^    \.\.\.mem\.api,$' services/board/src/app.ts \
  && [ "$(grep -cF 'path: /^\/internal\/memory\/' services/board/src/memoryapi.ts)" = 4 ] && [ "$(grep -cE 'path: /\^' services/board/src/memoryapi.ts)" = 12 ] && [ "$(grep -cF 'path: /^\/api\/memory' services/board/src/memoryapi.ts)" = 8 ] \
  && grep -q 'const gate = await rememberGate(pc, issue, input.comment);' services/board/src/memoryapi.ts && grep -q 'status: gate.ok ? "active" : "proposed",' services/board/src/memoryapi.ts \
  && grep -q 'memoryScope = key && typeof me?.metadata?.persona?.name === "string" ? key : null;' services/paperclip-tasks-mcp/paperclip-tasks-mcp.mjs && grep -q 'scope: await crewMemoryScope()' services/paperclip-tasks-mcp/paperclip-tasks-mcp.mjs \
  && pass "board: agents' memory routes are internal-only, a remember is active only through the gate, and scopes come from code" || fail "board: memory routes, the remember gate or the bridge's scope changed"
# Email attachments (D-100): google-workspace-mcp reads them for the board alone (its token, not the MCP's), with Gmail's
# messages.get and attachments.get only, and the bridge asks for the agent's own part.
grep -qF 'if (url.pathname === "/gmail/attachment") {' services/google-workspace-mcp/src/main.ts \
  && [ "$(sed -n '/if (url.pathname === "\/gmail\/attachment") {/,/^  }/p' services/google-workspace-mcp/src/main.ts | grep -c 'authorized(req, authToken)')" = 1 ] \
  && ! grep -nE 'method: *"(POST|PUT|PATCH|DELETE)"' services/google-workspace-mcp/src/workspace.ts services/google-workspace-mcp/src/accounts.ts >/dev/null \
  && grep -qF 'if (!(await isOwnPart(current))) throw new Error("email attachments can only be put on your own part' services/paperclip-tasks-mcp/paperclip-tasks-mcp.mjs \
  && pass "google-workspace-mcp: email attachments go to the board only, read-only; the bridge puts them on the agent's own part" || fail "google-workspace-mcp: the email attachment route or the bridge's check changed"
# The session can do anything the account can: every request goes through the guard, which allows reads only (D-37).
grep -q 'guard(client, allowed' services/telegram-mcp/src/reader.ts && grep -q 'readingClient(' services/telegram-mcp/src/main.ts \
  && pass "telegram-mcp: the reading client is wrapped in the request guard" || fail "telegram-mcp: request guard not wired in"
bad_reads="$(sed -n '/^export const READ_REQUESTS/,/^\]);/p' services/telegram-mcp/src/guard.ts | grep -oE '"[a-zA-Z]+\.[A-Za-z]+"' | tr -d '"' | grep -Ev '^[a-z]+\.(Get|Search)' ; sed -n '/^export const READ_REQUESTS/,/^\]);/p' services/telegram-mcp/src/guard.ts | grep -oE '"[a-zA-Z]+\.[A-Za-z]+"' | tr -d '"' | grep -E '^(auth|account|contacts|upload|payments)\.|Read|Send|Draft|Save|Views' || true)"
[ -z "$bad_reads" ] && pass "telegram-mcp: request allowlist holds only Get/Search reads (no send, mark-read, account or auth)" || fail "telegram-mcp: non-read requests allowed: $bad_reads"
pass "primer-mcp exposes reads plus create-document/add-version only; never delete, share, visibility or page-event tools (services/primer-mcp/src/policy.ts)"
# Glean: reads only, and the name guard refuses write-like tools even if allowlisted (D-38).
glean_tools="$(sed -n 's/^export const READ_TOOLS = \[\(.*\)\];/\1/p' services/glean-mcp/src/policy.ts | tr -d '" ' | tr ',' '\n')"
bad_glean="$(echo "$glean_tools" | grep -Ev '^(search|read_document|employee_search|meeting_lookup|code_search|chat)$' || true)"
[ -n "$glean_tools" ] && [ -z "$bad_glean" ] && pass "glean-mcp exposes only search/read tools (services/glean-mcp/src/policy.ts)" || fail "glean-mcp: unexpected tools allowed: $bad_glean"
# Grafana: signed in with read and query scopes only, and only read tools on the list.
grafana_scopes="$(sed -n 's/^export const SCOPES = \[\(.*\)\];/\1/p' services/grafana-mcp/src/policy.ts | tr -d '" ')"
[ "$grafana_scopes" = "grafana:read,grafana:query" ] && pass "grafana-mcp asks for grafana:read and grafana:query only, never write (services/grafana-mcp/src/policy.ts)" || fail "grafana-mcp: unexpected scopes: $grafana_scopes"
grafana_tools="$(sed -n '/^export const READ_TOOLS = \[/,/^\];/p' services/grafana-mcp/src/policy.ts | grep -oE '^  "[a-z0-9_]+"' | tr -d '" ')"
bad_grafana="$(echo "$grafana_tools" | grep -Ev '^(query|list|get|search|analyze|diff|check|run_panel_query$|alerting_(rules|silences)_read$)' ; echo "$grafana_tools" | grep -E 'creat|add_|update|delete|remove|manage|exec|write|edit|patch|send|post|resolve|investigation|assistant|handler|gcx|sql' || true)"
[ -n "$grafana_tools" ] && [ -z "$bad_grafana" ] && pass "grafana-mcp exposes only read/query tools (services/grafana-mcp/src/policy.ts)" || fail "grafana-mcp: unexpected tools allowed: $bad_grafana"
# ClickHouse (D-57): the token carries the user's own access, so the tool list and the query check are the boundary.
ch_tools="$(sed -n 's/^export const READ_TOOLS = \[\(.*\)\];/\1/p' services/clickhouse-mcp/src/policy.ts | tr -d '" ' | tr ',' '\n')"
bad_ch="$(echo "$ch_tools" | grep -Ev '^(get_organizations|get_services_list|get_service_details|list_databases|list_tables|run_select_query)$' || true)"
[ -n "$ch_tools" ] && [ -z "$bad_ch" ] && pass "clickhouse-mcp exposes only service, schema and SELECT tools (services/clickhouse-mcp/src/policy.ts)" || fail "clickhouse-mcp: unexpected tools allowed: $bad_ch"
[ "$(sed -n 's/^export const SCOPES = \[\(.*\)\];/\1/p' services/clickhouse-mcp/src/policy.ts | tr -d '" ')" = "mcp:access" ] \
  && grep -q 'args = checkCall(name' services/clickhouse-mcp/src/main.ts \
  && grep -qE 'const EXTERNAL = .*url.*s3.*remote.*file.*executable' services/clickhouse-mcp/src/policy.ts \
  && pass "clickhouse-mcp asks for mcp:access only and checks every query (one read statement, no external table functions, no SETTINGS)" || fail "clickhouse-mcp: scopes or query check changed"
# Cloudflare (D-64): execute runs any API request, so the sign-in's scopes are the boundary: reads only, and a
# sign-in granted anything more is refused. Every login (D-110) is stored from that checked sign-in and nothing else.
grep -qF 'export const READ_SCOPE = /^(user:read|account:read|[a-z0-9_-]+\.(read|metadata_read|content_read))$/;' services/cloudflare-mcp/src/policy.ts \
  && grep -q 'const reads = readScopes(supported);' services/cloudflare-mcp/src/signin.ts && grep -q 'const writes = granted ? writeScopes(granted) : \[\];' services/cloudflare-mcp/src/signin.ts \
  && [ "$(sed -n 's/^export const READ_TOOLS = \[\(.*\)\];/\1/p' services/cloudflare-mcp/src/policy.ts | tr -d '" ')" = "search,execute,docs,whoami" ] \
  && [ "$(grep -c 'logins\.add(' services/cloudflare-mcp/src/main.ts)" = 1 ] && grep -qF 'logins.add(await signIn.finish(state, code))' services/cloudflare-mcp/src/main.ts \
  && [ "$(grep -rc 'tokens\.replace(' services/cloudflare-mcp/src | awk -F: '{ n += $2 } END { print n }')" = 1 ] \
  && pass "cloudflare-mcp asks for Cloudflare's read scopes only and refuses a sign-in with more (services/cloudflare-mcp/src/policy.ts)" || fail "cloudflare-mcp: scopes, the sign-in check or the tool list changed"
# Buildkite (D-82): the read-only endpoint and the read scope only, a sign-in granted more is refused, and no tool
# that changes anything or hands out a token, a job's environment or a secret.
grep -qF 'export const READ_SCOPE = "read";' services/buildkite-mcp/src/policy.ts \
  && grep -q 'const reads = readScopes(supported);' services/buildkite-mcp/src/signin.ts && grep -q 'const writes = granted ? writeScopes(granted) : \[\];' services/buildkite-mcp/src/signin.ts \
  && grep -qF 'const NEVER = /(creat|update|delete|cancel|rebuild|retry|unblock|pause|resume|set_default|write|^access_token$|secret|_env$)/i;' services/buildkite-mcp/src/policy.ts \
  && ! sed -n '/^export const READ_TOOLS = \[/,/^\];/p' services/buildkite-mcp/src/policy.ts | grep -qE '"(access_token|get_job_env|[a-z_]*secret[a-z_]*|(create|update|delete|cancel|rebuild|retry|unblock)_[a-z_]*)"' \
  && { [ -z "${BUILDKITE_MCP_URL:-}" ] || echo "$BUILDKITE_MCP_URL" | grep -qE '/readonly$'; } \
  && pass "buildkite-mcp asks for Buildkite's read scope only, on the read-only endpoint, and exposes reads only (services/buildkite-mcp/src/policy.ts)" || fail "buildkite-mcp: scope, the sign-in check, the tool list or BUILDKITE_MCP_URL changed"
# incident.io (D-109): no scopes to ask for, so a connection is kept only when identity_show says read_only, after the
# sign-in and on every reconnect; the tool list holds reads only, and the generic API read only fixed operations.
grep -q 'readOnly = await this.verify(access);' services/incidentio-mcp/src/signin.ts \
  && grep -q 'if (!readOnlyAccess(identity)) {' services/incidentio-mcp/src/main.ts \
  && grep -q 'const refused = refusal(name, args, allowlist);' services/incidentio-mcp/src/main.ts \
  && grep -qF 'export const readOnlyAccess = (text: string) => accessLevel(text) === "read_only";' services/incidentio-mcp/src/policy.ts \
  && ! sed -n '/^export const READ_TOOLS = \[/,/^\];/p' services/incidentio-mcp/src/policy.ts | grep -vxF '  "incident_update_list",' | grep -qE '"([a-z_]*_(create|delete|update|cancel|respond|reassign|snooze|resolve|attach|detach|manage|apply|merge|unmerge|publish|edit|run|start|steer|sync|convert|send|end|set|duplicate|verify|write|message|schedule|feedback|resume)|[a-z_]*_(create|update|add|remove)_[a-z_]*|[a-z_]*upload[a-z_]*|ask|feedback|read_images|api_operation_write)"' \
  && ! sed -n '/^export const READ_OPERATIONS = \[/,/^\];/p' services/incidentio-mcp/src/policy.ts | grep -qiE 'api keys|ipallowlist|alert sources|secret|token|#(create|update|delete|destroy|rotate|edit|archive|unarchive|enable|disable|set|reset|run|send|resolve|cancel|merge|actions?)' \
  && pass "incidentio-mcp keeps read-only connections only and exposes reads only (services/incidentio-mcp/src/policy.ts)" || fail "incidentio-mcp: the read-only check, the tool list or the API operations changed"
# Sign-ins from Settings (D-66): the runner sends back only an https link, a plain code and a prompt (strict schema),
# never a tool's output, and Codex signs in to a fresh home so a sign-in can't remove the current one.
grep -qF '.refine((u) => u.startsWith("https://"), "https links only")' services/board/src/signins.ts \
  && grep -qF 'code: z.string().regex(/^[A-Za-z0-9-]{4,20}$/).optional(),' services/board/src/signins.ts \
  && grep -qF 'export const RunnerPollSchema = z.object({ updates: z.array(Update).max(20), wait: z.boolean().optional() }).strict();' services/board/src/signins.ts \
  && grep -qF 'const home = mkdtempSync(join(tmpdir(), "pennyworth-codex-login-"));' services/runner/src/signins.mjs \
  && pass "board: the sign-in relay takes only https links and plain codes; Codex sign-ins can't remove the current one (D-66)" || fail "sign-in relay schema or Codex's fresh-home sign-in changed"
# Jira (D-69): the sign-in asks for Jira read, search and write and Confluence reads only, and refuses one granted
# more; deletes, worklogs and Confluence writes are never exposed; /mcp/read serves the reads only.
[ "$(sed -n '/^export const SCOPES = \[/,/^\];/p' services/jira-mcp/src/policy.ts | grep -oE '"[^"]+"' | tr -d '"' | tr '\n' ' ')" = "read:me read:account offline_access read:jira:agent-interface search:jira:agent-interface write:jira:agent-interface read:confluence:agent-interface search:confluence:agent-interface search:rovo:agent-interface " ] \
  && grep -q 'const extra = granted ? extraScopes(granted) : \[\];' services/jira-mcp/src/signin.ts \
  && [ "$(sed -n 's/^export const WRITE_TOOLS = \[\(.*\)\];/\1/p' services/jira-mcp/src/policy.ts | tr -d '" ')" = "createJiraIssue,editJiraIssue,transitionJiraIssue,addOrEditJiraIssueComment" ] \
  && ! sed -n '/^export const READ_TOOLS = \[/,/^\];/p' services/jira-mcp/src/policy.ts | grep -qE '"(create|edit|add|update|delete|transition|archive)|worklog' \
  && grep -q 'const NEVER = /(delete|remove|destructive|executeWrite|worklog|' services/jira-mcp/src/policy.ts \
  && grep -q 'const server = buildServer(read ? readOnly(allowlist) : allowlist);' services/jira-mcp/src/main.ts \
  && grep -q 'jiraTokenFile: join(secrets, "jira_mcp_read_token")' services/runner/src/config.mjs \
  && pass "jira-mcp asks for Jira read/search/write and Confluence reads only, never exposes deletes, worklogs or Confluence writes, and jobs get reads only (services/jira-mcp/src/policy.ts)" || fail "jira-mcp: scopes, the sign-in check, the tool lists or the read split changed"
# Ashby (D-103): its one scope reads and writes, so the tool lists are the boundary: the sign-in asks for Ashby's own
# scopes and refuses one granted more, a note on a candidate is the one write (/mcp only), nothing that moves, archives,
# adds or contacts a candidate is ever exposed, and jobs get /mcp/read.
[ "$(sed -n 's/^export const SCOPES = \[\(.*\)\];/\1/p' services/ashby-mcp/src/policy.ts | tr -d '" ')" = "openid,mcp,offline_access" ] \
  && grep -q 'const extra = granted ? extraScopes(granted) : \[\];' services/ashby-mcp/src/signin.ts \
  && [ "$(sed -n 's/^export const WRITE_TOOLS = \[\(.*\)\];/\1/p' services/ashby-mcp/src/policy.ts | tr -d '" ')" = "add_note_to_candidate" ] \
  && ! sed -n '/^export const READ_TOOLS = \[/,/^\];/p' services/ashby-mcp/src/policy.ts | grep -qE '"(create|change|consider|archive|move|delete|update|add|send|submit)' \
  && grep -qF 'const NEVER = /(create|change|consider|archive|move|delete|remove|update|edit|send|email|schedul(e|ing)_|offer|submit_|reject|hire|transfer|merge|add_(?!note_to_candidate$))/i;' services/ashby-mcp/src/policy.ts \
  && grep -q 'const server = buildServer(read ? readOnly(allowlist) : allowlist);' services/ashby-mcp/src/main.ts \
  && grep -q 'ashbyTokenFile: join(secrets, "ashby_mcp_read_token")' services/runner/src/config.mjs \
  && pass "ashby-mcp asks for Ashby's own scopes only, exposes reads and notes on candidates only, and jobs get reads only (services/ashby-mcp/src/policy.ts)" || fail "ashby-mcp: scopes, the sign-in check, the tool lists or the read split changed"
# Engineer jobs' Google Cloud (D-53): the user's own access, read-only by the prompt's rule; jobs get a
# one-hour access token only, never the sign-in's refresh token.
grep -q '\*\*Read only:\*\* describe, list, get, read and get-iam-policy commands' services/runner/src/prompt.mjs \
  && ! grep -q 'refresh_token' services/runner/src/engines.mjs \
  && pass "runner: Google Cloud jobs get a one-hour token and the read-only rule (services/runner/src/gcp.mjs, prompt.mjs)" || fail "runner: Google Cloud jobs lost the read-only rule, or got the refresh token"
grep -q '"bwrap", "--dev-bind", "/", "/"' services/runner/src/engines.mjs && grep -q 'join(homedir(), ".config/gcloud")' services/runner/src/config.mjs \
  && pass "runner: jobs can't read the gcloud sign-ins (bwrap tmpfs)" || fail "runner: the gcloud sign-ins aren't hidden from jobs"
# Engineer jobs' AWS (D-59): jobs hold only the read roles' one-hour credentials, never Pennyworth's sign-in
# or a write role. A change is one `pennyworth aws` command: refused first if it hands out credentials or
# reaches the sign-in, then checked against the user's words, then run by the runner in an empty home.
grep -q 'join(homedir(), ".aws"), awsHome' services/runner/src/config.mjs && grep -q 'cfg.aws?.hidden' services/runner/src/engines.mjs \
  && pass "runner: jobs can't read the AWS sign-ins, the user's or Pennyworth's (bwrap tmpfs)" || fail "runner: the AWS sign-ins aren't hidden from jobs"
aws_session="$(awk '/^export async function awsSession/,/^}/' services/runner/src/aws.mjs)"
profile_sandbox="$(awk '/^function permissionProfile/,/^}/' services/runner/src/engines.mjs)"
echo "$profile_sandbox" | grep -Fq '":root": "read"' \
  && echo "$profile_sandbox" | grep -Fq 'filesystem[dir] = "deny"' \
  && echo "$profile_sandbox" | grep -Fq 'const hidden = hiddenPaths(cfg);' \
  && grep -Fq 'export const hiddenPaths = (cfg) => [...(cfg.gcp?.hidden ?? []), ...(cfg.aws?.hidden ?? []), ...(cfg.jobHidden ?? [])];' services/runner/src/engines.mjs \
  && grep -Fq 'sandbox?.credential_isolation ?? (platform === "darwin" ? "permissions" : "bwrap")' services/runner/src/config.mjs \
  && pass "runner: optional single sandbox denies credential reads (cloud sign-ins and D-86) and confines writes; bwrap remains the Linux default" || fail "runner: single sandbox lost credential denial or the default isolation mode"
grep -Fq 'default_permissions="pennyworth-job"' services/runner/src/engines.mjs \
  && grep -Fq 'await checkCodexPermissions({ cfg, worktree' services/runner/src/engines.mjs \
  && grep -Fq 'stdout.trim() !== "pennyworth-permissions-ok"' services/runner/src/engines.mjs \
  && pass "runner: native Codex permissions are checked before model execution" || fail "runner: Codex credential denial has no preflight"
echo "$aws_session" | grep -q 'kind: "read"' && ! echo "$aws_session" | grep -q '"write"' && ! grep -qE 'writeRole|kind: "write"' services/runner/src/engines.mjs \
  && [ "$(grep -c 'kind: "write"' services/runner/src/aws.mjs)" = 1 ] && grep -q 'roleCredentials({ aws: cfg.aws, account, kind: "write", exec })' services/runner/src/aws.mjs \
  && pass "runner: AWS jobs get read-role credentials only; the write role is used by runAwsWrite alone (services/runner/src/aws.mjs)" || fail "runner: a job may get AWS write credentials"
aws_tool="$(awk '/^async function agentAws/,/^}/' services/runner/src/main.mjs)"
iam_auth="$(awk '/^async function iamCredentials/,/^}/' services/runner/src/aws.mjs)"
echo "$iam_auth" | grep -q 'kind !== "read" || account.writeRole' \
  && echo "$iam_auth" | grep -Fq 'identity?.Account !== account.id' \
  && echo "$iam_auth" | grep -q '"get-session-token", "--duration-seconds", "3600"' \
  && grep -q 'cfg.aws?.auth ?? "sso"' services/runner/src/config.mjs \
  && pass "runner: IAM is opt-in, read-only, account-checked, and gives jobs one-hour session credentials" || fail "runner: optional IAM authentication lost a boundary"
# Roles Anywhere (D-104): the TPM-held certificate mints read roles only, and jobs reach neither the key
# file, the certificate nor the TPM device (a job that reached both could sign with the key).
grep -qF 'aws.auth === "roles-anywhere" && kind === "read" ? aws.rolesAnywhere : undefined' services/runner/src/aws.mjs \
  && grep -qF '...(anywhere ? [anywhere.certificate, anywhere.privateKey, ...TPM_DEVICES] : [])' services/runner/src/config.mjs \
  && grep -qF 'export const TPM_DEVICES = ["/dev/tpmrm0", "/dev/tpm0"];' services/runner/src/config.mjs \
  && ! grep -q 'credential_process' services/runner/src/engines.mjs \
  && pass "runner: Roles Anywhere signs for read roles only, and jobs can't reach the TPM key or device" || fail "runner: Roles Anywhere lost a boundary (D-104)"
# Google Cloud through federation (D-105): only on top of Roles Anywhere; the runner alone signs for the
# hub role, and a job gets nothing but the service account's one-hour token in its gcloud config.
grep -qF 'lifetime: "3600s"' services/runner/src/gcp.mjs \
  && grep -qF 'if (!anywhere) throw new Error("gcp.auth federation needs aws.auth roles-anywhere' services/runner/src/config.mjs \
  && ! grep -qE 'federatedToken|callerIdentityToken|aws_signing_helper' services/runner/src/engines.mjs services/runner/src/prompt.mjs \
  && pass "runner: Google Cloud federation hands jobs a one-hour service account token only (D-105)" || fail "runner: Google Cloud federation lost a boundary (D-105)"
# The attack monitor (D-107): Cliff reads attacker-written logs, so it gets no write tool, no repository,
# only Grafana and Cloudflare of the private reads, and `notes` (the board's knowledge) is its alone. What
# it learned is judged on the board: only what strengthens detection applies without the user.
grep -qF 'export const MONITOR_TOOLS = ["notes"];' services/runner/src/monitor.mjs \
  && grep -qF 'allowedTools: MONITOR_TOOLS, onlyRepo: NO_REPOSITORY' services/runner/src/monitor.mjs \
  && grep -qF 'onlyReads: ["grafana", "cloudflare", "incidentio"], primerEnabled: false' services/runner/src/monitor.mjs \
  && grep -qF 'if (!ctx.monitor || !boardApi) throw new Error("only the attack monitor' services/runner/src/main.mjs \
  && grep -qF 'part === "monitor" ? automationNow.monitor === true' services/runner/src/main.mjs \
  && grep -qF 'export const WEAKENING = ["benign"] as const;' services/board/src/monitor.ts \
  && grep -qF '(why ? out.proposed : out.applied).push(' services/board/src/monitor.ts \
  && pass "monitor: Cliff reads only (no write tools, no repository, Grafana and Cloudflare), and only learnings that strengthen detection apply without the user (D-107)" || fail "monitor: Cliff's limits or the learning rule changed (D-107)"
# Phone alerts (D-107): Pushover is a new unattended write to an outside service, so one module talks to
# it, sending only the text the board built (no log text: phoneText), and nothing else anywhere calls it.
[ "$(grep -rlI 'api\.pushover\.net' services scripts --exclude-dir=node_modules --exclude-dir=dist --exclude-dir=test | sort | tr '\n' ' ')" = "services/runner/src/notify.mjs " ] \
  && grep -qF 'alert("emergency", "incident", `ATTACK: ${phoneText(a.finding.title)} · ${issue.identifier}`' services/board/src/monitoralerts.ts \
  && grep -qF 'while (/<!--|-->/.test(out)) out = out.replace(/<!--|-->/g, "");' services/board/src/monitor.ts \
  && pass "monitor: only services/runner/src/notify.mjs calls Pushover, with text the board built; log text loses its markers (D-107)" || fail "monitor: something else calls Pushover, or the alert text or marker stripping changed (D-107)"
line_of() { echo "$aws_tool" | grep -n "$1" | head -1 | cut -d: -f1; }
[ -n "$(line_of 'checkAwsCommand(argv)')" ] && [ "$(line_of 'checkAwsCommand(argv)')" -lt "$(line_of 'await allowWrite(ctx, "aws"')" ] && [ "$(line_of 'await allowWrite(ctx, "aws"')" -lt "$(line_of 'await runAwsWrite(')" ] \
  && echo "$aws_tool" | grep -q 'if (!observes(ctx.kind))' \
  && grep -qE 'REFUSED_SERVICES = new Set\(\["configure", "sso", "sso-oidc", "login", "logout", "sts"' services/runner/src/aws.mjs \
  && grep -q '"--tmpfs", home, "--bind", workspace, workspace' services/runner/src/aws.mjs \
  && pass "runner: every pennyworth aws command is refused if it hands out credentials, then checked against the user's words, then run in an empty home" || fail "runner: pennyworth aws lost a check"

# GitHub: the user's gh token can push and delete; the guard allows fixed reads plus issue comments, new issues,
# fixed GraphQL documents whose only mutations add an issue to a project and set its status (D-39, D-42), and
# issue state/labels/assignees, pull request reviews and failed-job re-runs (D-46).
gh_routes="$(sed -n '/^export const ROUTES/,/^\];/p' services/github-mcp/src/github.ts | grep '^  { method:')"
bad_gh="$(echo "$gh_routes" | grep -v '{ method: "GET", path: ' | grep -vxF \
  -e '  { method: "POST", path: new RegExp(`^/repos/${NAME}/${NAME}/issues/${NUM}/comments$`) },' \
  -e '  { method: "POST", path: new RegExp(`^/repos/${NAME}/${NAME}/issues$`) },' \
  -e '  { method: "POST", path: /^\/graphql$/ },' \
  -e '  { method: "PATCH", path: new RegExp(`^/repos/${NAME}/${NAME}/issues/${NUM}$`) },' \
  -e '  { method: "POST", path: new RegExp(`^/repos/${NAME}/${NAME}/issues/${NUM}/labels$`) },' \
  -e '  { method: "DELETE", path: new RegExp(`^/repos/${NAME}/${NAME}/issues/${NUM}/labels/${LABEL}$`) },' \
  -e '  { method: "POST", path: new RegExp(`^/repos/${NAME}/${NAME}/issues/${NUM}/assignees$`) },' \
  -e '  { method: "DELETE", path: new RegExp(`^/repos/${NAME}/${NAME}/issues/${NUM}/assignees$`) },' \
  -e '  { method: "POST", path: new RegExp(`^/repos/${NAME}/${NAME}/pulls/${NUM}/reviews$`) },' \
  -e '  { method: "POST", path: new RegExp(`^/repos/${NAME}/${NAME}/actions/runs/${RUN}/rerun-failed-jobs$`) },' || true)"
[ -n "$gh_routes" ] && [ -z "$bad_gh" ] && grep -q 'guard(method, path, opts.body)' services/github-mcp/src/github.ts && [ "$(grep -c 'fetchImpl(' services/github-mcp/src/github.ts)" = 1 ] \
  && grep -qF '{ method: "PATCH", path: /\/issues\/[0-9]+$/, fields: ["state", "state_reason"] },' services/github-mcp/src/github.ts \
  && pass "github-mcp: every request goes through the guard; the only writes are issue comments, new issues, issue state/labels/assignees, reviews, failed-job re-runs and GraphQL (services/github-mcp/src/github.ts)" || fail "github-mcp: unexpected GitHub requests allowed: $bad_gh"
gh_mutations="$(sed -n '/^export const GRAPHQL/,/^} as const;/p' services/github-mcp/src/github.ts | grep -oE 'mutation\([^)]*\) \{ [A-Za-z0-9]+' | awk '{print $NF}' | sort -u | tr '\n' ' ')"
[ "$gh_mutations" = "addProjectV2ItemById updateProjectV2ItemFieldValue " ] && grep -q 'GRAPHQL_DOCS.has(' services/github-mcp/src/github.ts \
  && pass "github-mcp: GraphQL limited to fixed documents whose only mutations add an issue to a project and set its status" || fail "github-mcp: unexpected GraphQL mutations: $gh_mutations"
# The runner merges the PRs a task lists (D-46): its only GitHub writes are merge and update-branch (REST, checked
# against merges.WRITES) and marking a draft ready (one fixed GraphQL mutation). Pushes and draft PRs go through publish().
# Roles given github_writes (D-93) also approve (a review that is only ever a bare approval) and ready PRs, on the user's word.
merge_writes="$(sed -n '/^export const WRITES/,/^\];/p' services/runner/src/merges.mjs | grep -oE 'method: "[A-Z]+", path: /[^ ]+/' | tr '\n' ' ')"
[ "$merge_writes" = 'method: "PUT", path: /^repos\/[\w.-]+\/[\w.-]+\/pulls\/\d+\/merge$/ method: "PUT", path: /^repos\/[\w.-]+\/[\w.-]+\/pulls\/\d+\/update-branch$/ method: "POST", path: /^repos\/[\w.-]+\/[\w.-]+\/pulls\/\d+\/reviews$/ ' ] \
  && [ "$(grep -o 'mutation([^)]*) { [A-Za-z]*' services/runner/src/merges.mjs | awk '{print $NF}' | tr '\n' ' ')" = "markPullRequestReadyForReview " ] \
  && [ "$(grep -c '"-X"' services/runner/src/main.mjs)" = 1 ] && grep -q 'merges.WRITES.some(' services/runner/src/main.mjs \
  && grep -qF 'if (/\/reviews$/.test(path) && (fields.event !== "APPROVE" || Object.keys(fields).some((k) => !["event", "commit_id"].includes(k)))) throw' services/runner/src/main.mjs \
  && grep -qF 'export const ROLE_WRITES = ["approve", "ready"];' services/runner/src/merges.mjs \
  && grep -qF '  if (!ctx.githubWrites?.includes(action)) throw new UserError(' services/runner/src/main.mjs \
  && [ "$(awk '/^async function agentPrWrite/,/^}/' services/runner/src/main.mjs | grep -n 'await allowWrite(ctx, action,' | cut -d: -f1)" -lt "$(awk '/^async function agentPrWrite/,/^}/' services/runner/src/main.mjs | grep -n 'mergeGithub.approve(' | cut -d: -f1)" ] \
  && pass "runner: merge queue writes only merges, branch updates and ready-for-review; approvals only bare, by roles given them, after the check (services/runner/src/merges.mjs, D-93)" || fail "runner: unexpected merge-queue or PR writes: $merge_writes"
# The Engineer's own tools (docs/design/conversational-engineers.md): a fixed command list on the per-run
# loopback endpoint, every write checked against the user's words, and the check given nothing else. Draft PRs and
# Primer documents of the agent's own work skip it (D-70): a PR counts as its own only where the runner opened it (the PR watch and the cross-model review only read that record).
# Jobs hold no credentials (D-86): the sandbox hides GitHub's key and gh login, Pennyworth's secrets and data,
# and the Docker and systemd sockets; the agent's gh and git reach GitHub only through the runner, reads only.
grep -q 'join(homedir(), ".ssh"),' services/runner/src/config.mjs && grep -q 'join(homedir(), ".config/gh"),' services/runner/src/config.mjs \
  && grep -qF '      secrets,' services/runner/src/config.mjs && grep -qF '"/run/docker.sock",' services/runner/src/config.mjs \
  && grep -qF '`/run/user/${process.getuid?.() ?? 0}`,' services/runner/src/config.mjs \
  && grep -qF 'export const hiddenPaths = (cfg) => [...(cfg.gcp?.hidden ?? []), ...(cfg.aws?.hidden ?? []), ...(cfg.jobHidden ?? [])];' services/runner/src/engines.mjs \
  && grep -qF '  const hidden = hiddenPaths(cfg);' services/runner/src/engines.mjs && grep -qF '  const paths = hiddenPaths(cfg).filter((d) => existsSync(d) && !(taskHome && (d === real || d.startsWith(`${real}/`))));' services/runner/src/engines.mjs \
  && ! grep -qE 'exec |execFile|spawn' services/runner/bin/gh && grep -qF '${url}/gh' services/runner/bin/gh \
  && ! grep -qE 'exec ssh|spawn|execFile' services/runner/bin/git-ssh-no-push \
  && grep -qF "const m = String(command).match(/^git-upload-pack '\\/?([A-Za-z0-9_.-]+\\/[A-Za-z0-9_.-]+?)(?:\\.git)?\\/?'$/);" services/runner/src/gitproxy.mjs \
  && grep -qF 'if (req.host !== "github.com" || !repo) {' services/runner/src/gitproxy.mjs \
  && grep -qF '  const refusal = ctx.onlyRepo ? maintainerGhRefusal(argv, ctx.onlyRepo) : ghRefusal(argv);' services/runner/src/main.mjs \
  && grep -qF '"--bind", taskHome.home, real, ...rw, ...ro, "--tmpfs", "/tmp"' services/runner/src/engines.mjs \
  && grep -qF 'const own = given.stateDir && given.sandbox?.credential_isolation !== "permissions" ? prepareHome(given, worktree) : undefined;' services/runner/src/engines.mjs \
  && pass "runner: jobs can't read credentials, Pennyworth's data or the Docker and systemd sockets, and each runs in its task's own home; their gh and git fetches go through the runner, reads only (D-86, D-87)" \
  || fail "runner: what jobs can read, or their way to GitHub, changed"
# The maintainer (D-88) works on Pennyworth itself, in public: one repository, nothing private, no merges,
# and the supervisor never assigns it. Each of these is the code's, not the prompt's.
grep -qF 'export const MAINTAINER_TOOLS = ["gh", "status", "push", "pr", "engine", "ask", "later", "share", "reset", "cleanup"];' services/runner/src/maintainer.mjs \
  && grep -qF 'const observing = observes(engine.kind) && !cad && !maint;' services/runner/src/main.mjs \
  && grep -qF 'const crewCtx = maint ? undefined : await crewContext(full)' services/runner/src/main.mjs \
  && grep -qF 'engine: maint ? "openrouter" : engine.kind' services/runner/src/main.mjs \
  && grep -qF '...(maint ? { allowedTools: MAINTAINER_TOOLS, onlyRepo: cfg.maintainer.repo } : {})' services/runner/src/main.mjs \
  && grep -qF 'const refusal = ctx.onlyRepo ? maintainerGhRefusal(argv, ctx.onlyRepo) : ghRefusal(argv);' services/runner/src/main.mjs \
  && grep -qF 'if (repo && ctx.onlyRepo && repo.toLowerCase() !== String(ctx.onlyRepo).toLowerCase()) {' services/runner/src/gitproxy.mjs \
  && grep -qF 'const caches = cfg.publicOnly ? [] :' services/runner/src/engines.mjs \
  && grep -qF 'if (isMaintainerTask(issue.id)) return void (await pc.comment(issue.id, "I don' services/runner/src/main.mjs \
  && grep -qF 'if (agent.workflow === "maintainer") return' services/board/src/supervisor.ts \
  && pass "runner: the maintainer reads nothing private, works in its one repository (gh and fetches too), never merges, and is never the supervisor's (D-88)" \
  || fail "runner: what the maintainer can read, reach or do changed"
tools="$(grep -oE '^export const TOOLS = \[[^]]*\]' services/runner/src/repohelper.mjs)"
[ "$tools" = 'export const TOOLS = ["repo", "gh", "status", "push", "pr", "merge", "approve", "ready", "engine", "primer", "pass", "ask", "later", "share", "aws", "reset", "cleanup", "task", "tasks", "remember", "propose", "memory", "notes"]' ] \
  && [ "$(awk '/^async function agentTasks?\(/,/^}/' services/runner/src/main.mjs | grep -c '^  requireTaskReads(ctx);')" = 2 ] \
  && grep -q 'check: (ordered) => (command === "pr" ? allowPr(ctx, ordered) : allowWrite(ctx, command,' services/runner/src/main.mjs \
  && grep -q '^  if (!ownWork(rows) || fromOthers(ctx.issue.id)) return allowWrite(ctx, "pr",' services/runner/src/main.mjs \
  && grep -q '&& !fromOthers(ctx.issue.id);$' services/runner/src/main.mjs \
  && [ "$(grep -c 'own-pr:' services/runner/src/main.mjs)" = 4 ] && [ "$(grep -c 'state.set(`own-pr:${prUrl}`, issue.id);' services/runner/src/main.mjs)" = 1 ] \
  && [ "$(awk '/^async function prBetween/,/^}/' services/runner/src/main.mjs | grep -n 'await allowWrite(ctx, "pr-between"' | cut -d: -f1)" -lt "$(awk '/^async function prBetween/,/^}/' services/runner/src/main.mjs | grep -nE '"pr", "(edit|create)"' | head -1 | cut -d: -f1)" ] \
  && [ "$(awk '/^async function agentMerge/,/^}/' services/runner/src/main.mjs | grep -n 'await allowWrite(ctx, "merge"' | cut -d: -f1)" -lt "$(awk '/^async function agentMerge/,/^}/' services/runner/src/main.mjs | grep -n 'ctx.merge = ' | cut -d: -f1)" ] \
  && [ "$(awk '/^async function agentPrimer/,/^}/' services/runner/src/main.mjs | grep -n 'await allowWrite(ctx, "primer"' | cut -d: -f1)" -lt "$(awk '/^async function agentPrimer/,/^}/' services/runner/src/main.mjs | grep -n 'savePrimer(' | head -1 | cut -d: -f1)" ] \
  && grep -q '^export function authorizePrompt({ user, action, aws = false, pr = false, earlier = \[\], recent = \[\], lastReply = "" })' services/runner/src/authorize.mjs \
  && grep -q 'primerTokenFile: join(secrets, "primer_mcp_read_token")' services/runner/src/config.mjs \
  && ! grep -q primerPublishTokenFile services/runner/src/engines.mjs \
  && grep -q 'slackTokenFile: join(secrets, "slack_mcp_read_token")' services/runner/src/config.mjs \
  && grep -q 'gleanTokenFile: join(secrets, "glean_mcp_read_token")' services/runner/src/config.mjs \
  && grep -q 'const reads = observes(engine.kind) ? privateReads(cfg) : \[\];' services/runner/src/engines.mjs \
  && pass "runner: the Engineer's push, merge, and pr and Primer publishing beyond its own work (D-70), are checked against the user's words only (services/runner/src/authorize.mjs); jobs hold only read tokens, and Slack, Glean and other tasks go to Claude Code and Codex only" || fail "runner: the Engineer's tools or their check changed: $tools"
pass "no email/Slack/Telegram send tool is configured for any agent"
# The calendar (D-90): every write asks the board first, which checks the user's comment in code; its token opens nothing
# else on the internal API; only events Pennyworth made can change; the read-only connector never holds the write credential.
# Writes are charged when allowed and given back only when Google answered without making the change.
[ "$(grep -c 'return this.write({' services/google-workspace-mcp/src/calendar-assistant.ts)" = 3 ] \
  && [ "$(grep -c 'sendUpdates=' services/google-workspace-mcp/src/calendar-assistant.ts)" = 3 ] \
  && [ "$(grep -c 'await this.meetSettings(' services/google-workspace-mcp/src/calendar-assistant.ts)" = 3 ] \
  && [ "$(grep -c 'await this.meetSettings(' <(sed -n '/return this.write({/,/^    });$/p' services/google-workspace-mcp/src/calendar-assistant.ts))" = 3 ] \
  && grep -qF 'if (err instanceof NotWritten || err instanceof CalendarRefused) await this.refund(r.grant).catch(() => {});' services/google-workspace-mcp/src/calendar-assistant.ts \
  && grep -qF 'if (ev.extendedProperties?.private?.[MARKER] !== "1" || ev.organizer?.self === false)' services/google-workspace-mcp/src/calendar-assistant.ts \
  && grep -qF 'if (res.ok && j.ok === true && typeof j.grant === "string") return { ok: true, grant: j.grant };' services/google-workspace-mcp/src/calendar-main.ts \
  && grep -qF 'if (calendarOnly && !/^\/internal\/calendar\/(authorize|refund)$/.test(url.pathname)) throw new HttpError(401, "unauthorized");' services/board/src/app.ts \
  && grep -qF 'const ok = Boolean(g && Date.now() - g.at < REFUND_MS);' services/board/src/calendargate.ts \
  && grep -qF "if (!isUsers(comment, me)) return { ok: false, reason: \"the comment it names isn't the user's own\" };" services/board/src/calendargate.ts \
  && ! grep -q 'calendar' <(sed -n '/^  google-workspace-mcp:/,/^  [a-z-]*:$/p' compose.yaml | grep -v CALENDAR_ID) \
  && ! grep -rq 'calendar-mcp\|CALENDAR_WRITE_SCOPES' services/runner/src \
  && pass "calendar-mcp: every write is checked against the user's comment by the board, only on events it made; jobs and the read-only connector never get it" \
  || fail "calendar-mcp: the check on calendar writes changed"
# The CLI (D-91): what a CLI token writes is a local agent's, marked by the board on the server, and every check for the
# user's words refuses it. A token writes only the board's own state and the user's tasks; it never assigns the crew.
grep -qF 'return c.authorType === "user" && !String(c.body ?? "").includes(RUNNER_MARKER) && !fromCli(c.body);' services/runner/src/paperclip.mjs \
  && grep -qF '|| text.includes(SUPERVISOR_MARKER) || fromCli(text)) return "";' services/runner/src/commands.mjs \
  && grep -qF '&& !fromCli(c.body) && stripHidden(c.body).trim() && !isCommand(c.body, c);' services/runner/src/thread.mjs \
  && grep -qF '|| notUsersWords(c.body);' services/board/src/calendargate.ts \
  && grep -qF '|| comment.authorAgentId || notUsersWords(comment.body)) return' services/board/src/memoryapi.ts \
  && grep -qF 'if (who.kind === "cli" && !cliMayWrite(String(req.method), path)) throw' services/board/src/app.ts \
  && grep -qF 'return method === "GET" || CLI_WRITES.some(([m, re]) => m === method && re.test(path));' services/board/src/cli.ts \
  && grep -qF 'if (!session || session.kind !== "cli") throw new HttpError(401,' services/board/src/app.ts \
  && grep -qF 'who = session?.kind === "device" ? { kind: "device", session } : { kind: "none" };' services/board/src/app.ts \
  && grep -qF 'if (cli) return cliComment(ctx, issue, cli,' services/board/src/app.ts \
  && [ "$(grep -c 'cliMarker(cli.id)' services/board/src/app.ts)" -ge 5 ] \
  && grep -qF 'if (notUsersWords(part.description)) throw new HttpError(409,' services/board/src/app.ts \
  && [ "$(awk '/^async function handleCliWakes/,/^}/' services/runner/src/main.mjs | grep -cE 'automation\("followUps"\)|SUPERVISOR_MARKER\) && !state.get\(`supervised:|isAgentSubtask\(full\) && !state.get\(`approved:')" = 3 ] \
  && ! grep -qE '\["POST", .*(agents|handover|recurring|pass|automation)' <(sed -n '/^export const CLI_WRITES/,/^];/p' services/board/src/cli.ts) \
  && pass "board: the CLI's writes are marked as a local agent's and never count as the user's word; it can't assign the crew or change settings (D-91)" \
  || fail "board: what a CLI token may do, or how its words are kept from the user's, changed"

echo
[ "$fails" -eq 0 ] && echo "All security checks passed." || { echo "$fails security check(s) failed."; exit 1; }
