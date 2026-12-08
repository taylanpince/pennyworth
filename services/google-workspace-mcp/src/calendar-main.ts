// calendar-mcp (D-90): the Assistant's writes to the user's own calendar, a separate process from the
// read-only google-workspace-mcp, on the main Google sign-in's primary account (mounted read-only here),
// whose consent adds calendar.events and calendar.events.freebusy. Every write is checked by the board
// first (POST /internal/calendar/authorize: the comment it names must be the user's own and ask for it).
import { createServer, type IncomingMessage } from "node:http";
import { readFileSync, statSync } from "node:fs";
import { timingSafeEqual } from "node:crypto";
import pino from "pino";
import { z } from "zod";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { AssistantCalendar, CalendarRefused, CreateInput, DeleteInput, FreeBusyInput, UpdateInput, type Gate, type Refund } from "./calendar-assistant.js";
import { CALENDAR_WRITE_SCOPES, MEET_SETTINGS_SCOPE, type StoredCredentials } from "./google.js";

const log = pino({ level: process.env.LOG_LEVEL ?? "info", base: { svc: "calendar-mcp" }, redact: ["authorization", "*.authorization", "token", "*.token"] });
const secret = (file: string | undefined) => (file ? readFileSync(file, "utf8").trim() : "");
const mcpToken = secret(process.env.MCP_TOKEN_FILE);
const gateToken = secret(process.env.CALENDAR_GATE_TOKEN_FILE);
if (!mcpToken || !gateToken) throw new Error("MCP_TOKEN_FILE and CALENDAR_GATE_TOKEN_FILE are required");
const credsFile = process.env.CALENDAR_CREDENTIALS_FILE ?? "/credentials/google_oauth.json";
const board = (process.env.BOARD_URL ?? "http://board:3122").replace(/\/$/, "");
const calendarId = process.env.CALENDAR_ID || "primary";
const port = Number(process.env.PORT ?? 8094);

type Account = { refresh_token: string; scopes?: string[]; client_id?: string; client_secret?: string };
type CredsFile = { client_id?: string; client_secret?: string; primary?: string; accounts?: Record<string, Account> };
/** The primary Google account, once its consent includes the calendar's writes; read on every call, so a Reconnect applies at once. */
function account(): { email?: string; creds: StoredCredentials; meetSettings: boolean } {
  const c = JSON.parse(readFileSync(credsFile, "utf8")) as CredsFile;
  const email = c.primary;
  const a = email ? c.accounts?.[email] : undefined;
  const clientId = a?.client_id ?? c.client_id;
  if (!clientId || !a?.refresh_token) throw new CalendarRefused("Google isn't signed in: the user connects it in Settings, Google");
  if (!CALENDAR_WRITE_SCOPES.every((s) => a.scopes?.includes(s)))
    throw new CalendarRefused(`calendar writes aren't allowed yet: the user reconnects ${email} in Settings, Google, once`);
  return { email, creds: { client_id: clientId, client_secret: a.client_secret ?? c.client_secret, refresh_token: a.refresh_token }, meetSettings: Boolean(a.scopes?.includes(MEET_SETTINGS_SCOPE)) };
}

/** The board's check (D-90). It fails closed: no answer, no write. */
const gate: Gate = async (req) => {
  try {
    const res = await fetch(`${board}/internal/calendar/authorize`, {
      method: "POST",
      headers: { authorization: `Bearer ${gateToken}`, "content-type": "application/json" },
      body: JSON.stringify(req),
      signal: AbortSignal.timeout(20_000),
    });
    const j = (await res.json().catch(() => ({}))) as { ok?: boolean; grant?: string; reason?: string; error?: string };
    log.info({ issue: req.issue, action: req.action, attendees: req.attendees, ok: j.ok === true, reason: j.reason ?? j.error }, "calendar write checked");
    if (res.ok && j.ok === true && typeof j.grant === "string") return { ok: true, grant: j.grant };
    return { ok: false, reason: j.reason ?? j.error ?? `the board answered ${res.status}` };
  } catch (err) {
    log.warn({ err: (err as Error).message }, "the board's calendar check failed");
    return { ok: false, reason: "the board couldn't be asked" };
  }
};

/** Nothing went out: the grant goes back to the board's caps. A failure here only keeps the charge. */
const refund: Refund = async (grant) => {
  const res = await fetch(`${board}/internal/calendar/refund`, {
    method: "POST",
    headers: { authorization: `Bearer ${gateToken}`, "content-type": "application/json" },
    body: JSON.stringify({ grant }),
    signal: AbortSignal.timeout(20_000),
  });
  log.info({ grant, ok: res.ok }, "calendar grant given back");
};

const calendar = new AssistantCalendar(calendarId, () => account().creds, gate, refund);

const TOOLS = {
  calendar_create_event: {
    input: CreateInput,
    run: (a: unknown) => calendar.create(a),
    write: true,
    description:
      "Put an event on the user's own calendar, only when the user's comment asks for it. `comment` is that comment's id (from task_comments) and `task` the task it's on: the board checks it's the user's own and asks for this, and refuses otherwise. Guests in `attendees` get Google's invitation from the user; `meet: true` adds a Google Meet link. A series is one event with `recurrence` (`frequency` daily/weekly/monthly, `interval` 2 for every other, `weekdays` for a weekly one, `until` or `count`, and `skip`: dates with no meeting), and needs `timeZone` on start and end. `meet_artifacts` (`recording`, `transcript`, `notes` for Gemini notes) turns on what Meet does by itself in the call, for every meeting of a series; the answer's `meet_settings` says whether it took. `request_id` must stay the same on a retry (the task plus what the event is, e.g. PEN-12-design-review). Times carry their UTC offset, or `date` for all-day. Before making a series, check the calendar for one that already exists.",
  },
  calendar_update_event: {
    input: UpdateInput,
    run: (a: unknown) => calendar.update(a),
    write: true,
    description:
      "Move or change an event Pennyworth made (its id from calendar_create_event or the calendar reads), only when the user's comment asks for it; `task` and `comment` as for calendar_create_event. Give only what changes; `attendees` replaces the guest list; `recurrence` replaces a series' cadence (on the series' own id, not one meeting's); `meet_artifacts` as for calendar_create_event. On a series' id the change applies to every meeting; on one meeting's id, to that one. Guests get Google's update. Events the user or someone else made can't be changed here.",
  },
  calendar_delete_event: {
    input: DeleteInput,
    run: (a: unknown) => calendar.delete(a),
    write: true,
    description: "Cancel an event Pennyworth made, only when the user's comment asks for it; `task` and `comment` as for calendar_create_event. Guests get Google's cancellation.",
  },
  calendar_free_busy: {
    input: FreeBusyInput,
    run: (a: unknown) => calendar.freeBusy(a),
    write: false,
    description: "When people (and the user, by their email) are busy between two times, at most 31 days apart, to find a slot before proposing or making an event. Read-only. Calendars that aren't shared with the user say `unavailable`.",
  },
} as const;
type ToolName = keyof typeof TOOLS;

function buildServer(): Server {
  const server = new Server({ name: "calendar-mcp", version: "0.1.0" }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: Object.entries(TOOLS).map(([name, t]) => ({
      name,
      description: t.description,
      inputSchema: z.toJSONSchema(t.input) as never,
      annotations: t.write ? { readOnlyHint: false, destructiveHint: name === "calendar_delete_event", openWorldHint: false } : { readOnlyHint: true },
    })),
  }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    const tool = TOOLS[params.name as ToolName];
    try {
      if (!tool) throw new CalendarRefused(`unknown tool ${params.name}`);
      const out = await tool.run(params.arguments ?? {});
      if (tool.write) log.info({ tool: params.name, id: (out as { id?: string }).id }, "calendar written");
      return { content: [{ type: "text", text: JSON.stringify(out) }] };
    } catch (err) {
      const message = err instanceof z.ZodError ? err.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ") : (err as Error).message;
      if (!(err instanceof CalendarRefused) && !(err instanceof z.ZodError)) log.error({ tool: params.name, err: message }, "calendar call failed");
      return { isError: true, content: [{ type: "text", text: message }] };
    }
  });
  return server;
}

function bearer(req: IncomingMessage, expected: string): boolean {
  const presented = Buffer.from((req.headers.authorization ?? "").replace(/^Bearer\s+/i, ""));
  const want = Buffer.from(expected);
  return presented.length === want.length && timingSafeEqual(presented, want);
}

/**
 * Sign-in state for Settings, at most five minutes old, and fresh as soon as the sign-in file changes:
 * a Reconnect in Settings shows here at once, not five minutes later.
 */
let status: { at: number; file: number; body: Record<string, unknown> } | undefined;
async function authStatus(): Promise<Record<string, unknown>> {
  let file = 0;
  try {
    file = statSync(credsFile).mtimeMs;
  } catch {}
  if (status && status.file === file && Date.now() - status.at < 5 * 60_000) return status.body;
  const prev = status?.body;
  let body: Record<string, unknown>;
  try {
    const a = account();
    await calendar.token();
    body = { configured: true, state: "ok", account: a.email, ...(a.meetSettings ? {} : { detail: "Reconnect Google once to let Alfred turn on recording, transcripts and Gemini notes in Meet." }) };
  } catch (err) {
    const msg = (err as Error).message;
    const missing = /isn't signed in|aren't allowed yet|ENOENT/.test(msg);
    body = { configured: true, state: missing ? "missing" : /expired/.test(msg) ? "expired" : "unknown", detail: msg.slice(0, 200) };
  }
  body.since = prev && prev.state === body.state ? prev.since : new Date().toISOString();
  status = { at: Date.now(), file, body };
  return body;
}

const http = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost");
  if (url.pathname === "/healthz") return void res.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}');
  if (url.pathname === "/auth/status" && req.method === "GET") {
    if (!bearer(req, gateToken)) return void res.writeHead(401).end();
    return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(await authStatus()));
  }
  if (url.pathname !== "/mcp") return void res.writeHead(404).end();
  if (!bearer(req, mcpToken)) return void res.writeHead(401).end();
  if (req.method !== "POST") return void res.writeHead(405).end();
  try {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const c of req) {
      size += (c as Buffer).length;
      if (size > 64_000) throw new Error("request too large");
      chunks.push(c as Buffer);
    }
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined;
    const server = buildServer();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  } catch (err) {
    log.error({ err: (err as Error).message }, "request failed");
    if (!res.headersSent) res.writeHead(400).end();
  }
});

http.listen(port, "0.0.0.0", () => log.info({ port, calendar: calendarId === "primary" ? "primary" : "configured" }, "calendar-mcp listening"));
for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, () => http.close(() => process.exit(0)));
