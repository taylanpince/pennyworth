// Disk pruning (D-89). A task's workspace holds full clones of every repository it touched, and the
// runner's cache holds one more of each. Nothing removed them, and on 2026-12-04 one task's asset
// repository (Git LFS, about 85G, twice) filled the server's /home: Paperclip's database couldn't
// start and the board went down. Now a closed task's workspace and home go once it has stayed closed
// for `prune.workspace_days`, and a cache clone no task has used for `prune.cache_days` goes too.
// Pushed work is on GitHub; a task reopened later clones afresh and starts a new session.
import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { homeOf } from "./home.mjs";

const DAY = 24 * 60 * 60 * 1000;
const CLOSED = ["done", "cancelled"];

/** The newest of the timestamps given (ISO strings or undefined), in ms; 0 when there are none. */
const newest = (...times) => Math.max(0, ...times.map((t) => (t ? Date.parse(t) : 0)).filter(Number.isFinite));

/**
 * Should this task's workspace go? Only when Paperclip says the task is closed, and both it and the
 * runner have been quiet for `days`: a comment, a reopening or a job since keeps it.
 */
export function workspaceExpired(issue, task, { days, now = Date.now() }) {
  if (!issue || !CLOSED.includes(issue.status)) return false;
  const last = newest(issue.completedAt, issue.cancelledAt, issue.updatedAt, issue.lastActivityAt, task?.updated_at);
  return last > 0 && now - last > days * DAY;
}

/**
 * Remove the workspaces (and task homes) of tasks closed for longer than `days`. `tasks` are the
 * runner's task rows, `issue(id)` fetches one from Paperclip, `busy(id)` says a job is running on
 * it. A failed fetch keeps the workspace: only Paperclip's own word that it's closed removes one.
 */
export async function pruneWorkspaces({ cfg, tasks, issue, busy = () => false, forget = () => {}, days, now = Date.now(), log = () => {} }) {
  const removed = [];
  for (const task of tasks) {
    if (!task.workspace || !existsSync(task.workspace) || busy(task.issue_id)) continue;
    let current;
    try {
      current = await issue(task.issue_id);
    } catch (err) {
      log("prune: couldn't read the task, kept its workspace", { issue: task.identifier, err: String(err.message ?? err).slice(0, 200) });
      continue;
    }
    if (!workspaceExpired(current, task, { days, now })) continue;
    if (busy(task.issue_id)) continue; // a job may have started while Paperclip answered
    try {
      rmSync(task.workspace, { recursive: true, force: true });
      rmSync(homeOf(cfg, task.workspace), { recursive: true, force: true });
    } catch (err) {
      // Files the user can't delete (a job's container wrote them as root) keep this one, part removed, and
      // only this one: the next pass tries again, and the rest still go. A session can't resume in it.
      forget(task.issue_id);
      log("prune: couldn't remove a closed task's workspace, kept it", { issue: task.identifier, err: String(err.message ?? err).slice(0, 200) });
      continue;
    }
    forget(task.issue_id);
    removed.push(task.identifier);
    log("prune: removed a closed task's workspace", { issue: task.identifier, status: current.status });
  }
  return removed;
}

/** When a cache clone was last used: every use fetches it (`ensureClone`), which writes FETCH_HEAD. */
function lastUsed(path) {
  for (const f of [join(path, ".git", "FETCH_HEAD"), join(path, ".git")]) {
    try {
      return statSync(f).mtimeMs;
    } catch {
      /* try the next */
    }
  }
  return 0;
}

/**
 * Remove cache clones (`<workDir>/repos/<org>/<name>`) unused for `days`. Workspaces don't depend on
 * the cache (their objects are hardlinked and their origin is GitHub), so the next task that needs
 * the repository just clones it again.
 */
export function pruneCache({ workDir, days, now = Date.now(), log = () => {} }) {
  const root = join(workDir, "repos");
  if (!existsSync(root)) return [];
  const removed = [];
  for (const org of readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory() && !d.name.startsWith("."))) {
    const orgDir = join(root, org.name);
    for (const repo of readdirSync(orgDir, { withFileTypes: true }).filter((d) => d.isDirectory())) {
      const path = join(orgDir, repo.name);
      const used = lastUsed(path);
      if (!used || now - used <= days * DAY) continue;
      try {
        rmSync(path, { recursive: true, force: true });
      } catch (err) {
        log("prune: couldn't remove a cache clone, kept it", { repo: `${org.name}/${repo.name}`, err: String(err.message ?? err).slice(0, 200) });
        continue;
      }
      removed.push(`${org.name}/${repo.name}`);
      log("prune: removed an unused cache clone", { repo: `${org.name}/${repo.name}`, days: Math.floor((now - used) / DAY) });
    }
    if (!readdirSync(orgDir).length) rmSync(orgDir, { recursive: true, force: true });
  }
  return removed;
}
