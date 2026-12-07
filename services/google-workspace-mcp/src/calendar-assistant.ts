// The user's own calendar, written by the Assistant on the user's word (D-90). The main Google sign-in's
// primary account (its consent adds calendar.events and calendar.events.freebusy), one fixed calendar,
// and no write without the board's check that a comment of the user's asks for it. Events it makes
// carry a private marker; only those can be changed or deleted, so the user's own events, and events
// other people organized, are never touched.
import { createHash } from "node:crypto";
import { z } from "zod";
import type { StoredCredentials } from "./google.js";

const API = "https://www.googleapis.com/calendar/v3";
/** The private extended property on every event made here (only the calendar's own copy carries it). */
export const MARKER = "pennyworth";

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const time = z.union([
  z.object({ date }).strict(),
  z.object({ dateTime: z.string().datetime({ offset: true }), timeZone: z.string().regex(/^[A-Za-z_]+(?:\/[A-Za-z0-9_+-]+){0,2}$/).max(64).optional() }).strict(),
]);
type Time = z.infer<typeof time>;
const Task = z.string().regex(/^(?:[0-9a-f-]{36}|[A-Z][A-Z0-9]{1,9}-\d{1,7})$/, "the task's identifier, e.g. PEN-12");
const Comment = z.string().min(1).max(64);
const Attendee = z.object({ email: z.string().email().max(320), optional: z.boolean().optional() }).strict();
const EventId = z.string().regex(/^[a-v0-9]{5,1024}$/, "a Google Calendar event id");
/** Most guests one event may have: a meeting, not a mailing list. */
export const MAX_ATTENDEES = 25;

const startsBeforeEnd = (start: Time, end: Time) => {
  const s = "date" in start ? start.date : start.dateTime;
  const e = "date" in end ? end.date : end.dateTime;
  return "date" in start === "date" in end && Number.isFinite(Date.parse(s)) && Date.parse(e) > Date.parse(s);
};
const uniqueGuests = (list: { email: string }[] | undefined) => !list || new Set(list.map((a) => a.email.toLowerCase())).size === list.length;

const Fields = {
  summary: z.string().trim().min(1).max(300),
  description: z.string().max(8000).optional(),
  location: z.string().max(1000).optional(),
  attendees: z.array(Attendee).max(MAX_ATTENDEES).optional(),
  meet: z.boolean().optional(),
};

export const CreateInput = z
  .object({ task: Task, comment: Comment, request_id: z.string().min(8).max(200), ...Fields, start: time, end: time })
  .strict()
  .refine((a) => startsBeforeEnd(a.start, a.end), "end must follow start, with matching date types")
  .refine((a) => uniqueGuests(a.attendees), "each guest once");

export const UpdateInput = z
  .object({ task: Task, comment: Comment, event_id: EventId, ...Fields, summary: Fields.summary.optional(), start: time.optional(), end: time.optional() })
  .strict()
  .refine((a) => (a.start === undefined) === (a.end === undefined), "give both start and end, or neither")
  .refine((a) => !a.start || !a.end || startsBeforeEnd(a.start, a.end), "end must follow start, with matching date types")
  .refine((a) => uniqueGuests(a.attendees), "each guest once");

export const DeleteInput = z.object({ task: Task, comment: Comment, event_id: EventId }).strict();

export const FreeBusyInput = z
  .object({ emails: z.array(z.string().email().max(320)).min(1).max(20), time_min: z.string().datetime({ offset: true }), time_max: z.string().datetime({ offset: true }) })
  .strict()
  .refine((a) => Date.parse(a.time_max) > Date.parse(a.time_min) && Date.parse(a.time_max) - Date.parse(a.time_min) <= 31 * 86_400_000, "time_max must follow time_min, at most 31 days later");

/** What the board is asked before a write: the user's comment, and what it would allow. */
export interface GateRequest {
  issue: string;
  comment: string;
  action: "create" | "update" | "delete";
  summary: string;
  attendees: number;
}
/** The board's check: a grant, charged against the caps, or why not. */
export type Gate = (req: GateRequest) => Promise<{ ok: true; grant: string } | { ok: false; reason: string }>;
/** Gives a grant back to the board when nothing went out. */
export type Refund = (grant: string) => Promise<void>;

/** A refusal the agent should pass on to the user, not retry. */
export class CalendarRefused extends Error {}
/** Google answered and didn't make the change. */
class NotWritten extends Error {}

interface GoogleEvent {
  id: string;
  status?: string;
  summary?: string;
  htmlLink?: string;
  hangoutLink?: string;
  attendees?: { email: string }[];
  organizer?: { self?: boolean };
  extendedProperties?: { private?: Record<string, string> };
}

export class AssistantCalendar {
  constructor(
    private readonly calendarId: string,
    private readonly creds: () => StoredCredentials,
    private readonly gate: Gate,
    private readonly refund: Refund,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    if (!calendarId) throw new Error("A calendar ID is required");
  }

  private get events() {
    return `${API}/calendars/${encodeURIComponent(this.calendarId)}/events`;
  }

  /** A fresh access token; "expired" when Google refuses the refresh token itself. */
  async token(): Promise<string> {
    const c = this.creds();
    const res = await this.fetchImpl("https://oauth2.googleapis.com/token", {
      method: "POST",
      body: new URLSearchParams({ client_id: c.client_id, client_secret: c.client_secret ?? "", refresh_token: c.refresh_token, grant_type: "refresh_token" }),
      signal: AbortSignal.timeout(15_000),
    });
    const t = (await res.json().catch(() => ({}))) as { access_token?: string; error?: string };
    if (!res.ok || !t.access_token) throw new CalendarRefused(t.error === "invalid_grant" ? "the Google sign-in expired: the user reconnects it in Settings, Google" : `Google's sign-in failed (${t.error ?? res.status})`);
    return t.access_token;
  }

  private async call(url: string, init: RequestInit = {}): Promise<Response> {
    const token = await this.token();
    return this.fetchImpl(url, { ...init, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, signal: AbortSignal.timeout(30_000) });
  }

  /**
   * Asks the board, then writes. The grant goes back only when nothing went out: Google answered with an
   * error, the sign-in failed before sending, or the event already existed. A timeout or a dropped
   * connection keeps it, since the write may have reached Google.
   */
  private async write<T>(req: GateRequest, fn: () => Promise<{ value: T; wrote: boolean }>): Promise<T> {
    const r = await this.gate(req);
    if (!r.ok) throw new CalendarRefused(`not done: ${r.reason}. Nothing changed on the calendar; ask the user, and use the comment where they say so.`);
    let out: { value: T; wrote: boolean };
    try {
      out = await fn();
    } catch (err) {
      if (err instanceof NotWritten || err instanceof CalendarRefused) await this.refund(r.grant).catch(() => {});
      if (err instanceof NotWritten) throw new Error(err.message);
      throw err;
    }
    if (!out.wrote) await this.refund(r.grant).catch(() => {});
    return out.value;
  }

  /** An event Pennyworth made on this calendar, or a refusal. */
  private async own(eventId: string): Promise<GoogleEvent> {
    const res = await this.call(`${this.events}/${encodeURIComponent(eventId)}`);
    if (res.status === 404 || res.status === 410) throw new CalendarRefused("there's no such event on the calendar");
    if (!res.ok) throw new Error(`Calendar read failed (${res.status})`);
    const ev = (await res.json()) as GoogleEvent;
    if (ev.status === "cancelled") throw new CalendarRefused("that event was already cancelled");
    if (ev.extendedProperties?.private?.[MARKER] !== "1" || ev.organizer?.self === false)
      throw new CalendarRefused("only events Pennyworth made can be changed or deleted; the user changes this one in Calendar themselves");
    return ev;
  }

  async create(raw: unknown) {
    const a = CreateInput.parse(raw);
    const { task, comment, request_id, meet, ...event } = a;
    // The same request makes the same event: a retry finds it instead of making a second one.
    const id = createHash("sha256").update(`pennyworth:${request_id}`).digest("hex");
    const fingerprint = createHash("sha256").update(JSON.stringify({ ...event, meet: Boolean(meet) })).digest("hex");
    const body = {
      ...event,
      id,
      extendedProperties: { private: { [MARKER]: "1", pennyworthTask: task, pennyworthRequest: fingerprint } },
      ...(meet ? { conferenceData: { createRequest: { requestId: id.slice(0, 40), conferenceSolutionKey: { type: "hangoutsMeet" } } } } : {}),
    };
    const guests = Boolean(a.attendees?.length);
    return this.write({ issue: task, comment, action: "create", summary: a.summary, attendees: a.attendees?.length ?? 0 }, async () => {
      const res = await this.call(`${this.events}?sendUpdates=${guests ? "all" : "none"}&conferenceDataVersion=1`, { method: "POST", body: JSON.stringify(body) });
      if (res.status === 409) {
        const existing = await this.call(`${this.events}/${id}`);
        const ev = (await existing.json()) as GoogleEvent;
        if (!existing.ok || ev.extendedProperties?.private?.pennyworthRequest !== fingerprint) throw new CalendarRefused("that request_id was already used for a different event: use a new one");
        return { value: { ...result(ev), created: false }, wrote: false };
      }
      if (!res.ok) throw new NotWritten(`Calendar creation failed (${res.status}): ${await googleError(res)}`);
      return { value: { ...result((await res.json()) as GoogleEvent), created: true, invited: guests }, wrote: true };
    });
  }

  async update(raw: unknown) {
    const a = UpdateInput.parse(raw);
    const { task, comment, event_id, meet, ...changes } = a;
    const ev = await this.own(event_id);
    const attendees = (a.attendees ?? ev.attendees ?? []).length;
    // Guests taken off the event are told too: Google only updates (or cancels) a guest's copy when notified.
    const notify = attendees > 0 || (ev.attendees?.length ?? 0) > 0;
    const body = { ...changes, ...(meet && !ev.hangoutLink ? { conferenceData: { createRequest: { requestId: createHash("sha256").update(`${event_id}:meet`).digest("hex").slice(0, 40), conferenceSolutionKey: { type: "hangoutsMeet" } } } } : {}) };
    return this.write({ issue: task, comment, action: "update", summary: a.summary ?? ev.summary ?? "", attendees }, async () => {
      const res = await this.call(`${this.events}/${encodeURIComponent(event_id)}?sendUpdates=${notify ? "all" : "none"}&conferenceDataVersion=1`, { method: "PATCH", body: JSON.stringify(body) });
      if (!res.ok) throw new NotWritten(`Calendar update failed (${res.status}): ${await googleError(res)}`);
      return { value: { ...result((await res.json()) as GoogleEvent), updated: true, notified: notify }, wrote: true };
    });
  }

  async delete(raw: unknown) {
    const a = DeleteInput.parse(raw);
    const ev = await this.own(a.event_id);
    const attendees = ev.attendees?.length ?? 0;
    return this.write({ issue: a.task, comment: a.comment, action: "delete", summary: ev.summary ?? "", attendees }, async () => {
      const res = await this.call(`${this.events}/${encodeURIComponent(a.event_id)}?sendUpdates=${attendees ? "all" : "none"}`, { method: "DELETE" });
      if (res.status === 410) return { value: { id: ev.id, deleted: true, notified: false }, wrote: false };
      if (!res.ok) throw new NotWritten(`Calendar delete failed (${res.status}): ${await googleError(res)}`);
      return { value: { id: ev.id, deleted: true, notified: attendees > 0 }, wrote: true };
    });
  }

  /** Busy times for people the user would invite (and the user), a read: no check needed. */
  async freeBusy(raw: unknown) {
    const a = FreeBusyInput.parse(raw);
    const res = await this.call(`${API}/freeBusy`, {
      method: "POST",
      body: JSON.stringify({ timeMin: a.time_min, timeMax: a.time_max, items: a.emails.map((id) => ({ id })) }),
    });
    if (!res.ok) throw new Error(`Free/busy failed (${res.status}): ${await googleError(res)}`);
    const j = (await res.json()) as { calendars?: Record<string, { busy?: { start: string; end: string }[]; errors?: { reason: string }[] }> };
    return Object.fromEntries(Object.entries(j.calendars ?? {}).map(([email, c]) => [email, c.errors?.length ? { unavailable: c.errors.map((e) => e.reason).join(", ") } : { busy: c.busy ?? [] }]));
  }
}

function result(ev: GoogleEvent) {
  return { id: ev.id, url: ev.htmlLink, ...(ev.hangoutLink ? { meet: ev.hangoutLink } : {}) };
}

async function googleError(res: Response): Promise<string> {
  const j = (await res.json().catch(() => ({}))) as { error?: { message?: string } };
  return String(j.error?.message ?? "").slice(0, 300);
}
