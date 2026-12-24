#!/usr/bin/env bash
# Read-only health check of the whole stack. Creates nothing anywhere.
set -uo pipefail

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$repo" || exit 1
env_file="${PENNYWORTH_ENV_FILE:-.env}"
[ -f "$env_file" ] && { set -a; . "$env_file"; set +a; }
dc() { docker compose --env-file "$env_file" "$@"; }

fails=0
# The runner, transcript watcher and backup timer: systemd user units on Linux, launchd agents
# (dev.pennyworth.<name>) on macOS. Only the runner is a daemon with a pid; the others run on demand.
svc_unit() { case "$1" in runner) echo pennyworth-runner.service;; transcripts) echo pennyworth-transcripts.path;; backup) echo pennyworth-backup.timer;; esac; }
svc_installed() {
  if [ "$(uname)" = Darwin ]; then launchctl print "gui/$(id -u)/dev.pennyworth.$1" >/dev/null 2>&1; return; fi
  systemctl --user list-unit-files "$(svc_unit "$1")" >/dev/null 2>&1
}
svc_active() {
  if [ "$(uname)" = Darwin ]; then
    if [ "$1" = runner ]; then launchctl print "gui/$(id -u)/dev.pennyworth.$1" 2>/dev/null | grep -q 'pid = '; return; fi
    svc_installed "$1"; return
  fi
  systemctl --user is-active --quiet "$(svc_unit "$1")"
}

check() { # name, command...
  local name="$1"; shift
  if out="$("$@" 2>&1)"; then
    printf '  ok    %s\n' "$name"
  else
    printf '  FAIL  %s  %s\n' "$name" "$(echo "$out" | tail -1 | cut -c1-160)"
    fails=$((fails + 1))
  fi
}

echo "Pennyworth health"
check "paperclip http (127.0.0.1:3100)" sh -c 'curl -fsS --max-time 5 http://127.0.0.1:3100/api/health | grep -q "\"status\":\"ok\""'
check "paperclip bootstrap (account claimed)" sh -c 'curl -fsS --max-time 5 http://127.0.0.1:3100/api/health | grep -q "\"bootstrapStatus\":\"ready\""'

# ops-mcp is only reachable inside the compose network; ask Paperclip's container.
ops_health="$(dc exec -T paperclip node -e "fetch('http://ops-mcp:8080/healthz').then(r=>r.text()).then(t=>console.log(t)).catch(e=>{console.log(JSON.stringify({error:e.message}));process.exit(1)})" 2>/dev/null)"
check "ops-mcp reachable" test -n "$ops_health"
for k in sqlite_writable transcripts_readable vault_available vault_writable paperclip_api; do
  check "ops-mcp $k" sh -c "echo '$ops_health' | grep -q '\"$k\":{\"ok\":true'"
done

check "codex logged in (ChatGPT)" dc exec -T -u node paperclip test -s /paperclip/.codex/auth.json
# Only with a woken agent on Claude (D-111); the runner's roles sign in on their own.
if node -e 'const yaml=require("./services/ops-mcp/node_modules/yaml"); const c=yaml.parse(require("node:fs").readFileSync("config/paperclip.yaml","utf8")); process.exit(Object.values(c.agents??{}).some((a)=>a.adapter==="claude_local"&&a.dispatch!=="runner")?0:1)' 2>/dev/null; then
  check "claude logged in (Paperclip agents)" dc exec -T -u node paperclip test -s /paperclip/.claude/.credentials.json
fi

g_health="$(dc exec -T paperclip node -e "fetch('http://google-workspace-mcp:8081/healthz').then(r=>r.text()).then(console.log).catch(e=>{console.log(e.message);process.exit(1)})" 2>/dev/null)"
if echo "$g_health" | grep -q '"ok":true'; then
  # Harmless read: list today's events (count only).
  token="$(cat "${PENNYWORTH_SECRETS_DIR:-/nonexistent}/google_mcp_token" 2>/dev/null)"
  dc cp scripts/dev/mcp-call.mjs paperclip:/tmp/mcp-call.mjs >/dev/null 2>&1
  check "gmail read (1 message)" sh -c "docker compose --env-file '$env_file' exec -T paperclip node /tmp/mcp-call.mjs http://google-workspace-mcp:8081/mcp gmail_search '{\"query\":\"in:inbox\",\"max_results\":1}' '$token' >/dev/null"
  check "google calendar read" sh -c "docker compose --env-file '$env_file' exec -T paperclip node /tmp/mcp-call.mjs http://google-workspace-mcp:8081/mcp calendar_list_events '{\"start\":\"$(date -u +%Y-%m-%dT00:00:00Z)\",\"end\":\"$(date -u +%Y-%m-%dT23:59:59Z)\",\"max_results\":5}' '$token' >/dev/null"
  # Every connected account, not just the one the reads above happened to use (D-36).
  atoken="$(cat "${PENNYWORTH_SECRETS_DIR:-/nonexistent}/google_auth_token" 2>/dev/null)"
  if [ -n "$atoken" ]; then
    accounts="$(dc exec -T -e T="$atoken" paperclip node -e "fetch('http://google-workspace-mcp:8081/auth/status',{headers:{authorization:'Bearer '+process.env.T}}).then(r=>r.json()).then(s=>{for(const a of s.accounts)console.log(a.email+' '+a.state)}).catch(e=>console.log('? '+e.message))" 2>/dev/null)"
    while read -r email state; do
      [ -n "$email" ] || continue
      check "google sign-in $email" sh -c "[ '$state' = ok ] || { echo '$state: reconnect it from the board (http://127.0.0.1:3120) or run scripts/google-auth.sh --email $email'; exit 1; }"
    done <<< "$accounts"
  fi
else
  printf '  skip  google workspace (not connected: %s)\n' "$(echo "$g_health" | cut -c1-80)"
fi

dc cp scripts/dev/mcp-call.mjs paperclip:/tmp/mcp-call.mjs >/dev/null 2>&1
s_health="$(dc exec -T paperclip node -e "fetch('http://slack-mcp:8082/healthz').then(r=>r.text()).then(console.log).catch(e=>{console.log(e.message);process.exit(1)})" 2>/dev/null)"
if echo "$s_health" | grep -q '"ok":true'; then
  stoken="$(cat "${PENNYWORTH_SECRETS_DIR:-/nonexistent}/slack_mcp_token" 2>/dev/null)"
  check "slack read (channel list)" sh -c "docker compose --env-file '$env_file' exec -T paperclip node /tmp/mcp-call.mjs http://slack-mcp:8082/mcp slack_list_user_channels '{\"limit\":1,\"format\":\"ids_only\"}' '$stoken' >/dev/null"
else
  printf '  skip  slack (not connected: %s)\n' "$(echo "$s_health" | cut -c1-80)"
fi

t_health="$(dc exec -T paperclip node -e "fetch('http://telegram-mcp:8083/healthz').then(r=>r.text()).then(console.log).catch(e=>{console.log(e.message);process.exit(1)})" 2>/dev/null)"
if echo "$t_health" | grep -q '"ok":true'; then
  ttoken="$(cat "${PENNYWORTH_SECRETS_DIR:-/nonexistent}/telegram_mcp_token" 2>/dev/null)"
  check "telegram read (chats)" sh -c "docker compose --env-file '$env_file' exec -T paperclip node /tmp/mcp-call.mjs http://telegram-mcp:8083/mcp list_allowed_chats '{}' '$ttoken' >/dev/null"
  # The sweep catches up every few minutes; an old one means the session is stuck (D-37).
  check "telegram sweep (last 10 minutes)" sh -c "echo '$t_health' | node -e \"let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const h=JSON.parse(s);const age=Date.now()-Date.parse(h.last_scan_at);if(!(age<600000)){console.log('last sweep '+h.last_scan_at);process.exit(1)}})\""
elif echo "$t_health" | grep -q '"state":"ended"'; then
  check "telegram session" sh -c "echo 'Telegram ended the session: reconnect from the board (http://127.0.0.1:3120)'; exit 1"
else
  printf '  skip  telegram (not connected: %s)\n' "$(echo "$t_health" | cut -c1-80)"
fi

p_health="$(dc exec -T paperclip node -e "fetch('http://primer-mcp:8084/healthz').then(r=>r.text()).then(console.log).catch(e=>{console.log(e.message);process.exit(1)})" 2>/dev/null)"
if echo "$p_health" | grep -q '"ok":true'; then
  ptoken="$(cat "${PENNYWORTH_SECRETS_DIR:-/nonexistent}/primer_mcp_token" 2>/dev/null)"
  check "primer (whoami)" sh -c "docker compose --env-file '$env_file' exec -T paperclip node /tmp/mcp-call.mjs http://primer-mcp:8084/mcp primer_whoami '{}' '$ptoken' >/dev/null"
  # The Engineer jobs' read-only endpoint on loopback, with its own token (D-40, D-51).
  prtoken="$(cat "${PENNYWORTH_SECRETS_DIR:-/nonexistent}/primer_mcp_read_token" 2>/dev/null)"
  check "primer (runner, read-only)" sh -c "curl -fsS -X POST http://127.0.0.1:3123/mcp/read -H 'Authorization: Bearer $prtoken' -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' -d '{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/list\"}' | grep -q primer_get_document"
else
  printf '  skip  primer (not connected: %s)\n' "$(echo "$p_health" | cut -c1-80)"
fi

gl_health="$(dc exec -T paperclip node -e "fetch('http://glean-mcp:8085/healthz').then(r=>r.text()).then(console.log).catch(e=>{console.log(e.message);process.exit(1)})" 2>/dev/null)"
if echo "$gl_health" | grep -q '"ok":true'; then
  # Listing tools signs in to Glean without running a search.
  gltoken="$(cat "${PENNYWORTH_SECRETS_DIR:-/nonexistent}/glean_mcp_token" 2>/dev/null)"
  check "glean (read tools)" sh -c "docker compose --env-file '$env_file' exec -T paperclip node /tmp/mcp-call.mjs http://glean-mcp:8085/mcp --list '$gltoken' | grep -q '^search\b'"
elif [ -n "${GLEAN_MCP_URL:-}" ]; then
  # Set up but not signed in, or Glean stopped accepting the sign-in (D-38).
  check "glean sign-in" sh -c "echo '$(echo "$gl_health" | cut -c1-140)' | grep -o '\"detail\":\"[^\"]*' | cut -d'\"' -f4 | grep . || echo 'glean-mcp unreachable'; exit 1"
else
  printf '  skip  glean (GLEAN_MCP_URL not set)\n'
fi

# Grafana for the runner's Engineer jobs, on loopback; listing tools signs in without running a query.
gf_health="$(curl -s -m 10 http://127.0.0.1:3124/healthz 2>/dev/null)"
if echo "$gf_health" | grep -q '"ok":true'; then
  gftoken="$(cat "${PENNYWORTH_SECRETS_DIR:-/nonexistent}/grafana_mcp_token" 2>/dev/null)"
  check "grafana (read tools)" sh -c "curl -fsS -m 30 -X POST http://127.0.0.1:3124/mcp -H 'Authorization: Bearer $gftoken' -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' -d '{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/list\"}' | grep -q query_loki_logs"
elif [ -n "${GRAFANA_URL:-}" ]; then
  # Set up but not signed in, or Grafana stopped accepting the sign-in.
  check "grafana sign-in" sh -c "echo '$(echo "$gf_health" | cut -c1-140)' | grep -o '\"detail\":\"[^\"]*' | cut -d'\"' -f4 | grep . || echo 'grafana-mcp unreachable'; exit 1"
else
  printf '  skip  grafana (GRAFANA_URL not set)\n'
fi

# ClickHouse for the runner's Engineer jobs (D-57), on loopback; listing tools signs in without running a query.
ch_health="$(curl -s -m 10 http://127.0.0.1:3127/healthz 2>/dev/null)"
if echo "$ch_health" | grep -q '"ok":true'; then
  chtoken="$(cat "${PENNYWORTH_SECRETS_DIR:-/nonexistent}/clickhouse_mcp_token" 2>/dev/null)"
  check "clickhouse (read tools)" sh -c "curl -fsS -m 30 -X POST http://127.0.0.1:3127/mcp -H 'Authorization: Bearer $chtoken' -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' -d '{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/list\"}' | grep -q run_select_query"
elif [ -n "${CLICKHOUSE_MCP_URL:-}" ]; then
  # Set up but not signed in, or ClickHouse stopped accepting the sign-in.
  check "clickhouse sign-in" sh -c "echo '$(echo "$ch_health" | cut -c1-140)' | grep -o '\"detail\":\"[^\"]*' | cut -d'\"' -f4 | grep . || echo 'clickhouse-mcp unreachable'; exit 1"
else
  printf '  skip  clickhouse (CLICKHOUSE_MCP_URL not set)\n'
fi

# Cloudflare for the runner's Engineer jobs and the Assistant (D-64), on loopback; listing tools signs in.
cf_health="$(curl -s -m 10 http://127.0.0.1:3128/healthz 2>/dev/null)"
if echo "$cf_health" | grep -q '"ok":true'; then
  cftoken="$(cat "${PENNYWORTH_SECRETS_DIR:-/nonexistent}/cloudflare_mcp_token" 2>/dev/null)"
  check "cloudflare (read tools)" sh -c "curl -fsS -m 30 -X POST http://127.0.0.1:3128/mcp -H 'Authorization: Bearer $cftoken' -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' -d '{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/list\"}' | grep -q execute"
elif [ -n "${CLOUDFLARE_MCP_URL:-}" ]; then
  # Set up but not signed in, or Cloudflare stopped accepting the sign-in.
  check "cloudflare sign-in" sh -c "echo '$(echo "$cf_health" | cut -c1-140)' | grep -o '\"detail\":\"[^\"]*' | cut -d'\"' -f4 | grep . || echo 'cloudflare-mcp unreachable'; exit 1"
else
  printf '  skip  cloudflare (CLOUDFLARE_MCP_URL not set)\n'
fi

# Buildkite for the runner's Engineer jobs and the Assistant (D-82), on loopback; listing tools signs in.
bk_health="$(curl -s -m 10 http://127.0.0.1:3130/healthz 2>/dev/null)"
if echo "$bk_health" | grep -q '"ok":true'; then
  bktoken="$(cat "${PENNYWORTH_SECRETS_DIR:-/nonexistent}/buildkite_mcp_token" 2>/dev/null)"
  check "buildkite (read tools)" sh -c "curl -fsS -m 30 -X POST http://127.0.0.1:3130/mcp -H 'Authorization: Bearer $bktoken' -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' -d '{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/list\"}' | grep -q read_logs"
elif [ -n "${BUILDKITE_MCP_URL:-}" ]; then
  # Set up but not signed in, or Buildkite stopped accepting the sign-in.
  check "buildkite sign-in" sh -c "echo '$(echo "$bk_health" | cut -c1-140)' | grep -o '\"detail\":\"[^\"]*' | cut -d'\"' -f4 | grep . || echo 'buildkite-mcp unreachable'; exit 1"
else
  printf '  skip  buildkite (BUILDKITE_MCP_URL not set)\n'
fi

# incident.io for the runner's jobs, the attack monitor and the Assistant (D-109), on loopback; listing tools signs in.
# Not connected yet is a skip, not a failure: it waits for Connect in Settings. A lapsed sign-in (every 28 days) fails.
# INCIDENTIO_MCP_URL set empty in .env (.env.example's opt-out) is a skip too: such an install may not run the container.
inc_health="$(curl -s -m 10 http://127.0.0.1:3132/healthz 2>/dev/null)"
if [ "${INCIDENTIO_MCP_URL-unset}" = "" ]; then
  printf '  skip  incident.io (INCIDENTIO_MCP_URL set empty)\n'
elif echo "$inc_health" | grep -q '"ok":true'; then
  inctoken="$(cat "${PENNYWORTH_SECRETS_DIR:-/nonexistent}/incidentio_mcp_token" 2>/dev/null)"
  check "incident.io (read tools)" sh -c "curl -fsS -m 30 -X POST http://127.0.0.1:3132/mcp -H 'Authorization: Bearer $inctoken' -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' -d '{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/list\"}' | grep -q incident_show"
elif echo "$inc_health" | grep -qE '"state":"missing"|INCIDENTIO_MCP_URL not set'; then
  printf '  skip  incident.io (not connected: Connect in Settings)\n'
else
  check "incident.io sign-in" sh -c "echo '$(echo "$inc_health" | cut -c1-140)' | grep -o '\"detail\":\"[^\"]*' | cut -d'\"' -f4 | grep . || echo 'incidentio-mcp unreachable'; exit 1"
fi

# Ashby for Alfred, Ursula and the runner's jobs (D-103), on loopback; the jobs' read endpoint, listing tools signs in.
ashby_health="$(curl -s -m 10 http://127.0.0.1:3131/healthz 2>/dev/null)"
if echo "$ashby_health" | grep -q '"ok":true'; then
  ashbytoken="$(cat "${PENNYWORTH_SECRETS_DIR:-/nonexistent}/ashby_mcp_read_token" 2>/dev/null)"
  check "ashby (read tools)" sh -c "curl -fsS -m 30 -X POST http://127.0.0.1:3131/mcp/read -H 'Authorization: Bearer $ashbytoken' -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' -d '{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/list\"}' | grep -q get_candidate"
elif [ -n "${ASHBY_MCP_URL:-}" ]; then
  # Set up but not signed in, or Ashby stopped accepting the sign-in.
  check "ashby sign-in" sh -c "echo '$(echo "$ashby_health" | cut -c1-140)' | grep -o '\"detail\":\"[^\"]*' | cut -d'\"' -f4 | grep . || echo 'ashby-mcp unreachable'; exit 1"
else
  printf '  skip  ashby (ASHBY_MCP_URL not set)\n'
fi

# Jira and Confluence on every Atlassian account added in Settings (D-69), on loopback; listing tools signs in.
jira_health="$(curl -s -m 30 http://127.0.0.1:3129/healthz 2>/dev/null)"
if echo "$jira_health" | grep -q '"ok":true'; then
  jiratoken="$(cat "${PENNYWORTH_SECRETS_DIR:-/nonexistent}/jira_mcp_read_token" 2>/dev/null)"
  check "jira ($(echo "$jira_health" | grep -o '"accounts":[0-9]*' | cut -d: -f2) account(s), read tools)" sh -c "curl -fsS -m 30 -X POST http://127.0.0.1:3129/mcp/read -H 'Authorization: Bearer $jiratoken' -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' -d '{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/list\"}' | grep -q getJiraIssue"
elif [ -n "${JIRA_MCP_URL:-}" ]; then
  # Set up but no account signed in, or one stopped working.
  check "jira sign-in" sh -c "echo '$(echo "$jira_health" | cut -c1-200)' | grep -o '\"detail\":\"[^\"]*' | cut -d'\"' -f4 | grep . || echo 'jira-mcp unreachable'; exit 1"
else
  printf '  skip  jira (JIRA_MCP_URL not set)\n'
fi

gh_health="$(dc exec -T paperclip node -e "fetch('http://github-mcp:8086/healthz').then(r=>r.text()).then(console.log).catch(e=>{console.log(e.message);process.exit(1)})" 2>/dev/null)"
if echo "$gh_health" | grep -q '"ok":true'; then
  ghtoken="$(cat "${PENNYWORTH_SECRETS_DIR:-/nonexistent}/github_mcp_token" 2>/dev/null)"
  check "github (whoami)" sh -c "docker compose --env-file '$env_file' exec -T paperclip node /tmp/mcp-call.mjs http://github-mcp:8086/mcp github_whoami '{}' '$ghtoken' | grep -q '\"login\"' || { echo 'GitHub rejected the token: run scripts/github-auth.sh'; exit 1; }"
else
  printf '  skip  github (not connected: %s)\n' "$(echo "$gh_health" | cut -c1-80)"
fi

if [ -n "${KNOWLEDGE_BASES:-}" ]; then
  check "ops-mcp knowledge bases" sh -c "echo '$ops_health' | grep -q '\"knowledge_bases\":{\"ok\":true' || { echo 'none mounted: re-run scripts/bootstrap.sh and recreate ops-mcp'; exit 1; }"
fi

check "board (127.0.0.1:3120)" sh -c 'curl -fsS --max-time 5 http://127.0.0.1:3120/healthz | grep -q ok && curl -fsS --max-time 10 http://127.0.0.1:3120/api/board | grep -q "\"buckets\""'

# The runner, and what its jobs need from the engine devshell, seen with the runner's own PATH:
# bwrap only on an interactive shell's PATH stopped every job (PEN-2714).
if svc_installed runner; then
  check "runner active" svc_active runner
  if [ "$(uname)" = Darwin ]; then
    runner_path="$PATH"
  else
    runner_pid="$(systemctl --user show pennyworth-runner -p MainPID --value)"
    runner_path="$(tr '\0' '\n' < "/proc/$runner_pid/environ" 2>/dev/null | sed -n 's/^PATH=//p')"
  fi
  rcfg="config/runner.yaml"; [ -f "$rcfg" ] || rcfg="config/runner.example.yaml"
  flake="$(sed -n 's/^  flake: *\([^ #]*\).*/\1/p' "$rcfg" | head -1)"; flake="${flake/#\~/$HOME}"
  eshell="$(sed -n 's/^  engine_shell: *\([^ #]*\).*/\1/p' "$rcfg" | head -1)"
  job_tools() {
    env -i HOME="$HOME" PATH="${runner_path:-/run/current-system/sw/bin}" nix develop "$flake#$eshell" --command \
      sh -c 'for t in bwrap codex claude opencode git node; do command -v "$t" >/dev/null || { echo "missing $t"; exit 1; }; done' 2>&1 | grep -v 'is dirty'
    return "${PIPESTATUS[0]}"
  }
  # No bwrap or devshell on macOS: exercise the Codex permissions sandbox jobs run in there, the
  # same preflight a job starts with (credential read denied, workspace write allowed).
  mac_sandbox() {
    PATH="${runner_path:-$PATH}" node --input-type=module -e "
      import { mkdtempSync, rmSync } from 'node:fs';
      import { tmpdir } from 'node:os';
      import { join } from 'node:path';
      import { loadConfig } from './services/runner/src/config.mjs';
      import { checkCodexPermissions } from './services/runner/src/engines.mjs';
      const cfg = loadConfig();
      const dir = mkdtempSync(join(tmpdir(), 'pw-health-'));
      try { await checkCodexPermissions({ cfg, worktree: dir }); }
      catch (e) { console.log(e.message); process.exit(1); }
      finally { rmSync(dir, { recursive: true, force: true }); }
    "
  }
  if [ "$(uname)" = Darwin ]; then
    check "runner job sandbox (Codex permissions)" mac_sandbox
  else
    check "runner devshell ${eshell:-?} has the job tools" job_tools
  fi
  # AWS for Engineer jobs (D-59): each account's read role mints with Pennyworth's sign-in.
  aws_roles() {
    PATH="${runner_path:-/run/current-system/sw/bin}" node --input-type=module -e "
      import { loadConfig } from './services/runner/src/config.mjs';
      import { roleCredentials } from './services/runner/src/aws.mjs';
      const { aws } = loadConfig();
      let bad = 0;
      for (const account of aws.accounts.filter((a) => a.readRole)) await roleCredentials({ aws, account, kind: 'read' }).catch((e) => (bad++, console.log(account.name + ': ' + e.message)));
      process.exit(bad ? 1 : 0);
    "
  }
  if grep -qE '^\s+- .*\bread_role:|^\s+read_role:' "$rcfg" 2>/dev/null; then
    check "runner AWS sign-in (read roles)" aws_roles
  else
    printf '  skip  AWS (no accounts in %s)\n' "$rcfg"
  fi
else
  printf '  skip  runner (not installed)\n'
fi

check "watcher webhook configured" test -s "${PENNYWORTH_SECRETS_DIR:-/nonexistent}/meeting_webhook_url"
if svc_installed transcripts; then
  check "transcript watcher active" svc_active transcripts
else
  printf '  skip  transcript watcher (not installed; see nix/README.md)\n'
fi

# Off-machine backups (D-58): the hourly timer, and a snapshot that worked in the last 26 hours.
check "backup timer active" svc_active backup
check "off-machine backup (last 26 hours)" node -e '
  let s; try { s = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")); } catch { console.log("never ran: scripts/backup.sh --offsite"); process.exit(1); }
  if (!(Date.now() - Date.parse(s.lastSuccess) < 26 * 3600e3)) { console.log(`last success ${s.lastSuccess ?? "never"} (${s.state}${s.error ? ": " + s.error : ""})`); process.exit(1); }
' "${PENNYWORTH_DATA_DIR:-./data}/board/backup.json"

echo
[ "$fails" -eq 0 ] && echo "All checks passed." || { echo "$fails check(s) failed."; exit 1; }
