// The check on the Assistant's calendar writes (D-90), in code like memory's (D-61): calendar-mcp asks
// before every create, change or cancel, naming the user's comment. It's allowed only when that comment
// is the user's own (no agent, no runner or supervisor marker), on the task or its parent or parts, at
// most three days old, and asks for that action on the calendar (`asksFor`), never a question asking
// what's there. Or the whole comment is a bare yes right after an agent's question proposing that action.
// Every allowed write is charged against the comment's and the day's caps (writes and guests) and given
// back only when calendar-mcp reports that Google refused it: a retry after a failure costs nothing, a
// write that went out always counts, and a crash mid-write keeps the charge. Agents choose the comment,
// never whether the user said it. calendar-mcp holds its own token (calendar_gate_token), which opens
// these two routes and nothing else on the internal API.
import { randomUUID } from "node:crypto";
import type { Logger } from "pino";
import { z } from "zod";
import { BadRequest, RUNNER_MARKER, displayText, notUsersWords } from "./board.js";
import { ownInstructions } from "./memoryapi.js";
import type { Comment, Issue, Paperclip } from "./paperclip.js";
import { SUPERVISOR_MARKER } from "./supervisor.js";

export type CalendarAction = "create" | "update" | "delete";

/** Imperative verbs per action, base forms only ("cancel", not "cancelled"; "block", not "blocked"). */
const VERBS: Record<CalendarAction, RegExp> = {
  create: /\b(schedule|book|set up|arrange|organi[sz]e|invite(?! me\b)|send (an? |the )?invites?|put (it|this|that|them|\w+) on (my|the|our) calendar|block( out| off)?|find (a )?time)\b/i,
  // "update me on…" asks for news, not a change.
  update: /\b(reschedule|move|push|postpone|shift|change|rename|update(?! (me|us|you|him|her|them)\b)|add|invite(?! me\b)|remove|uninvite|extend|shorten)\b/i,
  delete: /\b(cancel|delete|remove|drop|call off|scrap)\b/i,
};
/** A thing that lives on a calendar. Not "event" (event listeners, events tables) nor bare times. */
const MEETING =
  /\b(meetings?|calls?|syncs?|1[:-]1s?|one[- ]on[- ]ones?|(the|an|that|this|my) invites?|invitations?|calendar|appointments?|catch[- ]?ups?|stand-?ups?|lunch|coffee|dinner|focus time|time slots?|(design |code )?reviews?|demos?|interviews?|retros?|retrospectives?|kick-?offs?|workshops?|check-?ins?)\b/i;
/** A length of time ("30 minutes", "two hours"). */
const DURATION = /\b(\d+|an?|half an?|one|two|three|four) (min(ute)?s?|hours?|hrs?)\b/i;
/** A point in time: a day or a clock time. */
const WHEN = /\b(today|tomorrow|tonight|(mon|tues|wednes|thurs|fri|satur|sun)days?|next week|this week|\d{1,2}(:\d{2})?\s?(am|pm)|\d{1,2}:\d{2})\b/i;
const IT = /\b(it|that|this|them)\b/i;
/** A question asking what's there ("what's on my calendar tomorrow?"), not asking for a change. */
const INFO_QUESTION = /^\W*(what|when|where|who|which|how|why|is|are|am|do|does|did|was|were|have|has)\b[^]*\?\W*$/i;

/**
 * The words name this action and its object. Booking needs a meeting, or time with someone ("30 minutes
 * with Ana") or blocked out ("block two hours"); a change or cancel needs a meeting, or "it" and when ("move
 * it to 4pm"). Proposals are checked with this too.
 */
function names(t: string, action: CalendarAction): boolean {
  if (!VERBS[action].test(t)) return false;
  if (MEETING.test(t)) return true;
  if (action === "create") return DURATION.test(t) && (/\bwith\b/i.test(t) || /\bblock\b/i.test(t));
  return WHEN.test(t) && IT.test(t);
}

/** The user's words ask for this action on the calendar. */
export function asksFor(text: string, action: CalendarAction): boolean {
  const t = text.trim();
  return !INFO_QUESTION.test(t) && names(t, action);
}

/** The whole comment is a short yes ("yes", "yes please, send it", "👍"). */
export const AFFIRM = /^\W*(yes|yep|yeah|yup|sure|ok(ay)?|go ahead|do it|please do|sounds good|send it|book it|confirmed|👍|✅)([\s,.!]+(please|thanks|thank you|go ahead|do it|send it|book it))*[\s.!]*$/iu;

const WINDOW_MS = 3 * 86_400_000;
const DAY_MS = 86_400_000;
/** How long calendar-mcp has to give a grant back after Google refused the write. */
const REFUND_MS = 10 * 60_000;
/**
 * Writes and guests one comment can allow, writes a day in all, and guests on one event. A series is one write.
 * Sized for one approval rebuilding a week of 1:1s and huddles (PEN-7773: about 20 series, 50 guests).
 */
export const CALENDAR_CAPS = { perComment: 25, guestsPerComment: 120, perDay: 60, attendees: 25 };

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
const RefundSchema = z.object({ grant: z.string().uuid() }).strict();

export type GateResult = { ok: true; comment: Comment } | { ok: false; reason: string };

// The runner's, the supervisor's and a CLI's (D-91) comments are never the user's word.
const marked = (c: Comment) => (c.body ?? "").includes(RUNNER_MARKER) || (c.body ?? "").includes(SUPERVISOR_MARKER) || notUsersWords(c.body);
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
 * The comment named, checked as the user's own words asking for this action on the calendar, or a bare yes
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
    if (proposal.includes("?") && names(proposal, action)) return { ok: true, comment };
    return { ok: false, reason: `the user's yes doesn't answer an agent's question, just before it, proposing to ${ACTION_WORDS[action]}` };
  }
  return { ok: false, reason: `the user's comment doesn't ask to ${ACTION_WORDS[action]}` };
}

interface Grant {
  comment: string;
  attendees: number;
  at: number;
}

/** POST /internal/calendar/authorize and /internal/calendar/refund, for calendar-mcp. */
export function calendarRoutes(deps: { paperclip: Paperclip; log: Logger; fail: (status: number, message: string) => Error }) {
  const { paperclip: pc, log, fail } = deps;
  // Every grant not given back, kept past the comments' window. In memory: a restart forgets them, which only resets the caps.
  const grants = new Map<string, Grant>();
  return [
    {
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
        for (const [id, g] of grants) if (now - g.at > WINDOW_MS + DAY_MS) grants.delete(id);
        const live = [...grants.values()];
        const mine = live.filter((g) => g.comment === gate.comment.id);
        if (live.filter((g) => now - g.at < DAY_MS).length >= CALENDAR_CAPS.perDay) throw fail(429, `at most ${CALENDAR_CAPS.perDay} calendar changes a day`);
        if (mine.length >= CALENDAR_CAPS.perComment) return refuse(`one comment allows at most ${CALENDAR_CAPS.perComment} calendar changes`);
        if (mine.reduce((n, g) => n + g.attendees, 0) + input.attendees > CALENDAR_CAPS.guestsPerComment)
          return refuse(`one comment allows at most ${CALENDAR_CAPS.guestsPerComment} guests in all`);
        const grant = randomUUID();
        grants.set(grant, { comment: gate.comment.id, attendees: input.attendees, at: now });
        log.info({ issue: issue.identifier, action: input.action, comment: gate.comment.id, attendees: input.attendees, grant }, "calendar write allowed");
        return { ok: true, grant };
      },
    },
    {
      // Google refused the write (or there was nothing to write): the grant goes back. Only a recent one, once.
      method: "POST",
      path: /^\/internal\/calendar\/refund$/,
      handle: async (_m: RegExpMatchArray, raw: unknown) => {
        const r = RefundSchema.safeParse(raw);
        if (!r.success) throw new BadRequest("grant: a grant id from /internal/calendar/authorize");
        const g = grants.get(r.data.grant);
        const ok = Boolean(g && Date.now() - g.at < REFUND_MS);
        if (ok) grants.delete(r.data.grant);
        log.info({ grant: r.data.grant, refunded: ok }, "calendar grant given back");
        return { ok };
      },
    },
  ];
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
