// The user's own calendar, written by the Assistant on the user's word (D-90). The main Google sign-in's
// primary account (its consent adds calendar.events and calendar.events.freebusy), one fixed calendar,
// and no write without the board's check that a comment of the user's asks for it. Events it makes
// carry a private marker; only those can be changed or deleted, so the user's own events, and events
// other people organized, are never touched.
import { createHash } from "node:crypto";
import { z } from "zod";
import type { StoredCredentials } from "./google.js";

const API = "https://www.googleapis.com/calendar/v3";
const MEET = "https://meet.googleapis.com/v2";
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
// A series' own id, or one meeting of it: the series id, then that meeting's original start (`_20261214T103000Z`, or `_20261214` all-day).
const EventId = z.string().regex(/^[a-v0-9]{5,1024}(_\d{8}(T\d{6}Z)?)?$/, "a Google Calendar event id");
/** Most guests one event may have: a meeting, not a mailing list. */
export const MAX_ATTENDEES = 25;

const startsBeforeEnd = (start: Time, end: Time) => {
  const s = "date" in start ? start.date : start.dateTime;
  const e = "date" in end ? end.date : end.dateTime;
  return "date" in start === "date" in end && Number.isFinite(Date.parse(s)) && Date.parse(e) > Date.parse(s);
};
const uniqueGuests = (list: { email: string }[] | undefined) => !list || new Set(list.map((a) => a.email.toLowerCase())).size === list.length;

/**
 * A series, in words the code turns into Google's rule (never rule text from the agent): how often, on which
 * weekdays for a weekly one, until a date or for a number of times, and dates with no meeting.
 */
export const Recurrence = z
  .object({
    frequency: z.enum(["daily", "weekly", "monthly"]),
    interval: z.number().int().min(1).max(12).optional(),
    weekdays: z.array(z.enum(["MO", "TU", "WE", "TH", "FR", "SA", "SU"])).min(1).max(7).optional(),
    until: date.optional(),
    count: z.number().int().min(2).max(500).optional(),
    skip: z.array(date).max(60).optional(),
  })
  .strict()
  .refine((r) => !(r.until && r.count), "until or count, not both")
  .refine((r) => !r.weekdays || r.frequency === "weekly", "weekdays only on a weekly series");
type Recurrence = z.infer<typeof Recurrence>;

/** What Meet does by itself in the meeting: record it, transcribe it, take Gemini notes. Only on meetings with Meet. */
export const MeetArtifacts = z.object({ recording: z.boolean().optional(), transcript: z.boolean().optional(), notes: z.boolean().optional() }).strict();
type MeetArtifacts = z.infer<typeof MeetArtifacts>;

const Fields = {
  summary: z.string().trim().min(1).max(300),
  description: z.string().max(8000).optional(),
  location: z.string().max(1000).optional(),
  attendees: z.array(Attendee).max(MAX_ATTENDEES).optional(),
  meet: z.boolean().optional(),
  recurrence: Recurrence.optional(),
  meet_artifacts: MeetArtifacts.optional(),
};

/** Google needs a time zone on both ends of a timed series, to repeat it at the same local time. */
const zoned = (a: { recurrence?: unknown; start?: Time; end?: Time }) =>
  !a.recurrence || !a.start || !a.end || ("date" in a.start && "date" in a.end) || ("timeZone" in a.start && !!a.start.timeZone && "timeZone" in a.end && !!a.end.timeZone);

export const CreateInput = z
  .object({ task: Task, comment: Comment, request_id: z.string().min(8).max(200), ...Fields, start: time, end: time })
  .strict()
  .refine((a) => startsBeforeEnd(a.start, a.end), "end must follow start, with matching date types")
  .refine((a) => uniqueGuests(a.attendees), "each guest once")
  .refine(zoned, "a recurring timed event needs timeZone on start and end, e.g. Europe/Madrid");

export const UpdateInput = z
  .object({ task: Task, comment: Comment, event_id: EventId, ...Fields, summary: Fields.summary.optional(), start: time.optional(), end: time.optional() })
  .strict()
  .refine((a) => (a.start === undefined) === (a.end === undefined), "give both start and end, or neither")
  .refine((a) => !a.start || !a.end || startsBeforeEnd(a.start, a.end), "end must follow start, with matching date types")
  .refine((a) => uniqueGuests(a.attendees), "each guest once")
  .refine(zoned, "a recurring timed event needs timeZone on start and end, e.g. Europe/Madrid");

/** Google's RRULE and EXDATE lines for a series starting at `start`. */
export function recurrenceLines(r: Recurrence, start: Time): string[] {
  const compact = (d: string) => d.replace(/-/g, "");
  const parts = [`FREQ=${r.frequency.toUpperCase()}`];
  if (r.interval && r.interval > 1) parts.push(`INTERVAL=${r.interval}`);
  if (r.weekdays) parts.push(`BYDAY=${r.weekdays.join(",")}`);
  // A timed series' UNTIL is in UTC; the end of that day keeps the last date's meeting.
  if (r.until) parts.push(`UNTIL=${"date" in start ? compact(r.until) : `${compact(r.until)}T235959Z`}`);
  if (r.count) parts.push(`COUNT=${r.count}`);
  const lines = [`RRULE:${parts.join(";")}`];
  if (r.skip?.length) {
    // Each skipped date at the series' own local time, which is the start's wall-clock time in its zone.
    const skip = [...new Set(r.skip)].map(compact);
    lines.push("date" in start ? `EXDATE;VALUE=DATE:${skip.join(",")}` : `EXDATE;TZID=${start.timeZone}:${skip.map((d) => `${d}T${start.dateTime.slice(11, 19).replace(/:/g, "")}`).join(",")}`);
  }
  return lines;
}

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
  start?: Time;
  recurringEventId?: string;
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
    const { task, comment, request_id, meet: meetAsked, recurrence, meet_artifacts, ...fields } = a;
    const meet = meetAsked || Boolean(meet_artifacts);
    const event = { ...fields, ...(recurrence ? { recurrence: recurrenceLines(recurrence, a.start) } : {}) };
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
        return { value: { ...result(ev), created: false, ...(meet_artifacts ? { meet_settings: await this.meetSettings(ev, meet_artifacts) } : {}) }, wrote: false };
      }
      if (!res.ok) throw new NotWritten(`Calendar creation failed (${res.status}): ${await googleError(res)}`);
      const made = (await res.json()) as GoogleEvent;
      return { value: { ...result(made), created: true, invited: guests, ...(recurrence ? { series: true } : {}), ...(meet_artifacts ? { meet_settings: await this.meetSettings(made, meet_artifacts) } : {}) }, wrote: true };
    });
  }

  async update(raw: unknown) {
    const a = UpdateInput.parse(raw);
    const { task, comment, event_id, meet: meetAsked, recurrence, meet_artifacts, ...fields } = a;
    const meet = meetAsked || Boolean(meet_artifacts);
    const ev = await this.own(event_id);
    if (recurrence && ev.recurringEventId) throw new CalendarRefused("that's one meeting of a series: change the series' cadence on the series' own id");
    const from = a.start ?? ev.start;
    if (recurrence && !from) throw new CalendarRefused("give the series' start and end to change its cadence");
    if (recurrence && from && "dateTime" in from && !from.timeZone) throw new CalendarRefused("a recurring timed event needs timeZone on start and end, e.g. Europe/Madrid");
    const changes = { ...fields, ...(recurrence && from ? { recurrence: recurrenceLines(recurrence, from) } : {}) };
    const attendees = (a.attendees ?? ev.attendees ?? []).length;
    // Guests taken off the event are told too: Google only updates (or cancels) a guest's copy when notified.
    const notify = attendees > 0 || (ev.attendees?.length ?? 0) > 0;
    const body = { ...changes, ...(meet && !ev.hangoutLink ? { conferenceData: { createRequest: { requestId: createHash("sha256").update(`${event_id}:meet`).digest("hex").slice(0, 40), conferenceSolutionKey: { type: "hangoutsMeet" } } } } : {}) };
    return this.write({ issue: task, comment, action: "update", summary: a.summary ?? ev.summary ?? "", attendees }, async () => {
      const res = await this.call(`${this.events}/${encodeURIComponent(event_id)}?sendUpdates=${notify ? "all" : "none"}&conferenceDataVersion=1`, { method: "PATCH", body: JSON.stringify(body) });
      if (!res.ok) throw new NotWritten(`Calendar update failed (${res.status}): ${await googleError(res)}`);
      const changed = (await res.json()) as GoogleEvent;
      return { value: { ...result(changed), updated: true, notified: notify, ...(meet_artifacts ? { meet_settings: await this.meetSettings(changed, meet_artifacts) } : {}) }, wrote: true };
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

  /**
   * Turns Meet's own recording, transcript and Gemini notes on (or off) for an event's Meet call, as the event's
   * organizer, only inside a write the board allowed. A recurring event's meetings share its call. The event stays
   * made if this fails: the answer says why, for the user to set it in Meet.
   */
  private async meetSettings(ev: GoogleEvent, want: MeetArtifacts): Promise<string> {
    const codeOf = (e: GoogleEvent) => /^https:\/\/meet\.google\.com\/([a-z]{3}-[a-z]{4}-[a-z]{3})$/.exec(e.hangoutLink ?? "")?.[1];
    let code = codeOf(ev);
    if (!code) {
      // Meet can still be making the call when the event comes back: look once more.
      const again = await this.call(`${this.events}/${encodeURIComponent(ev.id)}`).catch(() => undefined);
      if (again?.ok) code = codeOf((await again.json()) as GoogleEvent);
    }
    if (!code) return "not set: the event has no Meet link";
    const fields = (
      [
        ["recording", "recordingConfig", "autoRecordingGeneration"],
        ["transcript", "transcriptionConfig", "autoTranscriptionGeneration"],
        ["notes", "smartNotesConfig", "autoSmartNotesGeneration"],
      ] as const
    ).filter(([k]) => want[k] !== undefined);
    if (!fields.length) return "nothing asked";
    try {
      const space = await this.call(`${MEET}/spaces/${code}`);
      if (space.status === 401 || space.status === 403) return "not set: Meet's settings aren't allowed yet; the user reconnects Google in Settings once";
      if (!space.ok) return `not set: Meet answered ${space.status}`;
      const name = ((await space.json()) as { name?: string }).name;
      if (!name || !/^spaces\/[\w-]+$/.test(name)) return "not set: Meet didn't name the call";
      const artifactConfig = Object.fromEntries(fields.map(([k, group, key]) => [group, { [key]: want[k] ? "ON" : "OFF" }]));
      const mask = fields.map(([, group, key]) => `config.artifactConfig.${group}.${key}`).join(",");
      const res = await this.call(`${MEET}/${name}?updateMask=${encodeURIComponent(mask)}`, { method: "PATCH", body: JSON.stringify({ name, config: { artifactConfig } }) });
      if (res.status === 401 || res.status === 403) return "not set: Meet's settings aren't allowed yet; the user reconnects Google in Settings once";
      if (!res.ok) return `not set: Meet answered ${res.status}: ${await googleError(res)}`;
      return `set: ${fields.map(([k]) => `${k} ${want[k] ? "on" : "off"}`).join(", ")}`;
    } catch (err) {
      return `not set: ${(err as Error).message}`;
    }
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
