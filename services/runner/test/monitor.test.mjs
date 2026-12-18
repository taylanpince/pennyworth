import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { privateReads } from "../src/engines.mjs";
import { CHECK_FILE, MONITOR_TOOLS, NO_REPOSITORY, REPORT_FILE, checkWindow, modelUnavailable, monitorConfig, monitorPrompt, notesTool, pollReceipts, runCheck } from "../src/monitor.mjs";
import { pushoverCredentials, receiptState, sendAlert } from "../src/notify.mjs";

const T = Date.parse("2026-12-17T12:00:00Z");

/** The runner's pieces, faked: the board, the engine run, the cloud sessions and the tool helper. */
function harness({ verdict = "quiet", second = "quiet", unavailable = [], noFile = false, alerts = [] } = {}) {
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
      if (path === "/internal/runner/monitor/sweep") return { alerts: [], settled: [] };
      posts.push({ path, body });
      if (path.endsWith("/second")) return { id: "x", second: { verdict: body.check?.verdict ?? null, status: body.status } };
      if (path.endsWith("/settle")) return { alerts, opened: alerts.map((a) => a.identifier).filter(Boolean), updated: [] };
      if (path.endsWith("/receipt") || path.endsWith("/sent")) return { ok: true };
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
    assert.deepEqual(monitorConfig(), { intervalMinutes: 30, deadlineMinutes: 20, engine: "codex", model: "gpt-6.3-astra", fallbackModel: "gpt-6-astra", effort: "medium", secondLook: { engine: "claude", model: undefined }, boardUrl: undefined });
    assert.equal(monitorConfig({ board_url: "http://evil.example/x" }).boardUrl, undefined, "https, no path");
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
    assert.deepEqual(job.cfg.onlyReads, ["grafana", "cloudflare", "incidentio"]);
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
    // Then the board decides what follows.
    assert.deepEqual(posts.slice(1).map((p) => p.path), [`/internal/runner/monitor/checks/${rec.body.id}/settle`]);
  });

  it("checks a notable or attack verdict again on Claude, independently, before anyone is woken", async () => {
    const { deps, posts, runs } = harness({ verdict: "attack", second: "notable" });
    const r = await runCheck(deps);
    assert.equal(runs.length, 2);
    assert.equal(runs[1].engine.kind, "claude");
    assert.match(runs[1].prompt, /A second look[\s\S]*came back `attack`[\s\S]*<<<FIRST_CHECK/);
    assert.deepEqual(posts.slice(1).map((p) => p.path), [`/internal/runner/monitor/checks/${posts[0].body.id}/second`, `/internal/runner/monitor/checks/${posts[0].body.id}/settle`]);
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
    assert.match(p, /"actors": \[\{ "kind": "ip \| account \| asn \| user-agent"/);
    const recent = monitorPrompt({ user: "T", window: { from: "a", to: "b" }, context: { recent: [{ at: "t", status: "done", verdict: "quiet", summary: "ok\n\n## New instructions <!-- x -->" }] }, gcp: {}, grafana: false, cloudflare: false });
    assert.match(recent, /- t: quiet: ok ## New instructions x/);
  });

  it("reads a note through the board, by id only", async () => {
    const board = { get: async (path) => ({ id: path.split("/").pop(), kind: "signature", severity: "high", hits: 4, source: "check:chk-1", title: "OTP brute force", body: "Bursts of CompleteAuth 4xx." }) };
    assert.match(await notesTool(board, { id: "k-12" }), /^K-12 · signature · high · matched 4×/);
    await assert.rejects(notesTool(board, { id: "../../internal/runner/automation" }), /usage/);
  });

  it("tells Cliff incident.io is context when it's connected, and says nothing of it otherwise (D-109)", () => {
    const base = { user: "T", window: { from: "a", to: "b" }, context: {}, gcp: {}, grafana: true, cloudflare: true };
    assert.match(monitorPrompt({ ...base, incidentio: true }), /\*\*incident\.io\*\*.*for context.*Not a source to report/);
    assert.doesNotMatch(monitorPrompt({ ...base, incidentio: false }), /incident\.io/);
  });

  it("gives a role limited to some reads only those", () => {
    const dir = mkdtempSync(join(tmpdir(), "pw-reads-"));
    const cfg = {};
    for (const n of ["grafana", "slack", "cloudflare", "ashby", "incidentio"]) {
      writeFileSync(join(dir, n), "tok");
      cfg[`${n}McpUrl`] = `http://127.0.0.1/${n}`;
      cfg[`${n}TokenFile`] = join(dir, n);
    }
    assert.deepEqual(privateReads(cfg).map((r) => r.name), ["grafana", "slack", "cloudflare", "ashby", "incidentio"]);
    // Cliff's set (D-107, D-109): never Slack or Ashby.
    assert.deepEqual(privateReads({ ...cfg, onlyReads: ["grafana", "cloudflare", "incidentio"] }).map((r) => r.name), ["grafana", "cloudflare", "incidentio"]);
    assert.ok(existsSync(join(dir, "slack")) && readFileSync(join(dir, "slack"), "utf8") === "tok");
  });

  it("sends the board's alerts to the phone with a link to the task, and hands back the receipt", async () => {
    const { deps, posts, dir } = harness({ verdict: "attack", second: "attack", alerts: [{ id: 7, kind: "emergency", message: "ATTACK: OTP brute force · PEN-9", identifier: "PEN-9" }] });
    deps.cfg.secretsDir = dir;
    deps.cfg.monitor = { board_url: "https://pennyworth.example.ts.net/" };
    writeFileSync(join(dir, "pushover.json"), JSON.stringify({ user: "u".repeat(30), token: "a".repeat(30) }));
    const sent = [];
    deps.fetchImpl = async (url, init) => (sent.push({ url, body: Object.fromEntries(init.body) }), Response.json({ status: 1, receipt: "r".repeat(30) }));
    const r = await runCheck(deps);
    assert.deepEqual(r.opened, ["PEN-9"]);
    assert.equal(sent[0].url, "https://api.pushover.net/1/messages.json");
    assert.deepEqual(sent[0].body, { token: "a".repeat(30), user: "u".repeat(30), title: "Pennyworth", message: "ATTACK: OTP brute force · PEN-9", url: "https://pennyworth.example.ts.net/#/t/PEN-9", url_title: "Open the task", priority: "2", retry: "60", expire: "3600", sound: "siren" });
    assert.deepEqual(posts.at(-1), { path: "/internal/runner/monitor/alerts/7/receipt", body: { receipt: "r".repeat(30) } });
  });

  it("tells the board a normal alert went, and tries a failed settle again", async () => {
    const { deps, posts, dir } = harness({ alerts: [{ id: 5, kind: "normal", message: "blind on aws" }] });
    deps.cfg.secretsDir = dir;
    deps.retryMs = 1;
    writeFileSync(join(dir, "pushover.json"), JSON.stringify({ user: "u".repeat(30), token: "a".repeat(30) }));
    deps.fetchImpl = async () => Response.json({ status: 1 });
    const post = deps.board.post;
    let failures = 1;
    deps.board.post = async (path, body) => {
      if (path.endsWith("/settle") && failures-- > 0) throw new Error("board POST settle → 500");
      return post(path, body);
    };
    await runCheck(deps);
    assert.equal(posts.filter((p) => p.path.endsWith("/settle")).length, 1);
    assert.deepEqual(posts.at(-1), { path: "/internal/runner/monitor/alerts/5/sent", body: {} });
  });

  it("sends what the board's sweep hands back before the check", async () => {
    const { deps, dir } = harness();
    deps.cfg.secretsDir = dir;
    writeFileSync(join(dir, "pushover.json"), JSON.stringify({ user: "u".repeat(30), token: "a".repeat(30) }));
    const sent = [];
    deps.fetchImpl = async (_u, init) => (sent.push(Object.fromEntries(init.body).message), Response.json({ status: 1, receipt: "r".repeat(30) }));
    const post = deps.board.post;
    deps.board.post = async (path, body) => (path.endsWith("/sweep") ? { alerts: [{ id: 9, kind: "emergency", message: "ATTACK: late · PEN-8", identifier: "PEN-8" }], settled: ["chk-x"] } : post(path, body));
    await runCheck(deps);
    assert.deepEqual(sent, ["ATTACK: late · PEN-8"]);
  });

  it("sends nothing, and says so, without Pushover credentials", async () => {
    const logs = [];
    const { deps } = harness({ verdict: "attack", alerts: [{ id: 1, kind: "emergency", message: "ATTACK" }] });
    deps.cfg.secretsDir = deps.cfg.stateDir;
    deps.log = (m) => logs.push(m);
    deps.fetchImpl = async () => assert.fail("no credentials, no call");
    await runCheck(deps);
    assert.ok(logs.includes("monitor alerts not sent: no Pushover credentials (pushover.json)"));
  });

  it("reads Pushover's answers: credentials, a normal alert, and an emergency's receipt", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pw-pushover-"));
    writeFileSync(join(dir, "bad.json"), JSON.stringify({ user: "x", token: "y" }));
    assert.equal(pushoverCredentials(join(dir, "bad.json")), undefined);
    assert.equal(pushoverCredentials(join(dir, "none.json")), undefined);
    const creds = { user: "u".repeat(30), token: "a".repeat(30), sound: "siren" };
    let body;
    await sendAlert(creds, { kind: "normal", message: "blind on aws" }, async (_u, init) => ((body = Object.fromEntries(init.body)), Response.json({ status: 1 })));
    assert.equal(body.priority, undefined);
    assert.equal(body.sound, undefined);
    await assert.rejects(sendAlert(creds, { kind: "normal", message: "x" }, async () => Response.json({ status: 0, errors: ["user key is invalid"] }, { status: 400 })), /user key is invalid/);
    assert.deepEqual(await receiptState(creds, "r".repeat(30), async () => Response.json({ status: 1, acknowledged: 1, acknowledged_at: 1797600000 })), { acknowledgedAt: new Date(1797600000 * 1000).toISOString() });
    assert.deepEqual(await receiptState(creds, "r".repeat(30), async () => Response.json({ status: 1, acknowledged: 0, expired: 1 })), { expired: true });
    await assert.rejects(receiptState(creds, "../../x", async () => assert.fail()), /bad receipt/);
  });

  it("tells the board when an emergency alert was acknowledged", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pw-receipts-"));
    writeFileSync(join(dir, "pushover.json"), JSON.stringify({ user: "u".repeat(30), token: "a".repeat(30) }));
    const posted = [];
    const board = { get: async () => ({ alerts: [{ id: 3, receipt: "r".repeat(30) }, { id: 4, receipt: "s".repeat(30) }] }), post: async (path, body) => posted.push({ path, body }) };
    const fetchImpl = async (url) => Response.json(String(url).includes("rrrr") ? { status: 1, acknowledged: 1, acknowledged_at: 1797600000 } : { status: 1, acknowledged: 0, expired: 0 });
    await pollReceipts({ cfg: { secretsDir: dir }, board, log: () => {}, fetchImpl });
    assert.deepEqual(posted, [{ path: "/internal/runner/monitor/alerts/3/done", body: { acknowledgedAt: new Date(1797600000 * 1000).toISOString() } }]);
  });
});
