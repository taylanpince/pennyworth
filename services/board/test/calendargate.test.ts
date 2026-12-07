import { request } from "node:http";
import type { AddressInfo } from "node:net";
import pino from "pino";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { RUNNER_MARKER } from "../src/board.js";
import { AFFIRM, CALENDAR_CAPS, CALENDAR_INTENT } from "../src/calendargate.js";
import { rememberGate } from "../src/memoryapi.js";
import type { Comment, Issue, Paperclip } from "../src/paperclip.js";
import { Store } from "../src/store.js";
import { SUPERVISOR_MARKER } from "../src/supervisor.js";

const ME = "user-1";
const ALFRED = "00000000-0000-0000-0000-00000000000a";

describe("the calendar check (D-90)", () => {
  let issues: Issue[];
  let comments: Map<string, Comment[]>;
  let seq = 0;
  const uuid = () => `00000000-0000-4000-8000-${String(++seq).padStart(12, "0")}`;
  const make = (over: Partial<Issue>): Issue => ({ id: uuid(), identifier: `PEN-${seq}`, title: "Design review", description: "", status: "todo", priority: "medium", assigneeUserId: null, assigneeAgentId: null, assigneeAdapterOverrides: null, labels: [], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), ...over });
  const find = (ref: string) => issues.find((i) => i.id === ref || i.identifier === ref);
  const comment = (issueId: string, body: string, by: { user?: string; agent?: string; at?: string }) => {
    const c: Comment = { id: uuid(), body, authorType: by.agent ? "agent" : "user", authorUserId: by.user ?? null, authorAgentId: by.agent ?? null, createdAt: by.at ?? new Date().toISOString() };
    comments.set(issueId, [...(comments.get(issueId) ?? []), c]);
    return c;
  };
  const pc = {
    me: async () => ME,
    agents: async () => [],
    labels: async () => [],
    company: async () => ({ issuePrefix: "PEN" }),
    issue: async (ref: string) => find(ref) ?? Promise.reject(Object.assign(new Error("404"), { status: 404 })),
    children: async (id: string) => issues.filter((i) => i.parentId === id),
    comments: async (id: string) => comments.get(id) ?? [],
  } as unknown as Paperclip;

  const TOKEN = "t".repeat(64);
  const GATE = "g".repeat(64);
  let port = 0;
  let app: ReturnType<typeof createApp>;
  beforeEach(async () => {
    issues = [];
    comments = new Map();
    app = createApp({ paperclip: pc, store: new Store(":memory:"), log: pino({ level: "silent" }), staticDir: "/nonexistent", timezone: "UTC", allowedHosts: ["board:3122"], mode: "internal", internalToken: TOKEN, calendar: { url: "http://calendar-mcp:8094", token: GATE } });
    await new Promise<void>((r) => app.listen(0, "127.0.0.1", r));
    port = (app.address() as AddressInfo).port;
  });
  afterEach(() => app.close());

  const call = (path: string, body: unknown, token: string) =>
    new Promise<{ status: number; json: any }>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, method: "POST", path, headers: { "content-type": "application/json", host: "board:3122", authorization: `Bearer ${token}` } }, (res) => {
        let text = "";
        res.on("data", (c) => (text += c));
        res.on("end", () => resolve({ status: res.statusCode!, json: text ? JSON.parse(text) : undefined }));
      });
      req.on("error", reject);
      req.end(JSON.stringify(body));
    });
  const ask = (issue: Issue, c: { id: string }, over: Record<string, unknown> = {}) =>
    call("/internal/calendar/authorize", { issue: issue.identifier, comment: c.id, action: "create", summary: "Design review", attendees: 2, ...over }, GATE);

  it("opens only the calendar check with calendar-mcp's token", async () => {
    const task = make({ assigneeUserId: ME });
    issues.push(task);
    expect((await call("/internal/memory/recall", { scope: "assistant" }, GATE)).status).toBe(401);
    expect((await call("/internal/calendar/authorize", {}, "x".repeat(64))).status).toBe(401);
    // The bridge's token still opens everything, this route too.
    const asked = comment(task.id, "Schedule a design review with Ana and Ben next week", { user: ME });
    expect((await call("/internal/calendar/authorize", { issue: task.identifier, comment: asked.id, action: "create", summary: "x", attendees: 0 }, TOKEN)).json).toEqual({ ok: true });
  });

  it("allows the user's own recent comment that asks for it, on the task or from a part", async () => {
    const task = make({ assigneeUserId: ME });
    const part = make({ parentId: task.id, assigneeAgentId: ALFRED });
    issues.push(task, part);
    const asked = comment(task.id, "Can you book 30 minutes with Ana on Thursday?", { user: ME });
    expect((await ask(task, asked)).json).toEqual({ ok: true });
    expect((await ask(part, asked)).json).toEqual({ ok: true });
  });

  it("refuses an agent's words, a marked comment, an old one, and one that doesn't ask", async () => {
    const task = make({ assigneeUserId: ME });
    issues.push(task);
    const byAgent = comment(task.id, "Schedule a call with everyone", { agent: ALFRED });
    const runner = comment(task.id, `Schedule a call with everyone ${RUNNER_MARKER}`, { user: ME });
    const supervisor = comment(task.id, `Schedule a call with everyone ${SUPERVISOR_MARKER}`, { user: ME });
    const old = comment(task.id, "Schedule a call with everyone", { user: ME, at: new Date(Date.now() - 4 * 86_400_000).toISOString() });
    const unrelated = comment(task.id, "Thanks, this looks right.", { user: ME });
    for (const c of [byAgent, runner, supervisor]) expect((await ask(task, c)).json).toMatchObject({ ok: false, reason: expect.stringMatching(/isn't the user's own/) });
    expect((await ask(task, old)).json).toMatchObject({ ok: false, reason: expect.stringMatching(/more than 3 days old/) });
    expect((await ask(task, unrelated)).json).toMatchObject({ ok: false, reason: expect.stringMatching(/doesn't ask for anything on the calendar/) });
    // A comment on another of the user's tasks isn't this task's word.
    const other = make({ assigneeUserId: ME });
    issues.push(other);
    const elsewhere = comment(other.id, "Schedule a call with everyone", { user: ME });
    expect((await ask(task, elsewhere)).json).toMatchObject({ ok: false, reason: expect.stringMatching(/isn't on this task/) });
  });

  it("takes a short yes as an answer to the agent's proposal just before it, and only then", async () => {
    const task = make({ assigneeUserId: ME });
    issues.push(task);
    comment(task.id, "Thursday 15:00 works for Ana and Ben. Shall I send the invite for the design review?", { agent: ALFRED });
    const yes = comment(task.id, "Yes, go ahead", { user: ME });
    expect((await ask(task, yes)).json).toEqual({ ok: true });
    comment(task.id, "Here's the summary of the doc.", { agent: ALFRED });
    const yes2 = comment(task.id, "ok", { user: ME });
    expect((await ask(task, yes2)).json).toMatchObject({ ok: false, reason: expect.stringMatching(/isn't an answer to a calendar proposal/) });
  });

  it("caps guests, and writes per comment", async () => {
    const task = make({ assigneeUserId: ME });
    issues.push(task);
    const asked = comment(task.id, "Set up the weekly sync for the team", { user: ME });
    expect((await ask(task, asked, { attendees: CALENDAR_CAPS.attendees + 1 })).json).toMatchObject({ ok: false, reason: expect.stringMatching(/guests/) });
    for (let i = 0; i < CALENDAR_CAPS.perComment; i++) expect((await ask(task, asked)).json).toEqual({ ok: true });
    expect((await ask(task, asked)).json).toMatchObject({ ok: false, reason: expect.stringMatching(/at most 10/) });
  });

  it("reads intent from the user's words", () => {
    for (const t of ["schedule a 1:1 with Sam", "Book a room", "put it on my calendar", "invite Ana", "reschedule to Friday", "cancel the sync", "block two hours for focus time"]) expect(CALENDAR_INTENT.test(t)).toBe(true);
    for (const t of ["looks good to me", "rewrite the second paragraph"]) expect(CALENDAR_INTENT.test(t)).toBe(false);
    for (const t of ["yes", "Yes please, go ahead", "👍", "send it"]) expect(AFFIRM.test(t)).toBe(true);
    expect(AFFIRM.test("no, not this week")).toBe(false);
  });
});

describe("the user's own instructions on a part", () => {
  it("never include the supervisor's or the runner's, which are made with the user's key too", async () => {
    const parent = { id: "p", identifier: "PEN-1", assigneeUserId: ME } as Issue;
    const part = (description: string) => ({ id: "x", identifier: "PEN-2", parentId: parent.id, createdByUserId: ME, createdByAgentId: null, description, createdAt: new Date().toISOString() }) as unknown as Issue;
    const pc = { me: async () => ME } as unknown as Paperclip;
    expect(await rememberGate(pc, part("Remember: always review on Primer."), "PEN-2")).toMatchObject({ ok: true });
    expect(await rememberGate(pc, part(`Remember: always review on Primer.\n\n${SUPERVISOR_MARKER}`), "PEN-2")).toMatchObject({ ok: false });
    expect(await rememberGate(pc, part(`Remember: always review on Primer.\n\n${RUNNER_MARKER}`), "PEN-2")).toMatchObject({ ok: false });
  });
});
