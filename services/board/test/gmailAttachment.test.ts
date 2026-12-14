import { request } from "node:http";
import type { AddressInfo } from "node:net";
import pino from "pino";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { GoogleAuth } from "../src/google.js";
import type { Attachment, Paperclip } from "../src/paperclip.js";
import { Store } from "../src/store.js";

describe("an email's attachment onto an agent's part (gmail_attachment_to_task)", () => {
  const TOKEN = "t".repeat(64);
  const base = { title: "T", description: "", priority: "medium", assigneeAdapterOverrides: null, createdAt: "", updatedAt: "" };
  const part = { ...base, id: "11111111-1111-1111-1111-111111111111", identifier: "PEN-2", status: "todo", assigneeUserId: null, assigneeAgentId: "alfred" };
  const users = { ...base, id: "22222222-2222-2222-2222-222222222222", identifier: "PEN-1", status: "todo", assigneeUserId: "me-1", assigneeAgentId: null };
  const closed = { ...part, id: "33333333-3333-3333-3333-333333333333", identifier: "PEN-3", status: "done" };
  const files: (Attachment & { data: Buffer })[] = [];
  const pc = {
    me: async () => "me-1",
    agents: async () => [],
    labels: async () => [],
    company: async () => ({ issuePrefix: "PEN" }),
    issue: async (ref: string) => [part, users, closed].find((i) => i.id === ref || i.identifier === ref) ?? Promise.reject(new Error("404")),
    attachments: async (id: string) => files.filter((f) => f.issueId === id),
    addAttachment: async (issueId: string, name: string, type: string, data: Buffer) => {
      const a = { id: `file-${files.length}`, issueId, originalFilename: name, contentType: type, byteSize: data.length, createdAt: new Date().toISOString(), createdByUserId: null, data };
      files.push(a);
      return a;
    },
  } as unknown as Paperclip;

  const asked: unknown[] = [];
  const fakeGoogle: typeof fetch = async (url, init) => {
    expect(String(url)).toBe("http://gw:8081/gmail/attachment");
    expect((init?.headers as Record<string, string>).authorization).toBe("Bearer gtoken");
    const body = JSON.parse(String(init?.body));
    asked.push(body);
    if (body.part === "9") return new Response(JSON.stringify({ error: "that message has no attachment with part 9 (see gmail_read_thread)" }), { status: 422 });
    return new Response(JSON.stringify({ account: "me@work.com", name: "../Q3 invoice<1>.csv", type: "text/csv", size: 8, data: Buffer.from("a,b\n1,2\n").toString("base64") }));
  };
  const google = new GoogleAuth("http://gw:8081", "gtoken", undefined, fakeGoogle);
  const app = createApp({ paperclip: pc, store: new Store(":memory:"), log: pino({ level: "silent" }), allowedHosts: ["board:3122"], staticDir: "/nonexistent", timezone: "UTC", mode: "internal", internalToken: TOKEN, google });
  let port = 0;
  beforeAll(async () => {
    await new Promise<void>((r) => app.listen(0, "127.0.0.1", r));
    port = (app.address() as AddressInfo).port;
  });
  afterAll(() => app.close());
  const post = (path: string, body: unknown) =>
    new Promise<{ status: number; body: Record<string, unknown> }>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, method: "POST", path, headers: { host: "board:3122", "content-type": "application/json", authorization: `Bearer ${TOKEN}` } }, (res) => {
        let text = "";
        res.on("data", (c) => (text += c));
        res.on("end", () => resolve({ status: res.statusCode!, body: JSON.parse(text || "{}") }));
      });
      req.on("error", reject);
      req.end(JSON.stringify(body));
    });

  it("attaches the file under Gmail's name, cleaned, and only once", async () => {
    const r = await post("/internal/issues/PEN-2/gmail-attachment", { message_id: "18c0ffee12345", part: "1", account: "me@work.com" });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ file: "file-0", name: "Q3 invoice1.csv", type: "text/csv", size: 8, account: "me@work.com" });
    expect(files.map((f) => [f.issueId, f.originalFilename, f.data.toString()])).toEqual([[part.id, "Q3 invoice1.csv", "a,b\n1,2\n"]]);
    expect(asked).toEqual([{ message_id: "18c0ffee12345", part: "1", account: "me@work.com" }]);
    const again = await post("/internal/issues/PEN-2/gmail-attachment", { message_id: "18c0ffee12345", part: "1" });
    expect(again.body).toMatchObject({ file: "file-0", already: true });
    expect(files).toHaveLength(1);
  });

  it("passes Gmail's refusal back, and refuses the user's own task, closed parts and bad ids", async () => {
    const missing = await post("/internal/issues/PEN-2/gmail-attachment", { message_id: "18c0ffee12345", part: "9" });
    expect(missing.status).toBe(422);
    expect(String(missing.body.error)).toMatch(/no attachment with part 9/);
    expect((await post("/internal/issues/PEN-1/gmail-attachment", { message_id: "18c0ffee12345", part: "1" })).status).toBe(403);
    expect((await post("/internal/issues/PEN-3/gmail-attachment", { message_id: "18c0ffee12345", part: "1" })).status).toBe(403);
    expect((await post("/internal/issues/PEN-2/gmail-attachment", { message_id: "../../x", part: "1" })).status).toBe(400);
    expect((await post("/internal/issues/PEN-2/gmail-attachment", { message_id: "18c0ffee12345", part: "1; rm" })).status).toBe(400);
    expect((await post("/internal/issues/PEN-2/gmail-attachment", { message_id: "18c0ffee12345", part: "1", data: "x" })).status).toBe(400);
    expect(files).toHaveLength(1);
  });
});
