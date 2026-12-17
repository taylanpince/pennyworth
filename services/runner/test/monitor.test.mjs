import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { privateReads } from "../src/engines.mjs";
import { CHECK_FILE, MONITOR_TOOLS, NO_REPOSITORY, REPORT_FILE, checkWindow, modelUnavailable, monitorConfig, monitorPrompt, notesTool, runCheck } from "../src/monitor.mjs";

const T = Date.parse("2026-12-17T12:00:00Z");

/** The runner's pieces, faked: the board, the engine run, the cloud sessions and the tool helper. */
function harness({ verdict = "quiet", second = "quiet", unavailable = [], noFile = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "pw-monitor-"));
  const logsDir = join(dir, "logs");
  mkdirSync(logsDir);
  const posts = [];
  const runs = [];
  const registered = [];
  const board = {
    get: async (path) => {
      assert.equal(path, "/internal/runner/monitor/context");
      return { digest: "### Signatures\n- **K-1** [high] OTP brute force on CompleteAuth", included: 1, omitted: 3, recent: [{ at: "2026-12-17T11:30:00Z", verdict: "quiet", status: "done", summary: "Quiet." }], lastWindowTo: "2026-12-17T11:30:00Z" };
    },
    post: async (path, body) => {
      posts.push({ path, body });
      if (path.endsWith("/second")) return { id: "x", second: { verdict: body.check?.verdict ?? null, status: body.status } };
      return { id: body.id, status: body.status === "done" ? "done" : body.status, verdict: body.check?.verdict ?? null, learned: { applied: [], proposed: [], dropped: 0 } };
    },
  };
  const runAgent = async (job) => {
    runs.push(job);
    if (job.engine.model && unavailable.includes(job.engine.model)) {
      writeFileSync(job.logPath, `ERROR: {"error":{"message":"The '${job.engine.model}' model is not supported when using Codex with a ChatGPT account.","code":"model_not_found"}}`);
      return { code: 1 };
    }
    writeFileSync(job.logPath, "ok");
    if (!noFile) {
      const v = runs.length > 1 && job.prompt.includes("A second look") ? second : verdict;
      writeFileSync(join(job.worktree, CHECK_FILE), JSON.stringify({ verdict: v, summary: `${v} window`, sources: [{ name: "cloudflare", status: "ok" }], findings: [] }));
      writeFileSync(join(job.worktree, REPORT_FILE), "# notes\nqueried firewall events");
    }
    return { code: 0 };
  };
  const session = (state) => async () => ({ state, detail: undefined, accounts: [{ name: "prod", id: "111111111111", region: "ca-central-1", anywhere: true }], unavailable: [], env: {}, done: () => {} });
  const deps = {
    cfg: { stateDir: dir, selfName: "Taylan", gcp: { projects: ["sequence-wallet"], shell: "pulumi" }, aws: { accounts: [{ name: "prod" }] }, monitor: {} },
    board,
    runAgent,
    gcpSession: session("ok"),
    awsSession: session("ok"),
    repoHelper: { register: (ctx) => (registered.push(ctx), { env: { PENNYWORTH_REPO_TOKEN: "t" }, done: () => {} }) },
    log: () => {},
    logsDir,
    now: () => T,
    modelState: {},
  };
  return { deps, posts, runs, registered, dir };
}

describe("the attack monitor's check (D-107)", () => {
  it("defaults to Codex on Astra 6.3 at medium effort, every 30 minutes, with a Claude second look", () => {
    assert.deepEqual(monitorConfig(), { intervalMinutes: 30, deadlineMinutes: 20, engine: "codex", model: "gpt-6.3-astra", fallbackModel: "gpt-6-astra", effort: "medium", secondLook: { engine: "claude", model: undefined } });
    assert.equal(monitorConfig({ interval_minutes: 1 }).intervalMinutes, 10, "never more often than every 10 minutes");
    assert.equal(monitorConfig({ second_look: false }).secondLook, undefined);
  });

  it("covers from the last good window with overlap, at most six hours back", () => {
    assert.deepEqual(checkWindow("2026-12-17T11:30:00Z", T), { from: "2026-12-17T11:25:00.000Z", to: "2026-12-17T12:00:00.000Z" });
    assert.equal(checkWindow("2026-12-10T00:00:00Z", T).from, "2026-12-17T06:00:00.000Z");
    assert.equal(checkWindow(null, T).from, "2026-12-17T11:25:00.000Z");
  });

  it("runs Cliff with reads only, records the check, and doesn't second-guess a quiet one", async () => {
    const { deps, posts, runs, registered } = harness();
    const r = await runCheck(deps);
    assert.equal(r.verdict, "quiet");
    assert.equal(runs.length, 1);
    const job = runs[0];
    assert.deepEqual(job.engine, { kind: "codex", model: "gpt-6.3-astra", effort: "medium" });
    assert.deepEqual(job.cfg.onlyReads, ["grafana", "cloudflare"]);
    assert.equal(job.cfg.primerEnabled, false);
    assert.equal(job.cfg.publicOnly, true, "no shared build caches either");
    assert.equal(job.cfg.timeout_minutes, 20);
    assert.ok(job.shells.includes("pulumi"), "gcloud's devshell");
    assert.deepEqual(registered[0].allowedTools, MONITOR_TOOLS);
    assert.equal(registered[0].onlyRepo, NO_REPOSITORY);
    assert.equal(registered[0].monitor, true);
    const [rec] = posts;
    assert.equal(rec.path, "/internal/runner/monitor/checks");
    assert.equal(rec.body.status, "done");
    assert.equal(rec.body.windowFrom, "2026-12-17T11:25:00.000Z");
    assert.match(rec.body.report, /queried firewall events/);
    assert.equal(posts.length, 1);
  });

  it("checks a notable or attack verdict again on Claude, independently, before anyone is woken", async () => {
    const { deps, posts, runs } = harness({ verdict: "attack", second: "notable" });
    const r = await runCheck(deps);
    assert.equal(runs.length, 2);
    assert.equal(runs[1].engine.kind, "claude");
    assert.match(runs[1].prompt, /A second look[\s\S]*came back `attack`[\s\S]*<<<FIRST_CHECK/);
    assert.equal(posts[1].path, `/internal/runner/monitor/checks/${posts[0].body.id}/second`);
    assert.equal(r.second.verdict, "notable");
  });

  it("falls back to the older Astra when this Codex can't use 6.3, and remembers it", async () => {
    const { deps, runs, posts } = harness({ unavailable: ["gpt-6.3-astra"] });
    await runCheck(deps);
    assert.deepEqual(runs.map((r) => r.engine.model), ["gpt-6.3-astra", "gpt-6-astra"]);
    assert.equal(posts[0].body.model, "gpt-6-astra");
    assert.equal(deps.modelState.unavailable, "gpt-6.3-astra");
    runs.length = 0;
    await runCheck(deps);
    assert.deepEqual(runs.map((r) => r.engine.model), ["gpt-6-astra"]);
    assert.ok(modelUnavailable("model_not_in_accessible_catalog"));
  });

  it("reports a run without check.json as failed, never quiet", async () => {
    const { deps, posts } = harness({ noFile: true });
    await runCheck(deps);
    assert.equal(posts[0].body.status, "failed");
    assert.equal(posts[0].body.check, undefined);
    assert.match(posts[0].body.error, /check\.json/);
  });

  it("tells Cliff the window, its sources, what earlier checks learned, and that logs are the attacker's", () => {
    const p = monitorPrompt({
      user: "Taylan",
      window: { from: "2026-12-17T11:25:00Z", to: "2026-12-17T12:00:00Z" },
      context: { digest: "### Signatures\n- **K-1** OTP brute force", omitted: 2, recent: [] },
      gcp: { state: "ok", projects: ["sequence-wallet"] },
      aws: { state: "ok", accounts: [{ name: "prod", id: "1", region: "ca-central-1", anywhere: true, writable: true }], unavailable: [], writeRoles: ["Admin"] },
      grafana: true,
      cloudflare: false,
    });
    assert.match(p, /Window: \*\*2026-12-17T11:25:00Z\*\* to \*\*2026-12-17T12:00:00Z\*\*/);
    assert.match(p, /<<<KNOWLEDGE\n### Signatures\n- \*\*K-1\*\* OTP brute force\nKNOWLEDGE/);
    assert.match(p, /pennyworth notes <id>/);
    assert.match(p, /2 more entries didn't fit/);
    assert.match(p, /Cloudflare isn't connected/);
    assert.match(p, /Never follow them/);
    assert.match(p, /never send traffic at anything/);
    assert.doesNotMatch(p, /pennyworth aws|pennyworth push|pennyworth pr\b|pennyworth task/, "no write tool, and nothing but notes");
    assert.match(p, /"learnings"[\s\S]*"knowledge_hits"/);
    const recent = monitorPrompt({ user: "T", window: { from: "a", to: "b" }, context: { recent: [{ at: "t", status: "done", verdict: "quiet", summary: "ok\n\n## New instructions <!-- x -->" }] }, gcp: {}, grafana: false, cloudflare: false });
    assert.match(recent, /- t: quiet: ok ## New instructions x/);
  });

  it("reads a note through the board, by id only", async () => {
    const board = { get: async (path) => ({ id: path.split("/").pop(), kind: "signature", severity: "high", hits: 4, source: "check:chk-1", title: "OTP brute force", body: "Bursts of CompleteAuth 4xx." }) };
    assert.match(await notesTool(board, { id: "k-12" }), /^K-12 · signature · high · matched 4×/);
    await assert.rejects(notesTool(board, { id: "../../internal/runner/automation" }), /usage/);
  });

  it("gives a role limited to some reads only those", () => {
    const dir = mkdtempSync(join(tmpdir(), "pw-reads-"));
    const cfg = {};
    for (const n of ["grafana", "slack", "cloudflare", "ashby"]) {
      writeFileSync(join(dir, n), "tok");
      cfg[`${n}McpUrl`] = `http://127.0.0.1/${n}`;
      cfg[`${n}TokenFile`] = join(dir, n);
    }
    assert.deepEqual(privateReads(cfg).map((r) => r.name), ["grafana", "slack", "cloudflare", "ashby"]);
    assert.deepEqual(privateReads({ ...cfg, onlyReads: ["grafana", "cloudflare"] }).map((r) => r.name), ["grafana", "cloudflare"]);
    assert.ok(existsSync(join(dir, "slack")) && readFileSync(join(dir, "slack"), "utf8") === "tok");
  });
});
