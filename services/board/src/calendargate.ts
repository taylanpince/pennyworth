// The check on the Assistant's calendar writes (D-90), in code like memory's (D-61): calendar-mcp asks
// before every create, change or cancel, naming the user's comment. It's allowed only when that comment
// is the user's own (no agent, no runner or supervisor marker), on the task or its parent or parts, at
// most three days old, and asks for that action on the calendar: one of the action's verbs and something
// on a calendar (a meeting, a time, a day), never a question asking what's there. Or the whole comment is a
// short yes right after an agent's question proposing that action. Then within a few writes and guests
// per comment and writes per day, where a retry of the same write counts once. Agents choose the comment,
// never whether the user said it. calendar-mcp holds its own token (calendar_gate_token), which opens this
// route and nothing else on the internal API.
import type { Logger } from "pino";
import { z } from "zod";
import { BadRequest, RUNNER_MARKER, displayText } from "./board.js";
import { ownInstructions } from "./memoryapi.js";
import type { Comment, Issue, Paperclip } from "./paperclip.js";
import { SUPERVISOR_MARKER } from "./supervisor.js";

export type CalendarAction = "create" | "update" | "delete";

/** Imperative verbs per action, base forms only ("cancel", not "cancelled"; "block", not "blocked"). */
const VERBS: Record<CalendarAction, RegExp> = {
  create: /\b(schedule|book|set up|arrange|organi[sz]e|invite|send (an? |the )?invites?|put|add|block( out| off)?|find (a )?time|create|make)\b/i,
  update: /\b(reschedule|move|push|postpone|shift|change|rename|update|add|invite|remove|uninvite|extend|shorten|make)\b/i,
  delete: /\b(cancel|delete|remove|drop|call off|scrap)\b/i,
};
/** Something that lives on a calendar: a meeting word, a length of time, a day or a clock time. */
const ON_CALENDAR =
  /\b(meetings?|calls?|syncs?|1[:-]1s?|one[- ]on[- ]ones?|events?|(the|an|that|this|my) invites?|invitations?|calendar|slots?|appointments?|sessions?|catch[- ]?ups?|stand-?ups?|lunch|coffee|dinner|focus time|(\d+|an?|half an?|one|two|three|four) (min(ute)?s?|hours?|hrs?)|today|tomorrow|tonight|(mon|tues|wednes|thurs|fri|satur|sun)days?|next week|this week|\d{1,2}(:\d{2})?\s?(am|pm)|\d{1,2}:\d{2})\b/i;
/** A question asking what's there ("what's on my calendar tomorrow?"), not asking for a change. */
const INFO_QUESTION = /^\W*(what|when|where|who|which|how|why|is|are|am|do|does|did|was|were|have|has)\b[^]*\?\W*$/i;

/** The user's words ask for this action on the calendar. */
export function asksFor(text: string, action: CalendarAction): boolean {
  const t = text.trim();
  return !INFO_QUESTION.test(t) && VERBS[action].test(t) && ON_CALENDAR.test(t);
}

/** The whole comment is a short yes ("yes", "yes please, send it", "👍"). */
export const AFFIRM = /^\W*(yes|yep|yeah|yup|sure|ok(ay)?|go ahead|do it|please do|sounds good|send it|book it|confirmed|👍|✅)([\s,.!]+(please|thanks|thank you|go ahead|do it|send it|book it))*[\s.!]*$/iu;

const WINDOW_MS = 3 * 86_400_000;
const DAY_MS = 86_400_000;
/** Writes and guests one comment can allow, writes a day in all, and guests on one event. */
export const CALENDAR_CAPS = { perComment: 10, guestsPerComment: 50, perDay: 40, attendees: 25 };

const Ref = z.string().regex(/^(?:[0-9a-f-]{36}|[A-Z][A-Z0-9]{1,9}-\d{1,7})$/);
export const CalendarGateSchema = z
  .object({
    issue: Ref,
    comment: z.string().min(1).max(64),
    action: z.enum(["create", "update", "delete"]),
    /** Which write this is (the create's request id, the event changed): a retry of the same write counts once. */
    key: z.string().min(1).max(300),
    summary: z.string().max(300),
    attendees: z.number().int().min(0).max(1000),
  })
  .strict();

export type GateResult = { ok: true; comment: Comment } | { ok: false; reason: string };

const marked = (c: Comment) => (c.body ?? "").includes(RUNNER_MARKER) || (c.body ?? "").includes(SUPERVISOR_MARKER);
const isUsers = (c: Comment, me: string) => c.authorType === "user" && c.authorUserId === me && !c.authorAgentId && !marked(c);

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

const ACTION_WORDS: Record<CalendarAction, string> = { create: "put something on the calendar", update: "change an event", delete: "cancel an event" };

/**
 * The comment named, checked as the user's own words asking for this action on the calendar, or a short yes
 * right after an agent's question proposing it; or why not.
 */
export async function calendarGate(pc: Paperclip, issue: Issue, commentId: string, action: CalendarAction, now = Date.now()): Promise<GateResult> {
  const me = await pc.me();
  let comment: Comment | undefined;
  let thread: Comment[] = [];
  if (commentId === issue.id || commentId === issue.identifier) comment = ownInstructions(issue, me);
  else ({ comment, thread } = (await findInThread(pc, issue, commentId, me)) ?? { comment: undefined, thread: [] });
  if (!comment) return { ok: false, reason: "the comment it names isn't on this task or its parts" };
  if (!isUsers(comment, me)) return { ok: false, reason: "the comment it names isn't the user's own" };
  const at = Date.parse(comment.createdAt);
  // Fails closed on a date it can't read, or one in the future.
  if (!Number.isFinite(at) || at - now > 5 * 60_000) return { ok: false, reason: "the user's comment has no usable date" };
  if (now - at > WINDOW_MS) return { ok: false, reason: "the user's comment is more than 3 days old" };
  const text = displayText(comment.body);
  if (asksFor(text, action)) return { ok: true, comment };
  if (AFFIRM.test(text)) {
    const before = thread.slice(0, thread.findIndex((c) => c.id === comment!.id)).at(-1);
    const proposal = before && before.authorType === "agent" && !marked(before) ? displayText(before.body) : "";
    if (proposal.includes("?") && VERBS[action].test(proposal) && ON_CALENDAR.test(proposal)) return { ok: true, comment };
    return { ok: false, reason: `the user's yes doesn't answer an agent's question, just before it, proposing to ${ACTION_WORDS[action]}` };
  }
  return { ok: false, reason: `the user's comment doesn't ask to ${ACTION_WORDS[action]}` };
}

/** POST /internal/calendar/authorize, for calendar-mcp. */
export function calendarRoutes(deps: { paperclip: Paperclip; log: Logger; fail: (status: number, message: string) => Error }) {
  const { paperclip: pc, log, fail } = deps;
  // Per comment: the writes it allowed (by key) and their guests. And every write allowed in the last day.
  // In memory: a restart forgets them, which only resets the caps. Comments past the window are dropped.
  const uses = new Map<string, { at: number; writes: Map<string, number> }>();
  let day: { at: number; key: string }[] = [];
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
      const gate = await calendarGate(pc, issue, input.comment, input.action);
      if (!gate.ok) return refuse(gate.reason);
      const now = Date.now();
      for (const [id, u] of uses) if (now - u.at > WINDOW_MS + DAY_MS) uses.delete(id);
      day = day.filter((d) => now - d.at < DAY_MS);
      const id = gate.comment.id;
      const key = `${input.action}:${input.key}`;
      const u = uses.get(id) ?? { at: now, writes: new Map<string, number>() };
      const again = u.writes.has(key);
      if (!again) {
        if (day.length >= CALENDAR_CAPS.perDay) throw fail(429, `at most ${CALENDAR_CAPS.perDay} calendar changes a day`);
        if (u.writes.size >= CALENDAR_CAPS.perComment) return refuse(`one comment allows at most ${CALENDAR_CAPS.perComment} calendar changes`);
      }
      const guests = [...u.writes].reduce((n, [k, g]) => n + (k === key ? 0 : g), 0) + input.attendees;
      if (guests > CALENDAR_CAPS.guestsPerComment) return refuse(`one comment allows at most ${CALENDAR_CAPS.guestsPerComment} guests in all`);
      u.writes.set(key, input.attendees);
      uses.set(id, u);
      if (!again) day.push({ at: now, key });
      log.info({ issue: issue.identifier, action: input.action, comment: id, attendees: input.attendees, retry: again }, "calendar write allowed");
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
