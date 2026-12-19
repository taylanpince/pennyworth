#!/usr/bin/env bash
# Deploy what's new on origin/master to this server (D-85). Run as the Pennyworth user from its
# timer every 5 minutes (pennyworth-deploy.timer), or by hand; nothing pushes to the server.
#
# A commit deploys only when:
#   - it's a fast-forward of what runs here, and the checkout has no local edits
#   - GitHub shows it signed and verified (PR merges are signed by GitHub)
#   - the `ci` check passed on it
#   - it isn't a commit that was rolled back before
#   - no coding job is running, if the runner has to restart
#
# Then: fast-forward, install the host's packages if their lockfiles changed, rebuild and recreate
# the containers whose images or config changed (docker compose up --build), re-apply Paperclip's
# config if it changed, restart the runner if its code changed, and check. If the healthcheck or the
# security checks show a failure that wasn't there before, it rolls back to the previous commit, the
# same way, and files a task for the user naming the failures. A failure that was already there
# doesn't hold up later commits (one stale check once rolled back every merge after it); it becomes a
# task of its own, once. CI runs the same container checks on compose.yaml first (--static), so a
# rollback should be rare. Anything that needs a person (new config keys, a change to the server's
# setup script) also becomes a task.
set -euo pipefail

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$repo"
state="${PENNYWORTH_DEPLOY_STATE:-$HOME/.local/state/pennyworth-deploy}"
# Another install on its own names (docs/deployment/instances.md) sets them in its .env, as backup.sh and
# restore.sh take them; the environment wins. Unset, everything is Pennyworth's, and every service runs.
dotenv() { [ -f .env ] || return 0; (set -a; . ./.env >/dev/null 2>&1; printf '%s' "${!1:-}"); }
setting() { local v="${!1:-}"; [ -n "$v" ] || v="$(dotenv "$1")"; printf '%s' "${v:-$2}"; }
runner_db="$(setting PENNYWORTH_RUNNER_STATE_DIR "$HOME/.local/state/pennyworth-runner")/state.sqlite"
runner_service="$(setting PENNYWORTH_RUNNER_SERVICE pennyworth-runner)"
read -ra services <<< "$(setting PENNYWORTH_DEPLOY_SERVICES "")"   # empty: every service in the compose files
mkdir -p "$state"
exec 9> "$state/lock"
flock -n 9 || { echo "another deploy is running"; exit 0; }

log() { printf '%s %s\n' "$(date -Is)" "$*"; }
task() { # title, details: a task for the user, through Paperclip as on the board
  node scripts/todo.mjs add "$1" -p high -n "$2" >/dev/null 2>&1 || log "could not file a task: $1"
}
slug="$(git remote get-url origin | sed -E 's#^(git@github.com:|https://github.com/)##; s#\.git$##')"

git fetch -q origin master
current="$(git rev-parse HEAD)"
target="$(git rev-parse origin/master)"
[ "$current" != "$target" ] || exit 0
short="${target:0:7}"

if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
  log "not deploying $short: the checkout has local edits"; exit 0
fi
git merge-base --is-ancestor HEAD origin/master || { log "not deploying $short: not a fast-forward of ${current:0:7}"; exit 0; }
grep -qxF "$target" "$state/rolled-back" 2>/dev/null && exit 0   # already tried and rolled back; wait for a newer commit

verified="$(gh api "repos/$slug/commits/$target" --jq '.commit.verification.verified' 2>/dev/null || echo error)"
[ "$verified" = true ] || { log "not deploying $short: its signature isn't verified by GitHub ($verified)"; exit 0; }
ci="$(gh api "repos/$slug/commits/$target/check-runs?check_name=ci" --jq '[.check_runs[] | .conclusion // .status] | first // "none"' 2>/dev/null || echo error)"
[ "$ci" = success ] || { log "waiting for $short: ci is $ci"; exit 0; }

changed="$(git diff --name-only "$current" "$target")"
touches() { grep -qE "$1" <<< "$changed"; }
running_jobs() { # the sqlite3 CLI, or the runner's own Node where a host has none
  if command -v sqlite3 >/dev/null; then
    sqlite3 -readonly "$runner_db" "SELECT count(*) FROM jobs WHERE status = 'running'"
  else
    node -e 'const d = new (require("node:sqlite").DatabaseSync)(process.argv[1], { readOnly: true });
console.log(d.prepare("SELECT count(*) AS n FROM jobs WHERE status = ?").get("running").n)' "$runner_db"
  fi
}
runner_busy() { [ -f "$runner_db" ] && [ "$(running_jobs 2>/dev/null || echo 0)" != 0 ]; }
if touches '^services/runner/' && runner_busy; then
  log "waiting for $short: a coding job is running and the runner has to restart"; exit 0
fi

failing() { { scripts/healthcheck.sh 2>/dev/null || true; } | sed -n 's/^  FAIL  \(.*\)  .*/\1/p; s/^  FAIL  \(.*\)$/\1/p' | sort -u; }
# The security checks that fail now, one per line (the last run's full output is kept in $state/security.log).
insecure() { { scripts/verify-security.sh 2>&1 || true; } | tee "$state/security.log" | sed -n 's/^  FAIL  //p' | cut -c1-300 | sort -u; }
# Each step checks itself: set -e doesn't apply inside a function called from an if.
apply() { # from to: bring what runs here from one commit to the other
  local from="$1" to="$2" diff
  diff="$(git diff --name-only "$from" "$to")"
  git reset -q --hard "$to" || return 1
  if grep -q '^services/runner/package-lock.json' <<< "$diff"; then
    npm ci --prefix services/runner --no-audit --no-fund --loglevel=error || return 1
  fi
  if grep -q '^services/ops-mcp/package-lock.json' <<< "$diff"; then
    npm ci --prefix services/ops-mcp --no-audit --no-fund --loglevel=error || return 1
  fi
  # Tokens between our own containers, new in a commit: made here like bootstrap.sh does, so a new service
  # needs no one on the server. Only random bearer tokens (*_mcp_token, *_mcp_read_token, *_auth_token,
  # *_gate_token), never a sign-in, the gh token or Paperclip's secrets. The names come from the commit's own
  # compose.yaml, read after the reset: this function is the one the running deploy.sh loaded, from the commit
  # before, so a list written here would always be one commit late (20945ff rolled back on that).
  local secrets t
  secrets="$(set -a; . ./.env; printf '%s' "$PENNYWORTH_SECRETS_DIR")"
  for t in $(sed -nE 's#^ +file: \$\{PENNYWORTH_SECRETS_DIR\}/([a-z]+(_[a-z]+)*_(mcp_token|mcp_read_token|auth_token|gate_token))$#\1#p' compose.yaml | sort -u); do
    [ -s "$secrets/$t" ] || (umask 077; head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n' > "$secrets/$t") || return 1
  done
  # A sign-in's own folder (D-103, D-109), from compose.yaml the same way: made 0700 as the user, or compose
  # makes it as root.
  for t in $(sed -nE 's#^ +- \$\{PENNYWORTH_SECRETS_DIR\}/([a-z][a-z0-9_-]*):/state$#\1#p' compose.yaml | sort -u); do
    [ -d "$secrets/$t" ] || (umask 077; mkdir "$secrets/$t") || return 1
  done
  # Data folders, new in a commit, made as the user before compose would make them as root.
  local data
  data="$(set -a; . ./.env; printf '%s' "${PENNYWORTH_DATA_DIR:-./data}")"
  mkdir -p "$data/primer-mcp" || return 1
  docker compose up -d --build --quiet-pull "${services[@]}" || return 1
  if grep -qE '^(config/paperclip\.example\.yaml|config/agents/|scripts/paperclip-setup\.mjs)' <<< "$diff"; then
    node scripts/paperclip-setup.mjs < /dev/null || return 1
  fi
  if grep -q '^services/runner/' <<< "$diff"; then
    systemctl --user restart "$runner_service" || return 1
  fi
}

log "deploying $short over ${current:0:7}: $(wc -l <<< "$changed") file(s)"
before="$(failing)"
insecure_before="$(insecure)"
if apply "$current" "$target" > "$state/last.log" 2>&1; then
  sleep 30   # let restarted containers report healthy
  after="$(failing)"
  new="$(comm -13 <(echo "$before") <(echo "$after") | sed '/^$/d')"
  insecure_after="$(insecure)"
  cat "$state/security.log" >> "$state/last.log"
  new_insecure="$(comm -13 <(echo "$insecure_before") <(echo "$insecure_after") | sed '/^$/d')"
  if [ -z "$new" ] && [ -z "$new_insecure" ]; then
    log "deployed $short"
    # Security failures that were there before this commit: never silent, reported once per set.
    if [ -n "$insecure_after" ] && [ "$insecure_after" != "$(cat "$state/insecure" 2>/dev/null)" ]; then
      task "Pennyworth security checks failing on the server" "These failed before ${short} and still do (it deployed anyway):
$(sed 's/^/- /' <<< "$insecure_after")
Full output: $state/security.log on the server."
    fi
    printf '%s' "$insecure_after" > "$state/insecure"
    echo "$target" > "$state/deployed"
    if touches '^config/[a-z]+\.example\.yaml$|^\.env\.example$'; then
      task "Pennyworth $short changed example config" "Compare your config with the examples: $(grep -E '^config/[a-z]+\.example\.yaml$|^\.env\.example$' <<< "$changed" | tr '\n' ' ')"
    fi
    if touches '^scripts/server/provision-ubuntu\.sh$'; then
      task "Pennyworth $short changed the server setup" "Run scripts/server/provision-ubuntu.sh system and units as root on the server."
    fi
    exit 0
  fi
  reason="$( [ -z "$new" ] || printf 'new healthcheck failures: %s. ' "$(echo $new)"; [ -z "$new_insecure" ] || printf 'new security check failures:\n%s\n' "$(sed 's/^/- /' <<< "$new_insecure")")"
  reason="${reason%$'\n'}"; reason="${reason%. }"
else
  reason="the deploy step failed (see $state/last.log)"
fi

log "rolling back $short: $reason"
echo "$target" >> "$state/rolled-back"
apply "$target" "$current" >> "$state/last.log" 2>&1 || log "the rollback itself failed; see $state/last.log"
task "Pennyworth deploy of $short rolled back" "$reason. Back on ${current:0:7}; this commit won't be retried, a newer one will. Log: $state/last.log on the server."
exit 1
