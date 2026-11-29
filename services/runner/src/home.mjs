// Each task's own home (D-87). A job sees it at the user's home path, in place of the user's home, so
// it reads only its own task: not other tasks' workspaces or engine sessions, and not the user's
// files. The runner binds back what a job needs (src/engines.mjs, `hiding`): its workspace, the shared
// build caches, its gcloud and AWS session folders, the runner's bin, and the read-only files in
// `sandbox.home_readonly`. Engine state lives in the task's home: Claude Code's config, Codex's
// (with a copy of the runner's sign-in, written back when Codex refreshes it), opencode's.
import { execFileSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative } from "node:path";

/** Where a task's home lives on the host. */
export const homeOf = (cfg, worktree) => join(cfg.stateDir, "homes", basename(worktree));

/** The host path of a path inside the job (`/home/user/x` → `<task home>/x`); others are the same on both sides. */
export function outside(home, path, real = homedir()) {
  return path === real || path.startsWith(`${real}/`) ? join(home, relative(real, path)) : path;
}

/** Claude Code's project folder name for a working directory. */
const claudeProject = (dir) => dir.replace(/[^A-Za-z0-9]/g, "-");

/**
 * Make the task's home ready: git's identity (the user's), Codex's sign-in, and, the first time,
 * this task's sessions from the shared folders used before D-87, so a resumed conversation goes on.
 */
export function prepareHome(cfg, worktree, { real = homedir(), log = () => {} } = {}) {
  const home = homeOf(cfg, worktree);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  // The agent commits as the user, unsigned; the runner signs after the run (D-41).
  const id = (key) => {
    try {
      return execFileSync("git", ["config", "--global", key], { encoding: "utf8" }).trim();
    } catch {
      return "";
    }
  };
  const name = id("user.name");
  const email = id("user.email");
  if (name && email) writeFileSync(join(home, ".gitconfig"), `[user]\n\tname = ${name}\n\temail = ${email}\n`, { mode: 0o600 });
  // Codex keeps its sign-in in CODEX_HOME, which is $HOME/.codex inside the job.
  const codexMaster = join(process.env.CODEX_HOME ?? join(real, ".codex"), "auth.json");
  mkdirSync(join(home, ".codex"), { recursive: true, mode: 0o700 });
  if (existsSync(codexMaster)) copyFileSync(codexMaster, join(home, ".codex", "auth.json"));
  // Claude Code: its config folder is per task now. Bring this task's sessions from the shared one.
  const claudeDir = join(home, ".claude-pennyworth");
  if (!existsSync(claudeDir)) {
    mkdirSync(join(claudeDir, "projects"), { recursive: true, mode: 0o700 });
    const shared = join(cfg.claudeConfigDir ?? "", "projects");
    const mine = claudeProject(worktree);
    if (existsSync(shared)) {
      for (const p of readdirSync(shared).filter((d) => d === mine || d.startsWith(`${mine}-`))) {
        cpSync(join(shared, p), join(claudeDir, "projects", p), { recursive: true });
        log("claude sessions moved into the task's home", { project: p });
      }
    }
  }
  for (const d of [".local/share/opencode", ".local/state/opencode", ".cache/opencode", ".config/opencode"]) mkdirSync(join(home, d), { recursive: true, mode: 0o700 });
  return { home, claudeConfigDir: join(real, ".claude-pennyworth") };
}

/** Bring a Codex session saved before D-87 (in the shared ~/.codex) into the task's home, once. */
export function bringCodexSession(home, sessionId, real = homedir()) {
  if (!sessionId) return;
  const from = join(process.env.CODEX_HOME ?? join(real, ".codex"), "sessions");
  const to = join(home, ".codex", "sessions");
  const find = (dir) => {
    if (!existsSync(dir)) return "";
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) {
        const hit = find(p);
        if (hit) return hit;
      } else if (e.name.includes(sessionId)) return p;
    }
    return "";
  };
  if (find(to)) return;
  const file = find(from);
  if (!file) return;
  const dest = join(to, relative(from, file));
  mkdirSync(dirname(dest), { recursive: true });
  copyFileSync(file, dest);
}

/**
 * While a Codex job runs, a refreshed sign-in in the task's home goes back to the runner's own at
 * once: refresh tokens rotate, so other tasks must start from the new one. Returns stop().
 */
export function syncCodexAuth(home, { real = homedir(), every = 10_000 } = {}) {
  const master = join(process.env.CODEX_HOME ?? join(real, ".codex"), "auth.json");
  const mine = join(home, ".codex", "auth.json");
  let seen = existsSync(mine) ? statSync(mine).mtimeMs : 0;
  const check = () => {
    if (!existsSync(mine)) return;
    const at = statSync(mine).mtimeMs;
    if (at === seen) return;
    seen = at;
    const text = readFileSync(mine, "utf8");
    try {
      JSON.parse(text);
    } catch {
      return; // mid-write: the next check takes it
    }
    if (existsSync(master) && readFileSync(master, "utf8") === text) return;
    mkdirSync(dirname(master), { recursive: true });
    writeFileSync(`${master}.pennyworth-new`, text, { mode: 0o600 });
    renameSync(`${master}.pennyworth-new`, master);
  };
  const timer = setInterval(check, every);
  timer.unref();
  return () => {
    clearInterval(timer);
    check();
  };
}
