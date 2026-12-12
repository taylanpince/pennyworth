import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { pruneCache, pruneWorkspaces, workspaceExpired } from "../src/prune.mjs";

const DAY = 24 * 60 * 60 * 1000;
const now = Date.parse("2026-12-04T12:00:00Z");
const ago = (days) => new Date(now - days * DAY).toISOString();

describe("disk pruning (D-89)", () => {
  it("expires a workspace only when Paperclip says closed and everything has been quiet for the period", () => {
    const task = { updated_at: ago(30) };
    assert.equal(workspaceExpired({ status: "done", completedAt: ago(20), updatedAt: ago(20) }, task, { days: 14, now }), true);
    assert.equal(workspaceExpired({ status: "cancelled", cancelledAt: ago(15), updatedAt: ago(15) }, task, { days: 14, now }), true);
    assert.equal(workspaceExpired({ status: "in_progress", updatedAt: ago(90) }, task, { days: 14, now }), false);
    assert.equal(workspaceExpired({ status: "todo", updatedAt: ago(90) }, task, { days: 14, now }), false);
    // A comment on the closed task, or a job since, keeps it.
    assert.equal(workspaceExpired({ status: "done", completedAt: ago(20), updatedAt: ago(20), lastActivityAt: ago(2) }, task, { days: 14, now }), false);
    assert.equal(workspaceExpired({ status: "done", completedAt: ago(20), updatedAt: ago(20) }, { updated_at: ago(3) }, { days: 14, now }), false);
    assert.equal(workspaceExpired(undefined, task, { days: 14, now }), false);
  });

  it("removes closed tasks' workspaces and homes, and keeps open, busy and unreadable ones", async () => {
    const dir = mkdtempSync(join(tmpdir(), "prune-"));
    const cfg = { stateDir: join(dir, "state") };
    const make = (id) => {
      const workspace = join(dir, "tasks", id);
      mkdirSync(join(workspace, "repo", ".git"), { recursive: true });
      mkdirSync(join(cfg.stateDir, "homes", id), { recursive: true });
      return { issue_id: id, identifier: id, workspace, updated_at: ago(30) };
    };
    const tasks = ["PEN-1", "PEN-2", "PEN-3", "PEN-4"].map(make);
    tasks.push({ issue_id: "PEN-5", identifier: "PEN-5", workspace: join(dir, "tasks", "PEN-5"), updated_at: ago(30) }); // already gone
    const issues = {
      "PEN-1": { status: "done", completedAt: ago(20), updatedAt: ago(20) },
      "PEN-2": { status: "todo", updatedAt: ago(40) },
      "PEN-3": { status: "done", completedAt: ago(20), updatedAt: ago(20) },
      "PEN-5": { status: "done", completedAt: ago(20), updatedAt: ago(20) },
    };
    const forgotten = [];
    const removed = await pruneWorkspaces({
      cfg,
      tasks,
      issue: async (id) => {
        if (!issues[id]) throw new Error("Paperclip unavailable");
        return issues[id];
      },
      busy: (id) => id === "PEN-3",
      forget: (id) => forgotten.push(id),
      days: 14,
      now,
    });
    assert.deepEqual(removed, ["PEN-1"]);
    assert.deepEqual(forgotten, ["PEN-1"]);
    assert.equal(existsSync(tasks[0].workspace), false);
    assert.equal(existsSync(join(cfg.stateDir, "homes", "PEN-1")), false);
    for (const t of tasks.slice(1, 4)) assert.equal(existsSync(t.workspace), true, t.identifier);
    assert.equal(existsSync(join(cfg.stateDir, "homes", "PEN-4")), true);
  });

  it("skips a workspace it can't remove and goes on with the rest", async () => {
    // A job's container can leave files only root may delete (a __pycache__ from `docker compose run`):
    // that one workspace stays, and every other closed task's still goes, pass after pass.
    const dir = mkdtempSync(join(tmpdir(), "prune-"));
    const cfg = { stateDir: join(dir, "state") };
    const make = (id) => {
      const workspace = join(dir, "tasks", id);
      mkdirSync(join(workspace, "repo", ".git"), { recursive: true });
      mkdirSync(join(cfg.stateDir, "homes", id), { recursive: true });
      return { issue_id: id, identifier: id, workspace, updated_at: ago(30) };
    };
    const tasks = ["PEN-1", "PEN-2"].map(make);
    const locked = join(tasks[0].workspace, "repo", "__pycache__");
    mkdirSync(locked);
    writeFileSync(join(locked, "x.pyc"), "");
    chmodSync(locked, 0o555);
    const logged = [];
    try {
      const removed = await pruneWorkspaces({
        cfg,
        tasks,
        issue: async () => ({ status: "done", completedAt: ago(20), updatedAt: ago(20) }),
        days: 14,
        now,
        log: (msg, fields) => logged.push({ msg, ...fields }),
      });
      assert.deepEqual(removed, ["PEN-2"]);
      assert.equal(existsSync(tasks[1].workspace), false);
      assert.ok(logged.some((l) => l.issue === "PEN-1" && /couldn't remove/.test(l.msg)), JSON.stringify(logged));
    } finally {
      chmodSync(locked, 0o755);
    }
  });

  it("removes cache clones nothing has fetched for the period", () => {
    const workDir = mkdtempSync(join(tmpdir(), "cache-"));
    const clone = (slug, days) => {
      const git = join(workDir, "repos", slug, ".git");
      mkdirSync(git, { recursive: true });
      writeFileSync(join(git, "FETCH_HEAD"), "");
      const t = (now - days * DAY) / 1000;
      utimesSync(join(git, "FETCH_HEAD"), t, t);
    };
    clone("org/old", 45);
    clone("org/fresh", 3);
    clone("lone/old", 60);
    assert.deepEqual(pruneCache({ workDir, days: 30, now }).sort(), ["lone/old", "org/old"]);
    assert.equal(existsSync(join(workDir, "repos", "org", "fresh")), true);
    assert.equal(existsSync(join(workDir, "repos", "org", "old")), false);
    assert.equal(existsSync(join(workDir, "repos", "lone")), false); // an empty org folder goes too
  });
});
