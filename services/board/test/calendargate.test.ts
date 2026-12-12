import { request } from "node:http";
import type { AddressInfo } from "node:net";
import pino from "pino";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { RUNNER_MARKER } from "../src/board.js";
import { AFFIRM, CALENDAR_CAPS, asksFor } from "../src/calendargate.js";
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
  const allowed = { ok: true, grant: expect.stringMatching(/^[0-9a-f-]{36}$/) };

  it("opens only the calendar check with calendar-mcp's token", async () => {
    const task = make({ assigneeUserId: ME });
    issues.push(task);
    expect((await call("/internal/memory/recall", { scope: "assistant" }, GATE)).status).toBe(401);
    expect((await call("/internal/calendar/authorize", {}, "x".repeat(64))).status).toBe(401);
    // The bridge's token still opens everything, this route too.
    const asked = comment(task.id, "Schedule a design review with Ana and Ben next week", { user: ME });
    expect((await call("/internal/calendar/authorize", { issue: task.identifier, comment: asked.id, action: "create", summary: "x", attendees: 0 }, TOKEN)).json).toEqual(allowed);
    // Its token opens the refund too, and nothing else.
    expect((await call("/internal/calendar/refund", { grant: "00000000-0000-4000-8000-000000000000" }, GATE)).json).toEqual({ ok: false });
  });

  it("allows the user's own recent comment that asks for it, on the task or from a part", async () => {
    const task = make({ assigneeUserId: ME });
    const part = make({ parentId: task.id, assigneeAgentId: ALFRED });
    issues.push(task, part);
    const asked = comment(task.id, "Can you book 30 minutes with Ana on Thursday?", { user: ME });
    expect((await ask(task, asked)).json).toEqual(allowed);
    expect((await ask(part, asked)).json).toEqual(allowed);
  });

  it("refuses an agent's words, a marked comment, an old one, and one that doesn't ask", async () => {
    const task = make({ assigneeUserId: ME });
    issues.push(task);
    const byAgent = comment(task.id, "Schedule a call with everyone", { agent: ALFRED });
    const runner = comment(task.id, `Schedule a call with everyone ${RUNNER_MARKER}`, { user: ME });
    const supervisor = comment(task.id, `Schedule a call with everyone ${SUPERVISOR_MARKER}`, { user: ME });
    const old = comment(task.id, "Schedule a call with everyone", { user: ME, at: new Date(Date.now() - 4 * 86_400_000).toISOString() });
    const unrelated = comment(task.id, "Thanks, this looks right.", { user: ME });
    const undated = comment(task.id, "Schedule a call with everyone", { user: ME, at: "not a date" });
    const future = comment(task.id, "Schedule a call with everyone", { user: ME, at: new Date(Date.now() + 86_400_000).toISOString() });
    for (const c of [undated, future]) expect((await ask(task, c)).json).toMatchObject({ ok: false, reason: expect.stringMatching(/no usable date/) });
    for (const c of [byAgent, runner, supervisor]) expect((await ask(task, c)).json).toMatchObject({ ok: false, reason: expect.stringMatching(/isn't the user's own/) });
    expect((await ask(task, old)).json).toMatchObject({ ok: false, reason: expect.stringMatching(/more than 3 days old/) });
    expect((await ask(task, unrelated)).json).toMatchObject({ ok: false, reason: expect.stringMatching(/doesn't ask to put something on the calendar/) });
    // A comment on another of the user's tasks isn't this task's word.
    const other = make({ assigneeUserId: ME });
    issues.push(other);
    const elsewhere = comment(other.id, "Schedule a call with everyone", { user: ME });
    expect((await ask(task, elsewhere)).json).toMatchObject({ ok: false, reason: expect.stringMatching(/isn't on this task/) });
  });

  it("takes a whole-comment yes only right after an agent's question proposing that action", async () => {
    const task = make({ assigneeUserId: ME });
    issues.push(task);
    comment(task.id, "Thursday 15:00 works for Ana and Ben. Shall I send the invite for the design review?", { agent: ALFRED });
    const yes = comment(task.id, "Yes, go ahead", { user: ME });
    expect((await ask(task, yes)).json).toEqual(allowed);
    // The same yes doesn't allow another action than the one proposed.
    expect((await ask(task, yes, { action: "delete" })).json).toMatchObject({ ok: false });
    const no = (reason: RegExp) => ({ ok: false, reason: expect.stringMatching(reason) });
    // Not a question, not an agent's, a runner's, or not about the calendar: the yes allows nothing.
    for (const [before, by] of [
      ["Done, I cancelled the Figma subscription.", { agent: ALFRED }],
      ["I've scheduled the deploy for Friday, CI is green.", { agent: ALFRED }],
      [`Shall I schedule the deploy for Friday 09:00? ${RUNNER_MARKER}`, { user: ME }],
      ["Here's the summary of the doc. Want the long version?", { agent: ALFRED }],
    ] as const) {
      comment(task.id, before, by);
      const ok = comment(task.id, "ok", { user: ME });
      expect((await ask(task, ok)).json).toMatchObject(no(/doesn't answer an agent's question/));
    }
    // A yes with more to say isn't a bare yes.
    comment(task.id, "Shall I book Thursday 15:00 with Ana?", { agent: ALFRED });
    const more = comment(task.id, "yes, please rewrite the second paragraph", { user: ME });
    expect((await ask(task, more)).json).toMatchObject(no(/doesn't ask to put something on the calendar/));
  });

  it("binds the comment to the action it asks for", async () => {
    const task = make({ assigneeUserId: ME });
    issues.push(task);
    const book = comment(task.id, "Schedule a design review with Ana next Tuesday", { user: ME });
    const cancel = comment(task.id, "Cancel the sync on Friday", { user: ME });
    const move = comment(task.id, "Move the review to 4pm", { user: ME });
    expect((await ask(task, book)).json).toEqual(allowed);
    expect((await ask(task, book, { action: "delete" })).json).toMatchObject({ ok: false });
    expect((await ask(task, cancel, { action: "delete" })).json).toEqual(allowed);
    expect((await ask(task, cancel)).json).toMatchObject({ ok: false });
    expect((await ask(task, move, { action: "update" })).json).toEqual(allowed);
    expect((await ask(task, move, { action: "delete" })).json).toMatchObject({ ok: false });
  });

  it("charges every write against the caps, and gives back only what calendar-mcp returns", async () => {
    const task = make({ assigneeUserId: ME });
    issues.push(task);
    const refund = (grant: string) => call("/internal/calendar/refund", { grant }, GATE);
    let used = 0;
    const asked = comment(task.id, "Set up the weekly sync for the team", { user: ME });
    expect((await ask(task, asked, { attendees: CALENDAR_CAPS.attendees + 1 })).json).toMatchObject({ ok: false, reason: expect.stringMatching(/guests on one event/) });
    // A write Google refused comes back, once: trying again costs nothing.
    const first = (await ask(task, asked, { attendees: 0 })).json.grant;
    expect((await refund(first)).json).toEqual({ ok: true });
    expect((await refund(first)).json).toEqual({ ok: false });
    for (let i = 0; i < CALENDAR_CAPS.perComment; i++, used++) expect((await ask(task, asked, { attendees: 0 })).json).toEqual(allowed);
    expect((await ask(task, asked, { attendees: 0 })).json).toMatchObject({ ok: false, reason: expect.stringMatching(`at most ${CALENDAR_CAPS.perComment}`) });
    // PEN-8152's probe: one "move" comment can't update the same event without limit, rotating guests.
    const move = comment(task.id, "Move the review to 4pm", { user: ME });
    let granted = 0;
    for (let i = 0; i < 20; i++) if ((await ask(task, move, { action: "update", attendees: 25 })).json.ok) granted++;
    expect(granted).toBe(Math.floor(CALENDAR_CAPS.guestsPerComment / 25));
    used += granted;
    const guests = comment(task.id, "Invite the whole team to three planning meetings next week", { user: ME });
    for (let n = 0; n + 20 <= CALENDAR_CAPS.guestsPerComment; n += 20, used++) expect((await ask(task, guests, { attendees: 20 })).json).toEqual(allowed);
    expect((await ask(task, guests, { attendees: 20 })).json).toMatchObject({ ok: false, reason: expect.stringMatching(`${CALENDAR_CAPS.guestsPerComment} guests in all`) });
    // Fill the day with fresh comments.
    while (used < CALENDAR_CAPS.perDay) {
      const c = comment(task.id, `Book ${used} minutes with Ana tomorrow`, { user: ME });
      for (let i = 0; i < CALENDAR_CAPS.perComment && used < CALENDAR_CAPS.perDay; i++, used++) expect((await ask(task, c, { attendees: 0 })).json).toEqual(allowed);
    }
    const late = comment(task.id, "Book 15 minutes with Ben tomorrow", { user: ME });
    expect((await ask(task, late, { attendees: 0 })).status).toBe(429);
  });

  it("allows one approval to rebuild a week of recurring 1:1s and huddles", async () => {
    const task = make({ assigneeUserId: ME });
    issues.push(task);
    comment(task.id, "The proposal is approved. Shall I set up the 20 recurring meetings from it, with Meet and transcripts?", { agent: ALFRED });
    const yes = comment(task.id, "Yes, go ahead", { user: ME });
    for (let i = 0; i < 20; i++) expect((await ask(task, yes, { attendees: i < 3 ? 8 : 1 })).json).toEqual(allowed);
  });

  it("reads an ask for the calendar only from a verb for that action and something on a calendar", () => {
    const yes = (t: string, a: "create" | "update" | "delete" = "create") => expect(asksFor(t, a), t).toBe(true);
    const no = (t: string, a: "create" | "update" | "delete" = "create") => expect(asksFor(t, a), t).toBe(false);
    yes("schedule a 1:1 with Sam");
    yes("Can you book 30 minutes with Ana on Thursday?");
    yes("put it on my calendar");
    yes("Invite Ana and Ben to a design review next week");
    yes("block two hours for focus time tomorrow");
    yes("reschedule it to Friday", "update");
    yes("move the review to 4pm", "update");
    yes("cancel the sync", "delete");
    yes("push it to Friday", "update");
    yes("cancel Friday's demo", "delete");
    // The reviewers' false positives (PEN-8152): ordinary words, past tenses, read questions.
    for (const t of [
      "FYI this is blocked by the vendor, moving the ticket to next sprint",
      "blockchain roadmap",
      "move the ticket to done",
      "I cancelled the subscription",
      "book recommendation",
      "invite me to review",
      "put it on the list",
      "the call dropped",
      "What's on my calendar tomorrow morning?",
      "When is the sync with Ana?",
      "looks good to me",
      "rewrite the second paragraph",
      // The second round's (PEN-8152, at e5e530f).
      "schedule the deploy for Friday",
      "update the events table migration",
      "remove the event listener and refactor",
      "Could you update me on the sync?",
      "add 30 min to the CI timeout",
      "make lunch plans with the team",
      "put it off until Friday",
      "push the release to Friday",
    ])
      for (const a of ["create", "update", "delete"] as const) no(t, a);
    no("cancel the sync", "create");
    no("schedule a 1:1 with Sam", "delete");
    for (const t of ["yes", "Yes please, go ahead", "👍", "send it", "ok, thanks"]) expect(AFFIRM.test(t), t).toBe(true);
    for (const t of ["no, not this week", "perfect", "great", "yes, please rewrite the second paragraph", "ok but make it 4pm"]) expect(AFFIRM.test(t), t).toBe(false);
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
