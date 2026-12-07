// The check on the Assistant's calendar writes (D-90), in code like memory's (D-61): calendar-mcp asks
// before every create, change or cancel, naming the user's comment. It's allowed only when that comment
// is the user's own (no agent, no runner or supervisor marker), on the task or its parent or parts, at
// most three days old, and asks for something on the calendar; and within a few writes per comment and
// per day. Agents choose the comment, never whether the user said it. calendar-mcp holds its own token
// (calendar_gate_token), which opens this route and nothing else on the internal API.
import type { Logger } from "pino";
import { z } from "zod";
import { BadRequest, RUNNER_MARKER, displayText } from "./board.js";
import { ownInstructions } from "./memoryapi.js";
import type { Comment, Issue, Paperclip } from "./paperclip.js";
import { SUPERVISOR_MARKER } from "./supervisor.js";

/** Words that ask for something on the calendar (checked on the user's comment, hidden markers stripped). */
export const CALENDAR_INTENT =
  /\b(schedul\w*|reschedul\w*|book\w*|calendar|invite\w*|invitation|meetings?|calls?|syncs?|1[:-]1s?|one[- ]on[- ]ones?|block\w*|slots?|focus time|events?|postpone\w*|push (it|this|that) (back|out|to)|move (it|this|that|the)\b|cancel\w*|appointments?|find (a )?time|set up (a )?time|put (it|this|that) on)\b/i;
const WINDOW_MS = 3 * 86_400_000;
const DAY_MS = 86_400_000;
/** Writes one comment can allow, and writes a day in all. */
export const CALENDAR_CAPS = { perComment: 10, perDay: 40, attendees: 25 };

const Ref = z.string().regex(/^(?:[0-9a-f-]{36}|[A-Z][A-Z0-9]{1,9}-\d{1,7})$/);
export const CalendarGateSchema = z
  .object({
    issue: Ref,
    comment: z.string().min(1).max(64),
    action: z.enum(["create", "update", "delete"]),
    summary: z.string().max(300),
    attendees: z.number().int().min(0).max(1000),
  })
  .strict();

/** A short yes to the agent's proposal just before it ("yes", "go ahead, send it"). */
export const AFFIRM = /^\W*(yes|yep|yeah|yup|sure|ok(ay)?|go ahead|go for it|do it|please do|sounds good|perfect|great|confirmed?|approved?|send (it|them|the invites?)|book it|lgtm|👍|✅)(?=\W|$)[\s\S]{0,120}$/iu;

export type GateResult = { ok: true; comment: Comment } | { ok: false; reason: string };

const isUsers = (c: Comment, me: string) =>
  c.authorType === "user" && c.authorUserId === me && !c.authorAgentId && !(c.body ?? "").includes(RUNNER_MARKER) && !(c.body ?? "").includes(SUPERVISOR_MARKER);

/** The comment and the thread it's in: on the task, or on the user's task it belongs to and that task's other parts (D-45). */
async function findInThread(pc: Paperclip, issue: Issue, id: string, me: string): Promise<{ comment: Comment; thread: Comment[] } | undefined> {
  const look = async (i: Issue) => {
    const thread = (await pc.comments(i.id)).filter((c) => !c.deletedAt);
    const comment = thread.find((c) => c.id === id);
    return comment ? { comment, thread } : undefined;
  };
  const own = await look(issue);
  if (own) return own;
  const task = issue.assigneeUserId === me && !issue.assigneeAgentId ? issue : issue.parentId ? await pc.issue(issue.parentId).catch(() => undefined) : undefined;
  if (!task || task.assigneeUserId !== me) return undefined;
  for (const other of [task, ...(await pc.children(task.id))].filter((i) => i.id !== issue.id)) {
    const found = await look(other);
    if (found) return found;
  }
  return undefined;
}

/**
 * The comment named, checked as the user's own words asking for a calendar change, or a short yes to the
 * agent's comment just before it when that comment proposed one; or why not.
 */
export async function calendarGate(pc: Paperclip, issue: Issue, commentId: string, now = Date.now()): Promise<GateResult> {
  const me = await pc.me();
  let comment: Comment | undefined;
  let thread: Comment[] = [];
  if (commentId === issue.id || commentId === issue.identifier) comment = ownInstructions(issue, me);
  else ({ comment, thread } = (await findInThread(pc, issue, commentId, me)) ?? { comment: undefined, thread: [] });
  if (!comment) return { ok: false, reason: "the comment it names isn't on this task or its parts" };
  if (!isUsers(comment, me)) return { ok: false, reason: "the comment it names isn't the user's own" };
  if (now - Date.parse(comment.createdAt) > WINDOW_MS) return { ok: false, reason: "the user's comment is more than 3 days old" };
  const text = displayText(comment.body);
  if (CALENDAR_INTENT.test(text)) return { ok: true, comment };
  if (AFFIRM.test(text)) {
    const before = thread.slice(0, thread.findIndex((c) => c.id === comment!.id)).at(-1);
    if (before && !isUsers(before, me) && CALENDAR_INTENT.test(displayText(before.body))) return { ok: true, comment };
    return { ok: false, reason: "the user's yes isn't an answer to a calendar proposal just before it" };
  }
  return { ok: false, reason: "the user's comment doesn't ask for anything on the calendar" };
}

/** POST /internal/calendar/authorize, for calendar-mcp. */
export function calendarRoutes(deps: { paperclip: Paperclip; log: Logger; fail: (status: number, message: string) => Error }) {
  const { paperclip: pc, log, fail } = deps;
  // Uses per comment, and every allowed write in the last day. In memory: a restart forgets them, which only resets the caps.
  const uses = new Map<string, number>();
  let day: number[] = [];
  return {
    method: "POST",
    path: /^\/internal\/calendar\/authorize$/,
    handle: async (_m: RegExpMatchArray, raw: unknown) => {
      const r = CalendarGateSchema.safeParse(raw);
      if (!r.success) throw new BadRequest(r.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; "));
      const input = r.data;
      const issue = await pc.issue(input.issue);
      const refuse = (reason: string) => {
        log.info({ issue: issue.identifier, action: input.action, comment: input.comment, reason }, "calendar write refused");
        return { ok: false, reason };
      };
      if (input.attendees > CALENDAR_CAPS.attendees) return refuse(`at most ${CALENDAR_CAPS.attendees} guests on one event`);
      const gate = await calendarGate(pc, issue, input.comment);
      if (!gate.ok) return refuse(gate.reason);
      const now = Date.now();
      day = day.filter((t) => now - t < DAY_MS);
      if (day.length >= CALENDAR_CAPS.perDay) throw fail(429, `at most ${CALENDAR_CAPS.perDay} calendar changes a day`);
      const key = gate.comment.id;
      if ((uses.get(key) ?? 0) >= CALENDAR_CAPS.perComment) return refuse(`one comment allows at most ${CALENDAR_CAPS.perComment} calendar changes`);
      uses.set(key, (uses.get(key) ?? 0) + 1);
      day.push(now);
      log.info({ issue: issue.identifier, action: input.action, comment: key, attendees: input.attendees }, "calendar write allowed");
      return { ok: true };
    },
  };
}

export interface CalendarStatus {
  configured: boolean;
  state: "ok" | "expired" | "missing" | "unknown";
  since: string;
  account?: string;
  detail?: string;
}

/** calendar-mcp's sign-in state for Settings, through the same token. Undefined when it doesn't answer. */
export async function calendarStatus(url: string, token: string, fetchImpl: typeof fetch = fetch): Promise<CalendarStatus | null> {
  try {
    const res = await fetchImpl(`${url}/auth/status`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(20_000) });
    if (!res.ok) return null;
    return (await res.json()) as CalendarStatus;
  } catch {
    return null;
  }
}
