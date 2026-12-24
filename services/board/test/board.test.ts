import { describe, expect, it } from "vitest";
import { checkRequest } from "../src/app.js";
import { BadRequest, UpdateSchema, assignees, personaOf, buildBoard, commentView, executorOf, keepMarkers, paperclipUpdate, replyTarget } from "../src/board.js";
import type { Agent, Issue, Label } from "../src/paperclip.js";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Store, localDate } from "../src/store.js";

const agents: Agent[] = [
  { id: "00000000-0000-0000-0000-00000000000a", name: "Assistant", status: "idle", adapterType: "codex_local", metadata: { setupKey: "pennyworth:assistant" } },
  { id: "00000000-0000-0000-0000-0000000000c1", name: "Engineer · Claude", status: "idle", adapterType: "claude_local", adapterConfig: { model: "claude-opus-5-5" }, metadata: { setupKey: "pennyworth:engineer-claude" } },
  { id: "00000000-0000-0000-0000-0000000000c0", name: "Engineer · Codex", status: "idle", adapterType: "codex_local", adapterConfig: {}, metadata: { setupKey: "pennyworth:engineer" } },
  { id: "00000000-0000-0000-0000-0000000000c2", name: "Engineer · OpenRouter", status: "idle", adapterType: "opencode_local", adapterConfig: { model: "openrouter/z-ai/glm-5.3-flash" }, metadata: { setupKey: "pennyworth:engineer-openrouter", models: ["openrouter/deepseek/deepseek-v4.1-flash", 7] } },
  { id: "00000000-0000-0000-0000-0000000000ee", name: "Slack Scout", status: "idle", adapterType: "codex_local", metadata: { setupKey: "pennyworth:slack-scout" } },
];
const list = assignees(agents);
const [CODEX, CLAUDE, OPENROUTER] = ["c0", "c1", "c2"].map((s) => `00000000-0000-0000-0000-0000000000${s}`);
const labels: Label[] = [{ id: "00000000-0000-0000-0000-00000000001a", name: "todo", color: "#0891b2" }];

const issue = (over: Partial<Issue> = {}): Issue => ({
  id: "11111111-1111-1111-1111-111111111111",
  identifier: "PEN-1",
  title: "Task",
  description: "Text\n\n<!-- source:source:slack:C1:1.2 -->",
  status: "todo",
  priority: "medium",
  assigneeUserId: "user-1",
  assigneeAgentId: null,
  assigneeAdapterOverrides: null,
  labels: [],
  createdAt: "2026-10-07T08:00:00.000Z",
  updatedAt: "2026-10-07T08:00:00.000Z",
  ...over,
});

describe("assignees", () => {
  it("offers you, the Assistant and the Engineers (Codex, Claude, OpenRouter), nobody else", () => {
    expect(list.map((a) => a.name)).toEqual(["You", "Assistant", "Engineer · Claude", "Engineer · Codex", "Engineer · OpenRouter"]);
    expect(list.find((a) => a.key === CLAUDE)).toMatchObject({ engine: "claude", engines: ["claude", "codex", "openrouter"], defaultModel: "claude-opus-5-5", efforts: ["low", "medium", "high", "xhigh", "max"] });
    expect(list.find((a) => a.key === OPENROUTER)).toMatchObject({ efforts: [], catalog: { openrouter: ["openrouter/z-ai/glm-5.3-flash", "openrouter/deepseek/deepseek-v4.1-flash"] } });
  });

  it("offers the crew by role, each on its own engine, with the Writer on Codex (D-60)", () => {
    const role = (id: string, key: string, name: string, adapterType: string, role: Record<string, string>) =>
      ({ id, name, status: "idle", adapterType, adapterConfig: {}, metadata: { setupKey: `pennyworth:${key}`, runnerEngine: true, role, engines: { claude: ["claude-opus-5-5", "claude-sonnet-5"], openrouter: ["openrouter/z-ai/glm-5.3"] }, persona: { name, voice: "v", avatar: name.toLowerCase() } } }) as unknown as Agent;
    const crew = assignees([
      agents[0]!,
      role("00000000-0000-0000-0000-0000000000d1", "sre", "Grace", "codex_local", { job: "Incidents.", engine: "claude", model: "claude-opus-5-5" }),
      role("00000000-0000-0000-0000-0000000000d2", "reviewer", "Linus", "opencode_local", { job: "Reviews PRs.", engine: "claude", model: "claude-opus-5-5" }),
      role("00000000-0000-0000-0000-0000000000d3", "engineer-claude", "Ada", "claude_local", { job: "Builds.", engine: "claude", model: "claude-opus-5-5" }),
      { id: "00000000-0000-0000-0000-0000000000d4", name: "Writer", status: "idle", adapterType: "codex_local", adapterConfig: { modelReasoningEffort: "medium" }, metadata: { setupKey: "pennyworth:writer", role: { job: "Drafts." }, persona: { name: "Ursula", voice: "v", avatar: "ursula" } } } as unknown as Agent,
    ]);
    expect(crew.map((a) => a.persona?.name ?? a.name)).toEqual(["You", "Assistant", "Ursula", "Ada", "Linus", "Grace"]);
    expect(crew.find((a) => a.persona?.name === "Linus")).toMatchObject({ kind: "engineer", role: "Reviews PRs.", engine: "claude", defaultModel: "claude-opus-5-5", adapterType: "opencode_local" });
    expect(crew.find((a) => a.persona?.name === "Ursula")).toMatchObject({ kind: "agent", role: "Drafts.", engine: "codex", engines: ["codex"], defaultEffort: "medium" });
    const linus = "00000000-0000-0000-0000-0000000000d2";
    const c = { me: "user-1", assignees: crew, labels: [] };
    // Another engine for the role goes in the override; its model belongs to that engine.
    expect(paperclipUpdate(issue(), { assignee: linus, engine: "codex", model: "gpt-6-astra" }, c).assigneeAdapterOverrides).toEqual({ adapterConfig: { engine: "codex", model: "gpt-6-astra" } });
    expect(paperclipUpdate(issue(), { assignee: linus, engine: "claude", model: "claude-opus-5-5" }, c).assigneeAdapterOverrides).toBeNull();
    const onCodex = issue({ assigneeAgentId: linus, assigneeUserId: null, assigneeAdapterOverrides: { adapterConfig: { engine: "codex", model: "gpt-6-astra", modelReasoningEffort: "high" } } });
    expect(executorOf(onCodex, crew)).toEqual({ engine: "codex", model: "gpt-6-astra", effort: "high" });
    // Back to the role's engine: its own model, no stale Codex model or effort.
    expect(paperclipUpdate(onCodex, { engine: "claude" }, c).assigneeAdapterOverrides).toBeNull();
    expect(paperclipUpdate(issue(), { assignee: linus, engine: "openrouter", model: "z-ai/glm-5.3" }, c).assigneeAdapterOverrides).toEqual({ adapterConfig: { engine: "openrouter", model: "openrouter/z-ai/glm-5.3" } });
    // The Writer runs on Codex only; just a model and effort reach its run config.
    const ursula = "00000000-0000-0000-0000-0000000000d4";
    expect(paperclipUpdate(issue(), { assignee: ursula, model: "gpt-6-astra", effort: "high" }, c).assigneeAdapterOverrides).toEqual({ adapterConfig: { model: "gpt-6-astra", modelReasoningEffort: "high" } });
    expect(paperclipUpdate(issue(), { assignee: ursula, effort: "medium" }, c).assigneeAdapterOverrides).toBeNull();
    expect(() => paperclipUpdate(issue(), { assignee: ursula, engine: "claude" }, c)).toThrow(/runs on codex/);
  });

  it("offers a woken crew member on Claude its own engine, models and effort (D-111)", () => {
    const id = "00000000-0000-0000-0000-0000000000d5";
    const julia = { id, name: "Concierge", status: "idle", adapterType: "claude_local", adapterConfig: { model: "claude-sonnet-5-6", effort: "medium" }, metadata: { setupKey: "pennyworth:concierge", persona: { name: "Julia", voice: "v", avatar: "julia" } } } as unknown as Agent;
    const crew = assignees([agents[0]!, julia]);
    expect(crew.find((a) => a.key === id)).toMatchObject({ kind: "agent", engine: "claude", engines: ["claude"], defaultModel: "claude-sonnet-5-6", defaultEffort: "medium", efforts: ["low", "medium", "high", "xhigh", "max"] });
    const c = { me: "user-1", assignees: crew, labels: [] };
    expect(paperclipUpdate(issue(), { assignee: id, model: "claude-opus-5-6", effort: "high" }, c).assigneeAdapterOverrides).toEqual({ adapterConfig: { model: "claude-opus-5-6", effort: "high" } });
    expect(() => paperclipUpdate(issue(), { assignee: id, engine: "codex" }, c)).toThrow(/runs on claude/);
  });

  it("picks the reviewer's two models, Kimi K3 and DeepSeek unless changed (D-80)", () => {
    const linusId = "00000000-0000-0000-0000-0000000000d2";
    const linusAgent = {
      id: linusId,
      name: "Reviewer",
      status: "idle",
      adapterType: "opencode_local",
      adapterConfig: {},
      metadata: { setupKey: "pennyworth:reviewer", runnerEngine: true, role: { job: "Reviews PRs.", engine: "openrouter", model: "openrouter/moonshotai/kimi-k3", second: { engine: "openrouter", model: "openrouter/deepseek/deepseek-v4.1-flash" } }, persona: { name: "Linus", voice: "v", avatar: "linus" } },
    } as unknown as Agent;
    const crew = assignees([agents[0]!, linusAgent, agents.find((a) => a.id === CLAUDE)!]);
    const c = { me: "user-1", assignees: crew, labels: [] };
    expect(crew.find((a) => a.key === linusId)).toMatchObject({ engine: "openrouter", defaultModel: "openrouter/moonshotai/kimi-k3", second: { engine: "openrouter", model: "openrouter/deepseek/deepseek-v4.1-flash" } });
    expect(crew.find((a) => a.key === CLAUDE)?.second).toBeUndefined();
    // The defaults: nothing in the override.
    expect(paperclipUpdate(issue(), { assignee: linusId }, c).assigneeAdapterOverrides).toBeNull();
    expect(paperclipUpdate(issue(), { assignee: linusId, engine: "openrouter", model: "", secondEngine: "openrouter", secondModel: "" }, c).assigneeAdapterOverrides).toBeNull();
    // Opus + Kimi.
    const opusKimi = paperclipUpdate(issue(), { assignee: linusId, engine: "claude", model: "claude-opus-5-5", secondModel: "moonshotai/kimi-k3" }, c).assigneeAdapterOverrides;
    expect(opusKimi).toEqual({ adapterConfig: { engine: "claude", model: "claude-opus-5-5", secondModel: "openrouter/moonshotai/kimi-k3" } });
    const onIt = issue({ assigneeAgentId: linusId, assigneeUserId: null, assigneeAdapterOverrides: opusKimi as never });
    expect(executorOf(onIt, crew)).toEqual({ engine: "claude", model: "claude-opus-5-5", secondModel: "openrouter/moonshotai/kimi-k3", pair: true });
    // Changing the first keeps the second, and a second on another engine drops its old model.
    expect(paperclipUpdate(onIt, { engine: "codex" }, c).assigneeAdapterOverrides).toEqual({ adapterConfig: { engine: "codex", secondModel: "openrouter/moonshotai/kimi-k3" } });
    expect(paperclipUpdate(onIt, { secondEngine: "codex" }, c).assigneeAdapterOverrides).toEqual({ adapterConfig: { engine: "claude", model: "claude-opus-5-5", secondEngine: "codex" } });
    // The runner's own review parts run one model each; only the reviewer has a second.
    const part = issue({ assigneeAgentId: linusId, assigneeUserId: null, description: "Cross-model review.\n\n<!-- pennyworth-runner -->", assigneeAdapterOverrides: { adapterConfig: { engine: "claude", model: "claude-opus-5-5" } } });
    expect(executorOf(part, crew)).toEqual({ engine: "claude", model: "claude-opus-5-5", pair: false });
    expect(() => paperclipUpdate(issue(), { assignee: CLAUDE, secondModel: "x" }, c)).toThrow(/only the reviewer/);
    expect(UpdateSchema.safeParse({ secondEngine: "bogus" }).success).toBe(false);
  });
});

describe("store", () => {
  it("puts new tasks at the top of Triage, newest first, and Paperclip backlog tasks in Backlog", () => {
    const s = new Store(":memory:");
    s.placeNew([
      { id: "a", createdAt: "2026-10-01", status: "todo" },
      { id: "b", createdAt: "2026-10-03", status: "todo" },
      { id: "c", createdAt: "2026-10-02", status: "backlog" },
    ]);
    s.placeNew([{ id: "d", createdAt: "2026-10-04", status: "todo" }, { id: "a", createdAt: "2026-10-01", status: "todo" }]);
    const p = s.placements();
    const triage = [...p].filter(([, v]) => v.bucket === "triage").sort((x, y) => x[1].rank - y[1].rank).map(([k]) => k);
    expect(triage).toEqual(["d", "b", "a"]);
    expect(p.get("c")?.bucket).toBe("backlog");
  });

  it("moves to the top or bottom of a bucket and stores a dragged order", () => {
    const s = new Store(":memory:");
    s.setOrder("active", ["x", "y"]);
    s.move("z", "active", "top");
    s.move("w", "active", "bottom");
    const order = () => [...s.placements()].filter(([, v]) => v.bucket === "active").sort((a, b) => a[1].rank - b[1].rank).map(([k]) => k);
    expect(order()).toEqual(["z", "x", "y", "w"]);
    s.setOrder("active", ["y", "z", "x", "w"]);
    expect(order()).toEqual(["y", "z", "x", "w"]);
  });

  it("turns Today and Tomorrow into In Progress once (D-98): Today's order, then Tomorrow's", () => {
    const path = join(mkdtempSync(join(tmpdir(), "board-")), "board.sqlite");
    const old = new DatabaseSync(path);
    old.exec(`
      CREATE TABLE placements (issue_id TEXT PRIMARY KEY, bucket TEXT NOT NULL, rank REAL NOT NULL, updated_at TEXT NOT NULL, carried INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE scheduled_moves (issue_id TEXT PRIMARY KEY, date TEXT NOT NULL, bucket TEXT NOT NULL, position TEXT NOT NULL, created_at TEXT NOT NULL);
      INSERT INTO placements VALUES ('t1', 'today', -3, 'x', 2), ('t2', 'today', 5, 'x', 0), ('m1', 'tomorrow', -1, 'x', 0), ('m2', 'tomorrow', 0, 'x', 0), ('l1', 'later', 0, 'x', 0);
      INSERT INTO scheduled_moves VALUES ('l1', '2026-12-20', 'tomorrow', 'top', 'x');
      INSERT INTO meta VALUES ('rollover_date', '2026-12-14');
    `);
    old.close();
    const s = new Store(path);
    const order = (b: string) => [...s.placements()].filter(([, v]) => v.bucket === b).sort((a, c) => a[1].rank - c[1].rank).map(([k]) => k);
    expect(order("active")).toEqual(["t1", "t2", "m1", "m2"]);
    expect(order("later")).toEqual(["l1"]);
    expect(s.schedules().get("l1")?.bucket).toBe("active");
    expect(s.meta("rollover_date")).toBeUndefined();
    s.move("t1", "later");
    s.close();
    // Only once: a later start leaves the columns as they are.
    const again = new Store(path);
    expect(again.placements().get("t1")?.bucket).toBe("later");
    again.close();
  });

  it("wakes a snooze on its date, on top, marked as back until it's moved to another column", () => {
    const s = new Store(":memory:");
    s.setOrder("active", ["a", "b"]);
    s.setOrder("later", ["c"]);
    s.schedule("c", "2026-12-16", "active");
    expect(s.applySchedules("2026-12-15")).toEqual([]);
    expect(s.applySchedules("2026-12-17")).toEqual(["c"]); // catches up after downtime
    const order = () => [...s.placements()].filter(([, v]) => v.bucket === "active").sort((a, b) => a[1].rank - b[1].rank).map(([k]) => k);
    expect(order()).toEqual(["c", "a", "b"]);
    expect(s.schedules().has("c")).toBe(false);
    expect(s.placements().get("c")?.wokeAt).toBeTruthy();
    s.setOrder("active", ["a", "c", "b"]); // reordering keeps the mark
    expect(s.placements().get("c")?.wokeAt).toBeTruthy();
    s.move("c", "later"); // a move by hand drops it
    expect(s.placements().get("c")?.wokeAt).toBeNull();
    s.schedule("a", "2026-12-20", "active");
    s.move("a", "active"); // and drops the snooze
    expect(s.schedules().has("a")).toBe(false);
  });

  it("knows the local date in the user's timezone", () => {
    expect(localDate("Europe/Madrid", new Date("2026-10-07T22:30:00Z"))).toBe("2026-10-08");
    expect(localDate("UTC", new Date("2026-10-07T22:30:00Z"))).toBe("2026-10-07");
  });

  it("tracks what you've seen", () => {
    const s = new Store(":memory:");
    s.markSeen("a", "2026-10-07T10:00:00.000Z");
    s.markSeen("a", "2026-10-07T09:00:00.000Z"); // never goes back
    expect(s.seenAt("a")).toBe("2026-10-07T10:00:00.000Z");
    expect(s.seenAt("b")).toBe(s.meta("installed_at"));
  });
});

describe("board", () => {
  it("groups by bucket and rank, keeps the brief apart and lists recently closed tasks", () => {
    const brief = issue({ id: "b", identifier: "PEN-9", title: "Daily Brief", labels: [{ id: "l", name: "daily-brief", color: "#000" }], description: "# Brief\n<!-- x -->" });
    const a = issue({ id: "a", identifier: "PEN-2", lastActivityAt: "2026-10-07T12:00:00.000Z" });
    const c = issue({ id: "c", identifier: "PEN-3", assigneeUserId: null, assigneeAgentId: CLAUDE, assigneeAdapterOverrides: { adapterConfig: { effort: "high" } } });
    const done = issue({ id: "d", identifier: "PEN-4", status: "done", completedAt: "2026-10-07T11:00:00.000Z" });
    const board = buildBoard({
      open: [brief, a, c, a],
      closed: [done],
      placements: new Map([["c", { bucket: "active", rank: 0, wokeAt: "2026-10-07T12:00:00.000Z" }]]),
      seen: new Map([["a", "2026-10-07T11:00:00.000Z"]]),
      installedAt: "2026-10-07T09:00:00.000Z",
      assignees: list,
    });
    expect(board.buckets.active.map((x) => x.identifier)).toEqual(["PEN-3"]);
    expect(board.buckets.triage.map((x) => x.identifier)).toEqual(["PEN-2"]);
    expect(board.buckets.triage[0]!.unread).toBe(true);
    expect(board.buckets.active[0]).toMatchObject({ assignee: CLAUDE, executor: { effort: "high" }, unread: false, back: true });
    expect(board.buckets.triage[0]!.back).toBeUndefined();
    expect(board.brief).toEqual({ id: "b", identifier: "PEN-9", title: "Daily Brief", description: "# Brief" });
    expect(board.done.map((x) => x.identifier)).toEqual(["PEN-4"]);
    expect(board.snoozed).toEqual([]);
  });

  it("keeps snoozed tasks out of the columns, soonest back first, and drops the back mark once opened", () => {
    const a = issue({ id: "a", identifier: "PEN-2" });
    const b = issue({ id: "b", identifier: "PEN-3" });
    const c = issue({ id: "c", identifier: "PEN-5" });
    const board = buildBoard({
      open: [a, b, c],
      closed: [],
      placements: new Map([
        ["a", { bucket: "backlog", rank: 0, wokeAt: null }],
        ["b", { bucket: "active", rank: 0, wokeAt: null }],
        ["c", { bucket: "active", rank: 1, wokeAt: "2026-10-07T10:00:00.000Z" }],
      ]),
      schedules: new Map([
        ["a", { date: "2026-12-20", bucket: "active" }],
        ["b", { date: "2026-12-18", bucket: "later" }],
      ]),
      seen: new Map([["c", "2026-10-07T11:00:00.000Z"]]),
      installedAt: "2026-10-07T09:00:00.000Z",
      assignees: list,
    });
    expect(board.snoozed.map((x) => [x.identifier, x.scheduled])).toEqual([
      ["PEN-3", { date: "2026-12-18", bucket: "later" }],
      ["PEN-2", { date: "2026-12-20", bucket: "active" }],
    ]);
    expect(board.buckets.backlog).toEqual([]);
    expect(board.buckets.active.map((x) => x.identifier)).toEqual(["PEN-5"]);
    expect(board.buckets.active[0]!.back).toBeUndefined(); // seen after it came back
  });
});

describe("edits", () => {
  const ctx = { me: "user-1", assignees: list, labels };

  it("keeps the hidden source marker when the description is edited", () => {
    expect(keepMarkers("Old\n\n<!-- source:source:slack:C1:1.2 -->", "New text <!-- sneaky -->")).toBe("New text\n\n<!-- source:source:slack:C1:1.2 -->");
    expect(keepMarkers("Plain", "New")).toBe("New");
    expect(paperclipUpdate(issue(), { description: "Edited" }, ctx).description).toBe("Edited\n\n<!-- source:source:slack:C1:1.2 -->");
  });

  it("assigns only to you, the Assistant or an Engineer, and clears the model override", () => {
    expect(paperclipUpdate(issue(), { assignee: CLAUDE }, ctx)).toEqual({ assigneeAgentId: CLAUDE, assigneeUserId: null, assigneeAdapterOverrides: null });
    expect(paperclipUpdate(issue({ assigneeAgentId: CLAUDE, assigneeUserId: null }), { assignee: "me" }, ctx)).toEqual({ assigneeUserId: "user-1", assigneeAgentId: null, assigneeAdapterOverrides: null });
    expect(() => paperclipUpdate(issue(), { assignee: "00000000-0000-0000-0000-0000000000ee" }, ctx)).toThrow(BadRequest);
  });

  it("sets model and effort for Engineers only, as Paperclip's picker stores them", () => {
    const onCodex = issue({ assigneeAgentId: CODEX, assigneeUserId: null });
    expect(paperclipUpdate(onCodex, { model: "gpt-5.6-sol", effort: "xhigh" }, ctx).assigneeAdapterOverrides).toEqual({ adapterConfig: { model: "gpt-5.6-sol", modelReasoningEffort: "xhigh" } });
    // Effort alone keeps the model override already there.
    const withModel = issue({ assigneeAgentId: CODEX, assigneeUserId: null, assigneeAdapterOverrides: { adapterConfig: { model: "gpt-6-astra" } } });
    expect(paperclipUpdate(withModel, { effort: "low" }, ctx).assigneeAdapterOverrides).toEqual({ adapterConfig: { model: "gpt-6-astra", modelReasoningEffort: "low" } });
    // The Engineer's primary model is no override.
    expect(paperclipUpdate(issue({ assigneeAgentId: CLAUDE, assigneeUserId: null }), { model: "claude-opus-5-5", effort: "" }, ctx).assigneeAdapterOverrides).toBeNull();
    expect(paperclipUpdate(issue(), { assignee: OPENROUTER, model: "z-ai/glm-5.3" }, ctx).assigneeAdapterOverrides).toEqual({ adapterConfig: { model: "openrouter/z-ai/glm-5.3" } });
    expect(() => paperclipUpdate(issue(), { model: "gpt-5.6-sol" }, ctx)).toThrow(/crew/);
    expect(() => paperclipUpdate(onCodex, { effort: "max" }, ctx)).toThrow(/effort/);
    expect(() => paperclipUpdate(issue(), { labelIds: ["00000000-0000-0000-0000-0000000000ff"] }, ctx)).toThrow(/label/);
  });

  it("accepts only known fields and values", () => {
    expect(UpdateSchema.safeParse({ status: "blocked" }).success).toBe(false);
    expect(UpdateSchema.safeParse({ assigneeAgentId: CODEX }).success).toBe(false);
    expect(UpdateSchema.safeParse({ model: "gpt; rm -rf" }).success).toBe(false);
    expect(UpdateSchema.safeParse({ status: "done", priority: "high" }).success).toBe(true);
  });
});

describe("comments", () => {
  it("names the author and hides markers", () => {
    expect(commentView({ id: "1", body: "Done.\n\n<!-- pennyworth-runner -->", authorType: "user", authorUserId: "user-1", createdAt: "t" }, "user-1", agents)).toMatchObject({ body: "Done.", author: { kind: "runner" } });
    expect(commentView({ id: "2", body: "Hi", authorType: "user", authorUserId: "user-1", createdAt: "t" }, "user-1", agents).author).toEqual({ kind: "me", name: "You" });
    expect(commentView({ id: "3", body: "Draft", authorType: "agent", authorAgentId: "00000000-0000-0000-0000-00000000000a", createdAt: "t" }, "user-1", agents).author).toEqual({ kind: "agent", name: "Assistant" });
  });

  it("reads an agent's question card, and only from the runner or an agent", () => {
    const card = '**Question:** Split?\n\n1. Split\n2. Keep\n\n<!-- pennyworth-ask {"options":["Split","Keep \\u002d\\u002d> one"],"recommended":0} -->\n\n<!-- pennyworth-runner -->';
    expect(commentView({ id: "1", body: card, authorType: "user", authorUserId: "user-1", createdAt: "t" }, "user-1", agents)).toMatchObject({ body: "**Question:** Split?\n\n1. Split\n2. Keep", ask: { options: ["Split", "Keep --> one"], recommended: 0 } });
    const typed = card.replace("\n\n<!-- pennyworth-runner -->", "");
    expect(commentView({ id: "2", body: typed, authorType: "user", authorUserId: "user-1", createdAt: "t" }, "user-1", agents).ask).toBeUndefined();
    expect(commentView({ id: "3", body: typed.replace('"recommended":0', '"recommended":9'), authorType: "agent", authorAgentId: "00000000-0000-0000-0000-00000000000a", createdAt: "t" }, "user-1", agents).ask).toEqual({ options: ["Split", "Keep --> one"], recommended: -1 });
  });

  it("says who reads your reply", () => {
    expect(replyTarget(issue({ assigneeAgentId: CODEX }), list)).toMatch(/runner/);
    expect(replyTarget(issue({ labels: [{ id: "x", name: "needs-review", color: "" }] }), list)).toMatch(/pick N/);
    expect(replyTarget(issue(), list)).toMatch(/Assistant picks up/);
  });
});

describe("request guard", () => {
  const hosts = ["localhost:3120", "127.0.0.1:3120"];
  const req = (method: string, headers: Record<string, string>) => ({ method, url: "/api/x", headers: { host: "localhost:3120", ...headers } });
  const ok = { "content-type": "application/json", "x-pennyworth-board": "1", origin: "http://localhost:3120", "sec-fetch-site": "same-origin" };

  it("answers only to its own host names (DNS rebinding)", () => {
    expect(checkRequest(req("GET", { host: "evil.example:3120" }), hosts)).toBe("unknown host");
    expect(checkRequest(req("GET", {}), hosts)).toBeUndefined();
  });

  it("takes writes only as same-origin JSON with the board header", () => {
    expect(checkRequest(req("POST", ok), hosts)).toBeUndefined();
    expect(checkRequest(req("POST", { ...ok, "content-type": "text/plain" }), hosts)).toBe("JSON only");
    expect(checkRequest(req("POST", { ...ok, "x-pennyworth-board": "" }), hosts)).toBe("missing board header");
    expect(checkRequest(req("POST", { ...ok, origin: "http://evil.example" }), hosts)).toBe("cross-origin");
    expect(checkRequest(req("POST", { ...ok, origin: "null" }), hosts)).toBe("opaque origin");
    expect(checkRequest(req("POST", { ...ok, "sec-fetch-site": "cross-site" }), hosts)).toBe("cross-site");
  });
});

describe("personas (D-45)", () => {
  const agent = (persona: unknown): Agent => ({ id: "00000000-0000-0000-0000-0000000000c1", name: "Engineer · Claude", status: "idle", adapterType: "claude_local", metadata: { setupKey: "pennyworth:engineer-claude", persona } });
  it("takes a well-formed persona and ignores anything else", () => {
    expect(personaOf(agent({ name: "Ada", voice: "Careful.", avatar: "ada" }))).toEqual({ name: "Ada", voice: "Careful.", avatar: "ada" });
    expect(personaOf(agent({ name: "Ada", voice: "Careful.", avatar: "../x" }))).toBeUndefined();
    expect(personaOf(agent(undefined))).toBeUndefined();
  });
  it("puts it on the assignee", () => {
    const [, ada] = assignees([agent({ name: "Ada", voice: "Careful.", avatar: "ada", extra: "dropped" })]);
    expect(ada).toMatchObject({ kind: "engineer", name: "Engineer · Claude", persona: { name: "Ada", voice: "Careful.", avatar: "ada" } });
    expect(ada!.persona).not.toHaveProperty("extra");
    expect(assignees([agent(undefined)])[1]).not.toHaveProperty("persona");
  });
});
