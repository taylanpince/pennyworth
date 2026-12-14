import { request } from "node:http";
import type { AddressInfo } from "node:net";
import pino from "pino";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import type { Agent, Issue, Paperclip } from "../src/paperclip.js";
import { Store } from "../src/store.js";

const ME = "user-1";
const agents: Agent[] = [
  { id: "00000000-0000-0000-0000-0000000000c1", name: "Engineer · Claude", status: "idle", adapterType: "claude_local", adapterConfig: {}, metadata: { setupKey: "pennyworth:engineer-claude", persona: { name: "Ada", voice: "", avatar: "ada" } } },
];
const ADA = agents[0]!.id;

describe("search across every task", () => {
  let seq = 0;
  const make = (over: Partial<Issue>): Issue => ({ id: `00000000-0000-4000-8000-${String(++seq).padStart(12, "0")}`, identifier: `PEN-${seq}`, title: "", description: "", status: "todo", priority: "medium", assigneeUserId: ME, assigneeAgentId: null, assigneeAdapterOverrides: null, labels: [], createdAt: "2026-12-01T10:00:00Z", updatedAt: `2026-12-0${seq}T10:00:00Z`, ...over });
  const task = make({ title: "Reply to the vendor about the renewal", status: "done", description: "Subject: Contract renewal: quarterlyInvoiceLedger totals omit the discount line" });
  const part = make({ title: task.title, parentId: task.id, assigneeUserId: null, assigneeAgentId: ADA, status: "done", description: "quarterlyInvoiceLedger spreadsheet" });
  const other = make({ title: "Someone else's quarterlyInvoiceLedger note", assigneeUserId: "user-2" });
  const unrelated = make({ title: "Rotate secrets", description: "quarterlyInvoiceLedger is not mentioned with the other words" });
  const issues = [task, part, other, unrelated];
  const asked: string[] = [];

  const pc = {
    me: async () => ME,
    agents: async () => agents,
    labels: async () => [],
    company: async () => ({ issuePrefix: "PEN" }),
    issueSummary: async (id: string) => issues.find((i) => i.id === id),
    // Paperclip matches one phrase, anywhere in title, identifier or description.
    search: async (q: string) => {
      asked.push(q);
      return issues.filter((i) => `${i.title} ${i.identifier} ${i.description}`.toLowerCase().includes(q.toLowerCase()));
    },
  } as unknown as Paperclip;

  const app = createApp({ paperclip: pc, store: new Store(":memory:"), log: pino({ level: "silent" }), staticDir: "/nonexistent", timezone: "UTC", allowedHosts: ["localhost:3120"] });
  let port = 0;
  beforeAll(async () => {
    await new Promise<void>((r) => app.listen(0, "127.0.0.1", r));
    port = (app.address() as AddressInfo).port;
  });
  afterAll(() => app.close());

  const search = (q: string) =>
    new Promise<any>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, path: `/api/search?q=${encodeURIComponent(q)}`, headers: { host: "localhost:3120" } }, (res) => {
        let text = "";
        res.on("data", (c) => (text += c));
        res.on("end", () => resolve(JSON.parse(text)));
      });
      req.on("error", reject);
      req.end();
    });

  it("finds a closed task by words in its description, once, with its agent's part folded in", async () => {
    const r = await search("quarterlyInvoiceLedger renewal discount");
    expect(asked.at(-1)).toBe("quarterlyinvoiceledger");
    expect(r.tasks.map((t: any) => t.identifier)).toEqual([task.identifier]);
    expect(r.tasks[0].status).toBe("done");
    expect(r.tasks[0].unread).toBe(false);
  });

  it("finds a task through its part when only the part matches", async () => {
    const r = await search("spreadsheet");
    expect(r.tasks.map((t: any) => t.identifier)).toEqual([task.identifier]);
  });

  it("leaves out other people's tasks, and asks nothing for a query too short", async () => {
    expect((await search("quarterlyInvoiceLedger")).tasks.map((t: any) => t.identifier).sort()).toEqual([task.identifier, unrelated.identifier].sort());
    const before = asked.length;
    expect((await search("a")).tasks).toEqual([]);
    expect(asked.length).toBe(before);
  });
});
