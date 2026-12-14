import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { once } from "node:events";

// The user asks Alfred to find an email and work from its attachment: the board fetches it from
// Gmail and attaches it to his part, so the file's bytes never pass through the agent (D-96).
test("gmail_attachment_to_task asks the board for the agent's own part only", async (t) => {
  const issues = {
    task: { id: "task", identifier: "PEN-1", parentId: null, assigneeUserId: "owner" },
    alfred: { id: "alfred", identifier: "PEN-2", parentId: "task", assigneeAgentId: "a-alfred" },
    ada: { id: "ada", identifier: "PEN-3", parentId: "task", assigneeAgentId: "a-ada" },
  };
  const board = [];
  const server = createServer(async (req, res) => {
    res.setHeader("content-type", "application/json");
    const url = new URL(req.url, "http://x");
    let m;
    if (url.pathname.startsWith("/internal/")) {
      let body = "";
      for await (const chunk of req) body += chunk;
      board.push({ path: url.pathname, auth: req.headers.authorization, body: JSON.parse(body) });
      return res.end(JSON.stringify({ file: "f1", name: "invoice.pdf", type: "application/pdf", size: 9, account: "me@work.com", text_version: "f2" }));
    }
    if (url.pathname === "/api/companies/company") return res.end(JSON.stringify({ defaultResponsibleUserId: "owner" }));
    if (url.pathname === "/api/agents/me") return res.end(JSON.stringify({ id: "a-alfred" }));
    if ((m = /^\/api\/issues\/([^/]+)$/.exec(url.pathname))) return res.end(JSON.stringify(Object.values(issues).find((i) => i.id === m[1] || i.identifier === m[1])));
    res.end("{}");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const at = `http://127.0.0.1:${server.address().port}`;
  const child = spawn(process.execPath, [new URL("./paperclip-tasks-mcp.mjs", import.meta.url).pathname], {
    env: { ...process.env, PAPERCLIP_API_URL: at, PAPERCLIP_COMPANY_ID: "company", PAPERCLIP_API_KEY: "test", PENNYWORTH_BOARD_URL: at, PENNYWORTH_BOARD_TOKEN: "board-token" },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const lines = createInterface({ input: child.stdout });
  t.after(() => { lines.close(); child.kill(); server.close(); server.closeAllConnections(); });
  let id = 0;
  const call = async (name, args) => {
    const response = once(lines, "line");
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name, arguments: args } }) + "\n");
    const { result } = JSON.parse((await response)[0]);
    return result.isError ? { error: result.content[0].text } : JSON.parse(result.content[0].text);
  };
  const done = await call("gmail_attachment_to_task", { issue: "PEN-2", message_id: " 18c0ffee12345 ", part: "1", account: "me@work.com" });
  assert.deepEqual(done, { file: "f1", name: "invoice.pdf", type: "application/pdf", size: 9, account: "me@work.com", text_version: "f2" });
  assert.deepEqual(board, [{ path: "/internal/issues/alfred/gmail-attachment", auth: "Bearer board-token", body: { message_id: "18c0ffee12345", part: "1", account: "me@work.com" } }]);
  assert.match((await call("gmail_attachment_to_task", { issue: "PEN-3", message_id: "18c0ffee12345", part: "1" })).error, /only be put on your own part/);
  assert.match((await call("gmail_attachment_to_task", { issue: "PEN-1", message_id: "18c0ffee12345", part: "1" })).error, /only be put on your own part/);
  assert.equal(board.length, 1);
});
