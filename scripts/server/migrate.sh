#!/usr/bin/env bash
# Move Pennyworth from this machine to its server (D-84). Run on the old host, as you.
#
#   scripts/server/migrate.sh seed      copy what can go while everything still runs (repeatable)
#   scripts/server/migrate.sh cutover   stop here, copy the live state, start there
#
# The server must be reachable as taylan@$PENNYWORTH_SERVER (default "pennyworth", over the
# tailnet) with /home unlocked (pennyworth-unlock). Copies keep their paths: the server's
# taylan has the same home, uid and gid, so .env and config/*.yaml need no edits beyond the
# board's LAN settings. Nothing here is deleted; the old copies stay where they are.
#
# Left behind on purpose: the runner's repository cache (~/pennyworth/repos, re-cloned on
# demand), closed tasks' workspaces, Paperclip's older hourly dumps, Codex's sign-in (made
# fresh on the server from Settings, so the laptop's own `codex` keeps its refresh token).
set -euo pipefail

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$repo"
server="${PENNYWORTH_SERVER:-pennyworth}"
tailnet="${PENNYWORTH_TAILNET:?set PENNYWORTH_TAILNET (e.g. taila10490.ts.net)}"
dest="taylan@$server"
work_dir="$HOME/pennyworth"
runner_state="$HOME/.local/state/pennyworth-runner"
secrets="$HOME/.config/pennyworth"
set -a; . ./.env; set +a

say() { printf '\n== %s\n' "$*"; }
remote() { ssh "$dest" "$@"; }
copy() { rsync -aH --partial --info=progress2 --mkpath "$@"; }
# For trees that may hold a file this user can't read or one that changes mid-copy (rsync 23,
# 24): a warning, not a stop. Never used for the live state at cutover.
copy_live() {
  local rc=0
  copy "$@" || rc=$?
  case "$rc" in 0) ;; 23|24) echo "warning: some files were unreadable or changed and were skipped (rsync $rc)" >&2 ;; *) return "$rc" ;; esac
}

preflight() {
  remote 'mountpoint -q /home && test -w "$HOME"' || {
    echo "error: $dest isn't reachable with /home unlocked (run pennyworth-unlock there)" >&2; exit 1; }
}

# Workspaces of tasks still open, or touched in the last 7 days (they may come back).
task_dirs() {
  local key company since
  key="$(cat "$secrets/paperclip_board_key")"
  company="$(sed -n 's/^ *company_id: *"\{0,1\}\([0-9a-f-]*\).*/\1/p' config/system.yaml | head -1)"
  since="$(date -u -d '7 days ago' +%Y-%m-%dT%H:%M:%SZ)"
  KEY="$key" COMPANY="$company" SINCE="$since" node --input-type=module -e '
    const h = { Authorization: `Bearer ${process.env.KEY}` };
    const get = async (q) => (await fetch(`http://127.0.0.1:3100/api/companies/${process.env.COMPANY}/issues?${q}`, { headers: h })).json();
    const open = await get(new URLSearchParams({ status: "backlog,todo,in_progress,in_review,blocked", limit: "1000" }));
    const recent = await get(new URLSearchParams({ status: "done,cancelled", updatedSince: process.env.SINCE, limit: "1000" }));
    for (const i of [...open, ...recent]) console.log(i.identifier);
  ' | sort -u | while read -r id; do
    for d in "$work_dir/tasks/$id" "$work_dir/tasks/$id"-*; do [ -d "$d" ] && basename "$d" || true; done
  done | sort -u
}

# Repositories in those workspaces whose work is all on GitHub (clean, no stash, only the default
# branch, nothing unpushed): not copied, the runner clones them again when the task next runs.
# A repository with any other local branch is copied: the runner finds a task's branches in git.
skip_repos() {
  while read -r ws; do
    for g in "$work_dir/tasks/$ws"/*/.git; do
      [ -d "$g" ] || continue
      local r; r="$(dirname "$g")"
      [ -z "$(git -C "$r" status --porcelain 2>/dev/null | head -1)" ] || continue
      git -C "$r" rev-parse -q --verify refs/stash >/dev/null && continue
      [ "$(git -C "$r" for-each-ref --format=x refs/heads | wc -l)" -le 1 ] || continue
      [ "$(git -C "$r" rev-list --count HEAD --not --remotes 2>/dev/null || echo 1)" = 0 ] || continue
      echo "/$ws/$(basename "$r")/"
    done
  done < "$repo/data/.migrate-tasks"
}

# What a workspace holds that rebuilds itself: dependencies, build output, Go and pnpm caches.
workspace_excludes=(--exclude node_modules/ --exclude '/*/*/target/' --exclude .venv/ --exclude __pycache__/
  --exclude '/*/.cache/gocache/' --exclude '/*/.cache/gopath/' --exclude '/*/.cache/pnpm-store/'
  --exclude-from "$repo/data/.migrate-skip")

seed() {
  preflight
  say "Pennyworth checkout (code, .env, config; not data/)"
  copy --exclude /data/ --exclude /backups/ --exclude node_modules/ "$repo/" "$dest:$repo/"
  remote "cd '$repo' && npm ci --prefix services/runner --no-audit --no-fund --loglevel=error"   # the runner runs on the host
  say "NixOS config (the runner's devshells come from it)"
  copy_live --exclude /nixos/result "$HOME/config/" "$dest:$HOME/config/"
  say "Reference docs, transcripts, the vault folders ops-mcp reads and writes"
  IFS=',' read -r -a kbs <<< "${KNOWLEDGE_BASES:-}"
  for kb in "${kbs[@]}"; do [ -n "$kb" ] && copy "${kb#*=}/" "$dest:${kb#*=}/"; done
  copy_live "$TRANSCRIPTS_DIR/" "$dest:$TRANSCRIPTS_DIR/"
  IFS=',' read -r -a folders <<< "$VAULT_FOLDERS"
  for f in "${folders[@]}"; do copy "$VAULT_DIR/$f/" "$dest:$VAULT_DIR/$f/"; done
  say "Workspaces of open and recent tasks"
  task_dirs > "$repo/data/.migrate-tasks"
  skip_repos > "$repo/data/.migrate-skip"
  echo "$(wc -l < "$repo/data/.migrate-tasks") workspaces, $(wc -l < "$repo/data/.migrate-skip") repositories left to the runner to clone again"
  sed 's|$|/|' "$repo/data/.migrate-tasks" > "$repo/data/.migrate-tasks.rsync"
  copy_live --files-from="$repo/data/.migrate-tasks.rsync" -r "${workspace_excludes[@]}" \
    "$work_dir/tasks/" "$dest:$work_dir/tasks/"
}

cutover() {
  preflight
  [ -f "$repo/data/.migrate-tasks" ] || { echo "error: run seed first" >&2; exit 1; }
  say "Stopping Pennyworth here"
  systemctl --user stop pennyworth-runner pennyworth-transcripts.path pennyworth-backup.timer 2>/dev/null || true
  "$repo/scripts/backup.sh" --offsite || echo "warning: the last backup from here failed; continuing" >&2
  docker compose down

  say "Live state: data (newest Paperclip dump only), secrets, runner state"
  local backups="data/paperclip/instances/default/data/backups"
  copy --exclude "/$backups/" "$repo/data/" "$dest:$repo/data/"
  newest="$(ls -t "$repo/$backups" 2>/dev/null | head -1 || true)"
  [ -n "$newest" ] && copy "$repo/$backups/$newest" "$dest:$repo/$backups/"
  copy --exclude /telegram.d27-backup/ "$secrets/" "$dest:$secrets/"
  copy "$runner_state/" "$dest:$runner_state/"
  say "Workspaces again (what changed since seed)"
  skip_repos > "$repo/data/.migrate-skip"
  sed 's|$|/|' "$repo/data/.migrate-tasks" > "$repo/data/.migrate-tasks.rsync"
  copy_live --files-from="$repo/data/.migrate-tasks.rsync" -r "${workspace_excludes[@]}" \
    "$work_dir/tasks/" "$dest:$work_dir/tasks/"
  copy --exclude /data/ --exclude /backups/ --exclude node_modules/ "$repo/" "$dest:$repo/"
  remote "cd '$repo' && npm ci --prefix services/runner --no-audit --no-fund --loglevel=error"   # the runner runs on the host

  say "The board's LAN listener: loopback only, behind tailscale serve"
  remote "cd '$repo' && sed -i \
    -e 's|^BOARD_LAN_CLIENTS=.*|BOARD_LAN_CLIENTS=10.231.1.1/32|' \
    -e 's|^BOARD_LAN_BIND=.*|BOARD_LAN_BIND=127.0.0.1|' \
    -e 's|^BOARD_LAN_HOSTS=.*|BOARD_LAN_HOSTS=$server.$tailnet|' \
    -e 's|^BOARD_LAN_URL=.*|BOARD_LAN_URL=https://$server.$tailnet|' .env && grep ^BOARD_LAN .env"

  say "Starting Pennyworth on $server"
  remote "cd '$repo' && docker compose up -d --build"
  remote "systemctl --user daemon-reload && systemctl --user enable --now pennyworth-runner pennyworth-transcripts.path pennyworth-backup.timer"
  echo
  echo "Done here. Next: scripts/healthcheck.sh and scripts/verify-security.sh on $server,"
  echo "then switch this machine to the client config (docs/deployment/server.md)."
}

case "${1:-}" in
  seed) seed ;;
  cutover) cutover ;;
  *) echo "usage: $0 seed|cutover" >&2; exit 2 ;;
esac
