import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Usage, normalizeUrl, parseArgs, renderBoard, run } from "../penny.mjs";

/** A fake board: records each request, answers from `routes` ("METHOD /path" → body or function). */
function fakeBoard(routes) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const u = new URL(url);
    const key = `${init.method} ${u.pathname}`;
    const body = init.body === undefined ? undefined : JSON.parse(init.body);
    calls.push({ key, url: u.origin, headers: init.headers, body });
    const answer = routes[key];
    if (answer === undefined) return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
    const value = typeof answer === "function" ? answer(body, calls) : answer;
    if (value instanceof Response) return value;
    return new Response(JSON.stringify(value), { status: 200 });
  };
  return { calls, fetchImpl };
}

function harness(routes, env = {}) {
  const dir = mkdtempSync(join(tmpdir(), "penny-"));
  const out = [];
  const err = [];
  const board = fakeBoard(routes);
  const go = (...argv) => run(argv, { env: { PENNY_CONFIG: join(dir, "config.json"), ...env }, stdout: (s) => out.push(s), stderr: (s) => err.push(s), fetchImpl: board.fetchImpl, pollMs: 1 });
  return { dir, out, err, calls: board.calls, go, config: () => JSON.parse(readFileSync(join(dir, "config.json"), "utf8")) };
}

const signedIn = (dir) =>
  writeFileSync(join(dir, "config.json"), JSON.stringify({ default: "home", deployments: { home: { url: "https://pw.example.ts.net", token: "t".repeat(43), device: "me@laptop" } } }));

test("parses flags, -d and stdin's dash", () => {
  assert.deepEqual(parseArgs(["comment", "PEN-1", "-", "--wake", "ada", "--json"]), { _: ["comment", "PEN-1", "-"], flags: { wake: "ada", json: true } });
  assert.deepEqual(parseArgs(["new", "Fix", "it", "-d", "body", "--bucket=today"]), { _: ["new", "Fix", "it"], flags: { description: "body", bucket: "today" } });
  assert.throws(() => parseArgs(["--wake"]), Usage);
});

test("sends tokens over https only, except on loopback and .local", () => {
  assert.equal(normalizeUrl("pw.example.ts.net/"), "https://pw.example.ts.net");
  assert.equal(normalizeUrl("http://127.0.0.1:3120"), "http://127.0.0.1:3120");
  assert.equal(normalizeUrl("http://pennyworth.local"), "http://pennyworth.local");
  assert.throws(() => normalizeUrl("http://pw.example.ts.net"), Usage);
});

test("signs in once the code is approved on the board, and keeps the token private", async () => {
  let polls = 0;
  const h = harness({
    "POST /api/cli/login": { code: "K7QM3XWP", poll: "p".repeat(43), expiresAt: new Date(Date.now() + 60_000).toISOString(), approveUrl: "https://pw.example.ts.net/#/cli/K7QM3XWP", interval: 2 },
    "POST /api/cli/poll": () => (++polls < 3 ? { state: "pending" } : { state: "approved", token: "tok".repeat(15), device: "me@laptop" }),
  });
  await h.go("login", "pw.example.ts.net", "--device", "me@laptop");
  assert.match(h.err.join("\n"), /#\/cli\/K7QM3XWP[\s\S]*K7QM-3XWP/);
  assert.equal(h.calls[0].body.device, "me@laptop");
  assert.equal(h.calls[0].headers.authorization, undefined, "signing in sends no token");
  assert.deepEqual(h.config(), { default: "pw", deployments: { pw: { url: "https://pw.example.ts.net", token: "tok".repeat(15), device: "me@laptop" } } });
  assert.equal(statSync(join(h.dir, "config.json")).mode & 0o777, 0o600);
  assert.equal(statSync(h.dir).mode & 0o777, 0o700);
});

test("stops when the board denies the sign-in", async () => {
  const h = harness({
    "POST /api/cli/login": { code: "K7QM3XWP", poll: "p".repeat(43), expiresAt: new Date(Date.now() + 60_000).toISOString(), approveUrl: "x", interval: 2 },
    "POST /api/cli/poll": { state: "denied" },
  });
  await assert.rejects(h.go("login", "https://pw.example.ts.net"), /denied/);
});

test("writes with the token and the board's header, and names who to wake", async () => {
  const h = harness({ "POST /api/issues/PEN-12/comments": { identifier: "PEN-12", movedTo: "PEN-14" } });
  signedIn(h.dir);
  await h.go("comment", "pen-12", "CI", "is", "green", "--wake", "ada");
  const [c] = h.calls;
  assert.equal(c.url, "https://pw.example.ts.net");
  assert.equal(c.headers.authorization, `Bearer ${"t".repeat(43)}`);
  assert.equal(c.headers["x-pennyworth-board"], "1");
  assert.equal(c.headers["content-type"], "application/json");
  assert.deepEqual(c.body, { body: "CI is green", wake: "ada" });
  assert.match(h.out[0], /PEN-14 for ada/);
});

test("creates, moves and closes tasks; refuses unknown buckets before calling", async () => {
  const h = harness({
    "POST /api/issues": { id: "x", identifier: "PEN-20" },
    "POST /api/issues/PEN-20/move": { ok: true },
    "PATCH /api/issues/PEN-20": (b) => ({ identifier: "PEN-20", title: "Port the job", status: b.status }),
  });
  signedIn(h.dir);
  await h.go("new", "Port", "the", "job", "-d", "from the factory", "--bucket", "today");
  await h.go("move", "PEN-20", "tomorrow", "--bottom"); // the old columns' names mean In Progress
  await h.go("done", "PEN-20");
  assert.deepEqual(h.calls.map((c) => [c.key, c.body]), [
    ["POST /api/issues", { title: "Port the job", description: "from the factory", bucket: "active" }],
    ["POST /api/issues/PEN-20/move", { bucket: "active", position: "bottom" }],
    ["PATCH /api/issues/PEN-20", { status: "done" }],
  ]);
  assert.match(h.out.at(-1), /PEN-20: done/);
  await assert.rejects(h.go("move", "PEN-20", "someday"), Usage);
  assert.equal(h.calls.length, 3);
});

test("PENNY_URL and PENNY_TOKEN win over the saved sign-in; a 401 says how to sign in again", async () => {
  const h = harness({ "GET /api/board": new Response(JSON.stringify({ error: "this token isn't valid any more" }), { status: 401 }) }, { PENNY_URL: "https://other.example", PENNY_TOKEN: "e".repeat(43) });
  await assert.rejects(h.go("board"), /penny login https:\/\/other\.example/);
  assert.equal(h.calls[0].url, "https://other.example");
});

test("shows the board's columns with the crew by name", () => {
  const text = renderBoard({
    assignees: [{ key: "a1", name: "Engineer", persona: { name: "Ada" } }],
    buckets: { triage: [], active: [{ identifier: "PEN-3", title: "Fix CI", status: "in_progress", unread: true, crew: [{ agent: "a1", state: "working" }] }], later: [], backlog: [] },
    recurring: [],
    snoozed: [{ identifier: "PEN-4", title: "Renew cert", status: "todo", unread: false, scheduled: { date: "2026-12-20", bucket: "active" } }],
  });
  assert.equal(text, "In Progress (1)\n* PEN-3     Fix CI  (in progress · Ada: working)\n\nSnoozed (1)\n  PEN-4     Renew cert  (todo · snoozed until 2026-12-20)");
});

test("names a deployment after its host, or 'local' for an address", async () => {
  const start = { code: "K7QM3XWP", poll: "p".repeat(43), expiresAt: new Date(Date.now() + 60_000).toISOString(), approveUrl: "x", interval: 2 };
  const h = harness({ "POST /api/cli/login": start, "POST /api/cli/poll": { state: "approved", token: "tok".repeat(15), device: "d" } });
  await h.go("login", "http://127.0.0.1:3120");
  assert.deepEqual(Object.keys(h.config().deployments), ["local"]);
});

test("keeps escape sequences in task text away from the terminal", async () => {
  const { plain } = await import("../penny.mjs");
  assert.equal(plain("ok\u001b]52;c;cGF5bG9hZA==\u0007 done\n\tnext"), "ok]52;c;cGF5bG9hZA== done\n\tnext");
});

test("searches every task, closed ones too", async () => {
  let asked;
  const h = harness({
    "GET /api/search": (_b, calls) => {
      asked = calls.at(-1);
      return { tasks: [{ identifier: "PEN-41", title: "Reply to the vendor about the renewal", status: "done", unread: false }] };
    },
  });
  signedIn(h.dir);
  await h.go("search", "renewal", "discount");
  assert.equal(asked.key, "GET /api/search");
  assert.match(h.out[0], /PEN-41 .*renewal.*\(done\)/);
  await assert.rejects(h.go("search"), Usage);
});
