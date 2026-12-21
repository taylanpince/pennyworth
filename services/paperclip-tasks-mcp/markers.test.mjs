import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { once } from "node:events";

async function bridge(t, tasks) {
  const server = createServer(async (req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.method === "POST") {
      let body = "";
      for await (const chunk of req) body += chunk;
      const task = { ...JSON.parse(body), id: String(tasks.length + 1) };
      tasks.push(task);
      res.end(JSON.stringify(task));
    } else if (req.url.includes("/issues?")) {
      const url = new URL(req.url, "http://localhost");
      res.end(JSON.stringify(tasks.filter((task) =>
        task.description.includes(url.searchParams.get("q")) &&
        url.searchParams.get("status").split(",").includes(task.status))));
    } else {
      res.end(JSON.stringify(req.url.endsWith("/labels") ? [] : { defaultResponsibleUserId: "owner" }));
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const child = spawn(process.execPath, [new URL("./paperclip-tasks-mcp.mjs", import.meta.url).pathname], {
    env: { ...process.env, PAPERCLIP_API_URL: `http://127.0.0.1:${server.address().port}`, PAPERCLIP_COMPANY_ID: "company", PAPERCLIP_API_KEY: "test" },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const lines = createInterface({ input: child.stdout });
  t.after(() => { lines.close(); child.kill(); server.close(); server.closeAllConnections(); });
  let id = 0;
  async function call(name, args) {
    const response = once(lines, "line");
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: {
      name, arguments: args,
    } }) + "\n");
    return JSON.parse((await response)[0]).result;
  }
  return call;
}

test("WhatsApp source markers create user tasks and deduplicate closed tasks", async (t) => {
  const tasks = [];
  const call = await bridge(t, tasks);
  const create = (marker, related_markers = []) => call("task_create", { title: "Pinned message", description: "Follow up", marker, related_markers, dedupe_closed: true });
  for (const chat of ["123@g.us", "456@s.whatsapp.net", "789@lid"]) {
    const marker = `source:whatsapp:${chat}:ABC123`;
    const result = await create(marker, [marker]);
    assert.equal(result.isError, undefined);
    const task = tasks.at(-1);
    assert.equal(task.assigneeUserId, "owner");
    assert.ok(task.description.includes(`<!-- source:${marker} -->`));
    const known = await call("task_known", { markers: [marker] });
    assert.equal(known.isError, undefined);
    assert.equal(JSON.parse(known.content[0].text).results[0].known, true);
    task.status = "done";
    const replay = await create(marker);
    assert.equal(JSON.parse(replay.content[0].text).deduplicated, true);
  }
  assert.equal(tasks.length, 3);
  for (const marker of ["source:bad -->", "source:bad\nvalue", "x".repeat(201)]) {
    assert.equal((await create(marker)).isError, true);
  }
  assert.equal((await create("source:valid", ["bad -->"])).isError, true);
  assert.equal(tasks.length, 3);
});

test("a pinned reply counts as its thread's task only if that task closed after the reply was written", async (t) => {
  const at = (s) => new Date(s * 1000).toISOString();
  const tasks = [
    { id: "t1", identifier: "PEN-1", status: "done", completedAt: at(2000), updatedAt: at(9000), description: "Reply to Okcan\n\n<!-- source:source:slack:C1:1000.000001 -->" },
    { id: "t2", identifier: "PEN-2", status: "todo", updatedAt: at(1000), description: "Reply to Dana\n\n<!-- source:source:slack:C2:1000.000001 -->" },
  ];
  const call = await bridge(t, tasks);
  const known = async (args) => JSON.parse((await call("task_known", args)).content[0].text);
  const pin = (ts) => `source:slack:pin:C1:${ts}`;
  const thread = "source:slack:C1:1000.000001";

  const answers = await known({
    markers: [thread],
    pins: [
      { marker: pin("1500.000001"), thread }, // pinned the ask PEN-1 answered: the same item (PEN-1731)
      { marker: pin("2500.000001"), thread }, // a later reply in that thread: new
      { marker: "source:slack:pin:C2:5000.000001", thread: "source:slack:C2:1000.000001" }, // the thread's task is open
    ],
  });
  assert.deepEqual(answers.results.map((r) => [r.known, r.issue, r.via]), [[true, "PEN-1", "source"]]);
  assert.deepEqual(answers.pins.map((r) => [r.known, r.issue, r.open, r.via]), [
    [true, "PEN-1", false, "thread"],
    [false, undefined, undefined, undefined],
    [true, "PEN-2", true, "thread"],
  ]);

  const create = (marker) => call("task_create", { title: "Pinned", description: "Follow up", marker, related_markers: [thread], dedupe_closed: true });
  const before = JSON.parse((await create(pin("1500.000001"))).content[0].text);
  assert.equal(before.identifier, "PEN-1");
  assert.equal(before.deduplicated, true);
  const after = JSON.parse((await create(pin("2500.000001"))).content[0].text);
  assert.equal(after.deduplicated, false);
  assert.equal(tasks.length, 3);
  assert.ok(tasks[2].description.includes(`<!-- source:${pin("2500.000001")} -->`));
  const again = await known({ pins: [{ marker: pin("2500.000001"), thread }] });
  assert.deepEqual([again.pins[0].known, again.pins[0].via], [true, "source"]);

  for (const pins of [[{ marker: thread }], [{ marker: pin("1.1"), thread: "source:gmail:label:x" }]]) {
    assert.equal((await call("task_known", { pins })).isError, true);
  }
});
