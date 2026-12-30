import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { privateReads } from "../src/engines.mjs";
import { CHECK_FILE, MONITOR_TOOLS, NO_REPOSITORY, REPORT_FILE, checkWindow, modelUnavailable, monitorConfig, monitorPrompt, notesTool, pollReceipts, probesConfig, runCheck, worstSeries } from "../src/monitor.mjs";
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
  // The board's floor (D-112), as the real route applies it: a breached probe makes a check at least notable.
  let lastProbes = [];
  const floor = (v, probes) => (probes.some((p) => p.status === "ok" && p.series.some((s) => (p.above !== undefined ? s.value > p.above : s.value < p.below))) && (v === null || v === "quiet") ? "notable" : v);
  const board = {
    get: async (path) => {
      assert.equal(path, "/internal/runner/monitor/context");
      return { digest: "### Signatures\n- **K-1** [high] OTP brute force on CompleteAuth", included: 1, omitted: 3, recent: [{ at: "2026-12-17T11:30:00Z", verdict: "quiet", status: "done", summary: "Quiet." }], lastWindowTo: "2026-12-17T11:30:00Z" };
    },
    post: async (path, body) => {
      if (path === "/internal/runner/monitor/sweep") return { alerts: [], settled: [] };
      posts.push({ path, body });
      if (path.endsWith("/second")) return { id: "x", second: { verdict: floor(body.check?.verdict ?? null, lastProbes), status: body.status } };
      if (path.endsWith("/settle")) return { alerts, opened: alerts.map((a) => a.identifier).filter(Boolean), updated: [] };
      if (path.endsWith("/receipt") || path.endsWith("/sent")) return { ok: true };
      lastProbes = body.probes ?? [];
      return { id: body.id, status: body.status === "done" ? "done" : body.status, verdict: floor(body.check?.verdict ?? null, lastProbes), learned: { applied: [], proposed: [], dropped: 0 } };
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
    assert.deepEqual(monitorConfig(), { intervalMinutes: 30, deadlineMinutes: 20, engine: "codex", model: "gpt-6.3-astra", fallbackModel: "gpt-6-astra", effort: "medium", secondLook: { engine: "claude", model: undefined }, boardUrl: undefined, probes: { list: [], skipped: [] } });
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
    // An open incident can't cover a drain: the attacker may hide behind it, or be its cause.
    assert.match(monitorPrompt({ ...base, incidentio: true }), /never explains away money going out/);
    assert.doesNotMatch(monitorPrompt({ ...base, incidentio: true }), /likely that, not an attack/);
  });

  it("tells Cliff that money going out is an attack, even when every request is valid", () => {
    const p = monitorPrompt({ user: "T", window: { from: "a", to: "b" }, context: {}, gcp: {}, grafana: true, cloudflare: true });
    assert.match(p, /Money going out is an attack surface too/);
    assert.match(p, /resource-drain/);
    assert.match(p, /balance\|sender\|gas/, "where to look in Grafana");
    assert.doesNotMatch(p, /<<<CODE_QUERIES/, "no probes configured, no block");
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

describe("the monitor's probes: code's PromQL over each window (D-112)", () => {
  const drain = { name: "relayer float burned per hour", datasource: "grafanacloud-prom", expr: "sum by (app) (x)", above: 0.01, what: "share of the sender balance spent in the last hour" };

  it("takes probes with one threshold each, and skips the rest with the reason", () => {
    const { list, skipped } = probesConfig([
      drain,
      { ...drain, name: "Relayer float burned per hour" },
      { ...drain, name: "both", below: 1 },
      { ...drain, name: "none", above: undefined },
      { ...drain, name: "bad\nname" },
      { ...drain, name: "ds", datasource: "a b" },
      { ...drain, name: "low tx", above: undefined, below: 5 },
    ]);
    assert.deepEqual(
      list.map((p) => [p.name, p.above, p.below]),
      [
        ["relayer float burned per hour", 0.01, undefined],
        ["low tx", undefined, 5],
      ],
    );
    assert.deepEqual(
      skipped.map((s) => s.why),
      ["a name used twice", "exactly one of above or below, a number", "exactly one of above or below, a number", "a name of up to 60 letters, digits, spaces and . : / ( ) % - _", "a Prometheus datasource uid"],
    );
    assert.deepEqual(probesConfig("nope"), { list: [], skipped: [] });
    assert.equal(monitorConfig({ probes: [drain] }).probes.list.length, 1);
  });

  it("reads each series' worst value in the window, worst first", () => {
    const text = JSON.stringify({
      data: [
        { metric: { app: "relayer-mainnet" }, values: [[1798477200, "0.0005"], [1798484400, "0.047"]] },
        { metric: { app: "relayer-polygon" }, values: [[1798625700, "0.0136"], [1798626600, "0.358"], [1798627500, "NaN"]] },
      ],
    });
    assert.deepEqual(worstSeries(text, drain), [
      { labels: "app=relayer-polygon", value: 0.358, at: "2026-12-30T10:30:00.000Z" },
      { labels: "app=relayer-mainnet", value: 0.047, at: "2026-12-28T19:00:00.000Z" },
    ]);
    assert.deepEqual(worstSeries(text, { below: 1 }).map((s) => s.value), [0.0005, 0.0136]);
    assert.deepEqual(worstSeries(JSON.stringify({ data: [{ metric: {}, value: [1798477200, "3"] }] }), drain), [{ labels: "(no labels)", value: 3, at: "2026-12-28T17:00:00.000Z" }]);
  });

  it("runs them through the Grafana proxy before Cliff, hands him the numbers and the board the results", async () => {
    const { deps, posts, runs, dir } = harness({ verdict: "quiet" });
    writeFileSync(join(dir, "grafana_mcp_token"), "gt\n");
    deps.cfg.grafanaTokenFile = join(dir, "grafana_mcp_token");
    deps.cfg.grafanaMcpUrl = "http://127.0.0.1:3124/mcp";
    deps.cfg.monitor = { probes: [drain, { ...drain, name: "broken", expr: "oops(" }] };
    const calls = [];
    deps.fetchImpl = async (url, init) => {
      const body = JSON.parse(init.body);
      calls.push({ url, auth: init.headers.authorization, body });
      if (body.method === "initialize") return Response.json({ jsonrpc: "2.0", id: body.id, result: {} });
      if (body.params.arguments.expr === "oops(") return Response.json({ jsonrpc: "2.0", id: body.id, result: { isError: true, content: [{ type: "text", text: "parse error" }] } });
      const data = [{ metric: { app: "relayer-polygon", "<!-- x -->": "y" }, values: [[1798626600, "0.358"]] }, { metric: { app: "relayer-base" }, values: [[1798626600, "0.0001"]] }];
      return Response.json({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: JSON.stringify({ data }) }] } });
    };
    await runCheck(deps);
    const query = calls.find((c) => c.body.method === "tools/call" && c.body.params.arguments.expr === "sum by (app) (x)");
    assert.equal(query.url, "http://127.0.0.1:3124/mcp");
    assert.equal(query.auth, "Bearer gt");
    assert.deepEqual(query.body.params, {
      name: "query_prometheus",
      arguments: { datasourceUid: "grafanacloud-prom", expr: "sum by (app) (x)", queryType: "range", startTime: "2026-12-17T11:25:00.000Z", endTime: "2026-12-17T12:00:00.000Z", stepSeconds: 60 },
    });
    // Cliff gets the numbers, with the probe's breach marked and the query to start from.
    assert.match(runs[0].prompt, /<<<CODE_QUERIES\n- relayer float burned per hour \(share of the sender balance spent in the last hour\), breach above 0\.01: BREACHED\n  - app=relayer-polygon, x =y: 0\.358 at 2026-12-30T10:30:00\.000Z \(over the line\)/);
    assert.match(runs[0].prompt, /- broken[^\n]*: FAILED: parse error/);
    assert.match(runs[0].prompt, /query \(grafanacloud-prom\): sum by \(app\) \(x\)/);
    assert.doesNotMatch(runs[0].prompt.split("<<<CODE_QUERIES")[1], /<!--/, "no markers from labels");
    // The board gets code's results, to decide the floor itself.
    const [rec] = posts;
    assert.deepEqual(rec.body.probes, [
      { name: "relayer float burned per hour", above: 0.01, status: "ok", series: [{ labels: "app=relayer-polygon, x =y", value: 0.358, at: "2026-12-30T10:30:00.000Z" }, { labels: "app=relayer-base", value: 0.0001, at: "2026-12-30T10:30:00.000Z" }] },
      { name: "broken", above: 0.01, status: "failed", error: "parse error", series: [] },
    ]);
  });

  it("reports a probe whose query matches no series as failed, not within (Linus's review)", async () => {
    const { deps, posts, runs, dir } = harness({ verdict: "quiet" });
    writeFileSync(join(dir, "grafana_mcp_token"), "gt\n");
    deps.cfg.grafanaTokenFile = join(dir, "grafana_mcp_token");
    deps.cfg.grafanaMcpUrl = "http://127.0.0.1:3124/mcp";
    deps.cfg.monitor = { probes: [drain] };
    deps.fetchImpl = async (_url, init) => {
      const body = JSON.parse(init.body);
      if (body.method === "initialize") return Response.json({ jsonrpc: "2.0", id: body.id, result: {} });
      return Response.json({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: JSON.stringify({ data: [], warnings: [] }) }] } });
    };
    await runCheck(deps);
    assert.deepEqual(posts[0].body.probes, [{ name: drain.name, above: 0.01, status: "failed", error: "no data: the query matched no series in the window", series: [] }]);
    assert.match(runs[0].prompt, /FAILED: no data/);
  });

  it("sends a skipped entry to the board as a failed probe, so a config typo is a blind spot (Linus's review)", async () => {
    const { deps, posts } = harness();
    deps.cfg.monitor = { probes: [drain, { ...drain, name: "no threshold", above: undefined }] };
    deps.fetchImpl = async () => assert.fail("no token, no call");
    await runCheck(deps);
    assert.deepEqual(posts[0].body.probes, [
      { name: drain.name, above: 0.01, status: "failed", error: "Grafana isn't connected", series: [] },
      { name: "no threshold (skipped)", status: "failed", error: "not run: the entry needs exactly one of above or below, a number", series: [] },
    ]);
  });

  it("never sends the board more than 20 probes, skipped entries included (Linus's review)", async () => {
    const { deps, posts } = harness();
    deps.cfg.monitor = { probes: [...Array.from({ length: 21 }, (_, i) => ({ ...drain, name: `p${i}` })), { ...drain, name: "typo", above: undefined }] };
    deps.fetchImpl = async () => assert.fail("no token, no call");
    await runCheck(deps);
    assert.equal(posts[0].body.probes.length, 20);
    assert.deepEqual(posts[0].body.probes.map((p) => p.name), Array.from({ length: 20 }, (_, i) => `p${i}`));
  });

  it("gets the floored verdict back from the board and asks the second look on a breach", async () => {
    const { deps, runs, dir } = harness({ verdict: "quiet", second: "attack" });
    writeFileSync(join(dir, "grafana_mcp_token"), "gt\n");
    deps.cfg.grafanaTokenFile = join(dir, "grafana_mcp_token");
    deps.cfg.grafanaMcpUrl = "http://127.0.0.1:3124/mcp";
    deps.cfg.monitor = { probes: [drain] };
    deps.fetchImpl = async (_url, init) => {
      const body = JSON.parse(init.body);
      if (body.method === "initialize") return Response.json({ jsonrpc: "2.0", id: body.id, result: {} });
      return Response.json({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: JSON.stringify({ data: [{ metric: { app: "relayer-polygon" }, values: [[1798626600, "0.358"]] }] }) }] } });
    };
    await runCheck(deps);
    assert.equal(runs.length, 2, "Cliff said quiet, the breach made it notable, so the second look ran");
    assert.match(runs[1].prompt, /A second look/);
  });

  it("reports every probe failed when Grafana isn't connected, and runs Cliff anyway", async () => {
    const { deps, posts, runs } = harness();
    deps.cfg.monitor = { probes: [drain] };
    deps.fetchImpl = async () => assert.fail("no token, no call");
    await runCheck(deps);
    assert.equal(runs.length, 1);
    assert.deepEqual(posts[0].body.probes, [{ name: drain.name, above: 0.01, status: "failed", error: "Grafana isn't connected", series: [] }]);
  });

  it("sends no probes when none are configured", async () => {
    const { deps, posts } = harness();
    await runCheck(deps);
    assert.equal(posts[0].body.probes, undefined);
  });
});
