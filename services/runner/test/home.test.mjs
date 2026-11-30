import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { hiding, hostPath } from "../src/engines.mjs";
import { bringCodexSession, homeOf, outside, prepareHome, syncCodexAuth } from "../src/home.mjs";

describe("each task in its own home (D-87)", () => {
  it("mounts the task's home over the user's, binds back what the job needs, and still hides what's outside", () => {
    const real = homedir();
    const dir = mkdtempSync(join(tmpdir(), "home-"));
    const cfg = { jobHidden: [join(real, ".ssh"), "/run/docker.sock-missing-here", dir], gcp: { hidden: [] }, aws: { hidden: [] } };
    const argv = hiding(cfg, ["codex"], { home: join(dir, "h"), binds: [dir], readOnly: [dir] }).join(" ");
    assert.ok(argv.includes(`--bind ${join(dir, "h")} ${real}`));
    assert.ok(argv.includes(`--bind ${dir} ${dir}`));
    assert.ok(argv.includes(`--ro-bind ${dir} ${dir}`));
    assert.ok(argv.includes("--tmpfs /tmp"));
    assert.ok(argv.includes(`--tmpfs ${dir}`)); // outside the user's home: still hidden
    assert.ok(!argv.includes(join(real, ".ssh"))); // inside it: gone with the home
    assert.ok(argv.indexOf(`--bind ${join(dir, "h")}`) < argv.indexOf(`--bind ${dir} ${dir}`)); // the home first, then what goes back in it
  });

  it("makes an engine's folder where the job sees it: the real one under a bound cache (PEN-6890)", () => {
    const taskHome = { home: "/state/homes/PEN-1", binds: ["/home/u/.cache", "/home/u/pennyworth/tasks/PEN-1"], readOnly: [] };
    assert.equal(hostPath("/home/u/.cache/opencode", taskHome, "/home/u"), "/home/u/.cache/opencode");
    assert.equal(hostPath("/home/u/.local/share/opencode", taskHome, "/home/u"), "/state/homes/PEN-1/.local/share/opencode");
    assert.equal(hostPath("/home/u/.cache/opencode", undefined, "/home/u"), "/home/u/.cache/opencode");
  });

  it("maps paths inside the job to the task's home on the host", () => {
    assert.equal(outside("/state/homes/PEN-1", "/home/u/.claude-pennyworth", "/home/u"), "/state/homes/PEN-1/.claude-pennyworth");
    assert.equal(outside("/state/homes/PEN-1", "/nix/store/x", "/home/u"), "/nix/store/x");
  });

  it("gives the home git's identity and Codex's sign-in, and brings this task's Claude sessions once", () => {
    const dir = mkdtempSync(join(tmpdir(), "prep-"));
    const real = join(dir, "real");
    const gitconfig = join(dir, "gitconfig");
    writeFileSync(gitconfig, "[user]\n\tname = Some One\n\temail = one@example.com\n");
    const env = { GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL, CODEX_HOME: process.env.CODEX_HOME };
    process.env.GIT_CONFIG_GLOBAL = gitconfig;
    process.env.CODEX_HOME = join(real, ".codex");
    try {
      mkdirSync(join(real, ".codex"), { recursive: true });
      writeFileSync(join(real, ".codex", "auth.json"), '{"tokens":"one"}');
      const worktree = join(real, "pennyworth", "tasks", "PEN-7-thing");
      const shared = join(dir, "claude");
      const mine = worktree.replace(/[^A-Za-z0-9]/g, "-");
      for (const p of [mine, `${mine}-repo`, "-home-other-PEN-8"]) mkdirSync(join(shared, "projects", p), { recursive: true });
      writeFileSync(join(shared, "projects", mine, "s1.jsonl"), "{}");
      const cfg = { stateDir: join(dir, "state"), claudeConfigDir: shared };
      const { home, claudeConfigDir } = prepareHome(cfg, worktree, { real });
      assert.equal(home, homeOf(cfg, worktree));
      assert.equal(claudeConfigDir, join(real, ".claude-pennyworth"));
      assert.match(readFileSync(join(home, ".gitconfig"), "utf8"), /name = Some One\n\temail = one@example.com/);
      assert.equal(readFileSync(join(home, ".codex", "auth.json"), "utf8"), '{"tokens":"one"}');
      assert.ok(existsSync(join(home, ".claude-pennyworth", "projects", mine, "s1.jsonl")));
      assert.ok(existsSync(join(home, ".claude-pennyworth", "projects", `${mine}-repo`)));
      assert.ok(!existsSync(join(home, ".claude-pennyworth", "projects", "-home-other-PEN-8"))); // another task's stays out
    } finally {
      for (const [k, v] of Object.entries(env)) v === undefined ? delete process.env[k] : (process.env[k] = v);
    }
  });

  it("writes a refreshed Codex sign-in back to the runner's own at once", () => {
    const dir = mkdtempSync(join(tmpdir(), "auth-"));
    const real = join(dir, "real");
    const before = process.env.CODEX_HOME;
    process.env.CODEX_HOME = join(real, ".codex");
    try {
      mkdirSync(join(real, ".codex"), { recursive: true });
      mkdirSync(join(dir, "home", ".codex"), { recursive: true });
      writeFileSync(join(real, ".codex", "auth.json"), '{"refresh":"old"}');
      writeFileSync(join(dir, "home", ".codex", "auth.json"), '{"refresh":"old"}');
      const stop = syncCodexAuth(join(dir, "home"), { real, every: 60_000 });
      writeFileSync(join(dir, "home", ".codex", "auth.json"), '{"refresh":"new"}');
      utimesSync(join(dir, "home", ".codex", "auth.json"), new Date(), new Date(Date.now() + 5000));
      stop();
      assert.equal(readFileSync(join(real, ".codex", "auth.json"), "utf8"), '{"refresh":"new"}');
    } finally {
      before === undefined ? delete process.env.CODEX_HOME : (process.env.CODEX_HOME = before);
    }
  });

  it("brings a Codex session saved in the shared folder into the task's home", () => {
    const dir = mkdtempSync(join(tmpdir(), "sess-"));
    const real = join(dir, "real");
    const before = process.env.CODEX_HOME;
    process.env.CODEX_HOME = join(real, ".codex");
    try {
      mkdirSync(join(real, ".codex", "sessions", "2026", "11", "29"), { recursive: true });
      writeFileSync(join(real, ".codex", "sessions", "2026", "11", "29", "rollout-abc123.jsonl"), "{}");
      bringCodexSession(join(dir, "home"), "abc123", real);
      assert.ok(existsSync(join(dir, "home", ".codex", "sessions", "2026", "11", "29", "rollout-abc123.jsonl")));
    } finally {
      before === undefined ? delete process.env.CODEX_HOME : (process.env.CODEX_HOME = before);
    }
  });
});
