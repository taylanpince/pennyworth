import { describe, expect, it } from "vitest";
import { AssistantCalendar, MARKER, recurrenceLines, type Gate, type GateRequest } from "../src/calendar-assistant.js";

const creds = { client_id: "id", refresh_token: "r" };
const event = {
  task: "PEN-12",
  comment: "c-1",
  request_id: "PEN-12-design-review",
  summary: "Design review",
  start: { dateTime: "2026-12-10T15:00:00+01:00" },
  end: { dateTime: "2026-12-10T15:30:00+01:00" },
  attendees: [{ email: "ana@example.com" }, { email: "ben@example.com" }],
  meet: true,
};

/** A fake Calendar API: one calendar's events, and every request it saw. `fail` answers the next write with that status. */
function fakeGoogle(events: Record<string, Record<string, unknown>> = {}) {
  const calls: { method: string; url: string; body?: Record<string, unknown> }[] = [];
  const state = { fail: 0, drop: false, meet: 200 };
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    if (url.startsWith("https://oauth2.googleapis.com/")) return Response.json({ access_token: "a" });
    calls.push({ method, url, body });
    const id = /\/events\/([^?]+)/.exec(url)?.[1];
    if (url.startsWith("https://meet.googleapis.com/v2/spaces/")) {
      if (state.meet !== 200) return Response.json({ error: { message: "insufficient scopes" } }, { status: state.meet });
      return Response.json({ name: "spaces/AbCdEf123", config: body?.config ?? {} });
    }
    if (url.includes("/freeBusy")) return Response.json({ calendars: { "ana@example.com": { busy: [{ start: "x", end: "y" }] }, "x@other.com": { errors: [{ reason: "notFound" }] } } });
    if (method !== "GET" && state.drop) throw new TypeError("fetch failed");
    if (method !== "GET" && state.fail) return Response.json({ error: { message: "backend error" } }, { status: state.fail });
    if (method === "POST") {
      if (events[body.id]) return Response.json({}, { status: 409 });
      events[body.id] = { ...body, htmlLink: "https://calendar.google.com/e", hangoutLink: body.conferenceData ? "https://meet.google.com/abc-defg-hij" : undefined, organizer: { self: true } };
      return Response.json(events[body.id]);
    }
    if (!id || !events[id]) return Response.json({}, { status: 404 });
    if (method === "PATCH") return Response.json((events[id] = { ...events[id], ...body }));
    if (method === "DELETE") {
      delete events[id];
      return new Response(null, { status: 204 });
    }
    return Response.json(events[id]);
  }) as typeof fetch;
  return { calls, fetcher, events, state };
}

/** A board that allows everything, numbering its grants, and records what came back. */
function board() {
  const asked: GateRequest[] = [];
  const refunded: string[] = [];
  const gate: Gate = async (r) => (asked.push(r), { ok: true, grant: `g${asked.length}` });
  const refund = async (g: string) => void refunded.push(g);
  return { asked, refunded, gate, refund };
}
const refusing: Gate = async () => ({ ok: false, reason: "the user's comment doesn't ask to put something on the calendar" });
const noRefund = async () => {};

describe("the Assistant's calendar (D-90)", () => {
  it("creates with guests, Meet and the marker, after the check, on the configured calendar", async () => {
    const g = fakeGoogle();
    const b = board();
    const cal = new AssistantCalendar("primary", () => creds, b.gate, b.refund, g.fetcher);
    const out = await cal.create(event);
    expect(out).toMatchObject({ created: true, invited: true, meet: "https://meet.google.com/abc-defg-hij" });
    expect(b.asked).toEqual([{ issue: "PEN-12", comment: "c-1", action: "create", summary: "Design review", attendees: 2 }]);
    const post = g.calls.find((c) => c.method === "POST")!;
    expect(post.url).toMatch(/\/calendars\/primary\/events\?sendUpdates=all&conferenceDataVersion=1$/);
    expect(post.body).toMatchObject({ attendees: event.attendees, extendedProperties: { private: { [MARKER]: "1", pennyworthTask: "PEN-12" } } });
    expect(post.body).not.toHaveProperty("task");
    expect(post.body).not.toHaveProperty("comment");
    // A retry finds the same event, sends nothing and gives its grant back; the same request_id for something else is refused.
    expect(await cal.create(event)).toMatchObject({ created: false });
    await expect(cal.create({ ...event, summary: "Other" })).rejects.toThrow(/already used/);
    expect(b.refunded).toEqual(["g2", "g3"]);
  });

  it("gives the grant back only when nothing went out", async () => {
    const g = fakeGoogle({ mine0000: { id: "mine0000", summary: "Sync", attendees: [{ email: "ana@example.com" }], organizer: { self: true }, extendedProperties: { private: { [MARKER]: "1" } } } });
    const b = board();
    const cal = new AssistantCalendar("primary", () => creds, b.gate, b.refund, g.fetcher);
    const moved = { task: "PEN-12", comment: "c-2", event_id: "mine0000", start: { dateTime: "2026-12-11T10:00:00+01:00" }, end: { dateTime: "2026-12-11T10:30:00+01:00" } };
    g.state.fail = 503;
    await expect(cal.update(moved)).rejects.toThrow(/update failed \(503\)/);
    await expect(cal.create(event)).rejects.toThrow(/creation failed \(503\)/);
    expect(b.refunded).toEqual(["g1", "g2"]);
    // A dropped connection may have reached Google: the charge stays.
    g.state.fail = 0;
    g.state.drop = true;
    await expect(cal.update(moved)).rejects.toThrow(/fetch failed/);
    expect(b.refunded).toEqual(["g1", "g2"]);
    // Every write that goes out is charged, the same event's too.
    g.state.drop = false;
    await cal.update(moved);
    await cal.update(moved);
    expect(b.asked).toHaveLength(5);
    expect(b.refunded).toEqual(["g1", "g2"]);
  });

  it("writes nothing when the board says no, or the input is wrong", async () => {
    const g = fakeGoogle();
    const cal = new AssistantCalendar("primary", () => creds, refusing, noRefund, g.fetcher);
    await expect(cal.create(event)).rejects.toThrow(/not done: the user's comment doesn't ask/);
    const ok = new AssistantCalendar("primary", () => creds, board().gate, noRefund, g.fetcher);
    await expect(ok.create({ ...event, calendarId: "someone-else" })).rejects.toThrow();
    await expect(ok.create({ ...event, end: event.start })).rejects.toThrow();
    await expect(ok.create({ ...event, attendees: [{ email: "a@x.com" }, { email: "A@x.com" }] })).rejects.toThrow();
    await expect(ok.create({ ...event, attendees: Array.from({ length: 26 }, (_, i) => ({ email: `p${i}@x.com` })) })).rejects.toThrow();
    const { task: _t, ...noTask } = event;
    await expect(ok.create(noTask)).rejects.toThrow();
    expect(g.calls.filter((c) => c.method !== "GET")).toEqual([]);
  });

  it("changes and cancels only events it made, telling guests", async () => {
    const g = fakeGoogle({
      mine0000: { id: "mine0000", summary: "Sync", attendees: [{ email: "ana@example.com" }], organizer: { self: true }, extendedProperties: { private: { [MARKER]: "1" } } },
      users000: { id: "users000", summary: "Dentist", organizer: { self: true } },
      theirs00: { id: "theirs00", summary: "All hands", organizer: { self: false }, extendedProperties: { private: { [MARKER]: "1" } } },
    });
    const b = board();
    const cal = new AssistantCalendar("primary", () => creds, b.gate, b.refund, g.fetcher);
    const moved = { task: "PEN-12", comment: "c-2", start: { dateTime: "2026-12-11T10:00:00+01:00" }, end: { dateTime: "2026-12-11T10:30:00+01:00" } };
    expect(await cal.update({ ...moved, event_id: "mine0000" })).toMatchObject({ updated: true, notified: true });
    expect(g.calls.find((c) => c.method === "PATCH")!.url).toMatch(/sendUpdates=all/);
    // Taking every guest off still tells them, so their copies go.
    expect(await cal.update({ task: "PEN-12", comment: "c-2", event_id: "mine0000", attendees: [] })).toMatchObject({ notified: true });
    expect(g.calls.filter((c) => c.method === "PATCH").at(-1)!.url).toMatch(/sendUpdates=all/);
    for (const id of ["users000", "theirs00"]) await expect(cal.update({ ...moved, event_id: id })).rejects.toThrow(/only events Pennyworth made/);
    await expect(cal.delete({ task: "PEN-12", comment: "c-3", event_id: "users000" })).rejects.toThrow(/only events Pennyworth made/);
    await expect(cal.update({ task: "PEN-12", comment: "c-2", event_id: "mine0000", start: moved.start })).rejects.toThrow(/both start and end/);
    // The guests were all removed above: cancelling now tells no one, and there's no one to tell.
    expect(await cal.delete({ task: "PEN-12", comment: "c-3", event_id: "mine0000" })).toMatchObject({ deleted: true, notified: false });
    expect(b.asked.map((a) => a.action)).toEqual(["update", "update", "delete"]);
    expect(g.events.users000).toBeDefined();
  });

  it("builds a series' rule in code, at the series' local time", () => {
    const start = { dateTime: "2026-12-14T11:30:00+01:00", timeZone: "Europe/Madrid" };
    expect(recurrenceLines({ frequency: "weekly", weekdays: ["MO"], skip: ["2026-12-21", "2026-12-28", "2026-12-21"] }, start)).toEqual([
      "RRULE:FREQ=WEEKLY;BYDAY=MO",
      "EXDATE;TZID=Europe/Madrid:20261221T113000,20261228T113000",
    ]);
    expect(recurrenceLines({ frequency: "weekly", interval: 2, until: "2027-06-30" }, start)).toEqual(["RRULE:FREQ=WEEKLY;INTERVAL=2;UNTIL=20270630T235959Z"]);
    expect(recurrenceLines({ frequency: "monthly", count: 6, skip: ["2027-01-05"] }, { date: "2026-12-05" })).toEqual(["RRULE:FREQ=MONTHLY;COUNT=6", "EXDATE;VALUE=DATE:20270105"]);
  });

  it("makes a series with Meet's recording, transcript and notes turned on, as one write", async () => {
    const g = fakeGoogle();
    const b = board();
    const cal = new AssistantCalendar("primary", () => creds, b.gate, b.refund, g.fetcher);
    const series = {
      ...event,
      request_id: "PEN-7782-vojtech-1-1",
      start: { dateTime: "2026-12-14T11:30:00+01:00", timeZone: "Europe/Madrid" },
      end: { dateTime: "2026-12-14T12:00:00+01:00", timeZone: "Europe/Madrid" },
      attendees: [{ email: "vojtech@example.com" }],
      meet: undefined,
      recurrence: { frequency: "weekly", weekdays: ["MO"], skip: ["2026-12-21", "2026-12-28"] },
      meet_artifacts: { recording: true, transcript: true, notes: true },
    };
    const out = await cal.create(series);
    expect(out).toMatchObject({ created: true, series: true, meet_settings: "set: recording on, transcript on, notes on" });
    expect(b.asked).toHaveLength(1);
    const post = g.calls.find((c) => c.method === "POST" && c.url.includes("/events"))!;
    expect(post.body).toMatchObject({ recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=MO", "EXDATE;TZID=Europe/Madrid:20261221T113000,20261228T113000"], conferenceData: expect.any(Object) });
    expect(post.body).not.toHaveProperty("meet_artifacts");
    // Meet is asked by the call's code, then patched by its own name, only the fields asked for.
    const meet = g.calls.filter((c) => c.url.startsWith("https://meet.googleapis.com/"));
    expect(meet.map((c) => `${c.method} ${c.url}`)).toEqual([
      "GET https://meet.googleapis.com/v2/spaces/x",
      `PATCH https://meet.googleapis.com/v2/spaces/AbCdEf123?updateMask=${encodeURIComponent("config.artifactConfig.recordingConfig.autoRecordingGeneration,config.artifactConfig.transcriptionConfig.autoTranscriptionGeneration,config.artifactConfig.smartNotesConfig.autoSmartNotesGeneration")}`,
    ].map((l) => l.replace("spaces/x", "spaces/" + /meet\.google\.com\/(.+)$/.exec(String((g.events[post.body!.id as string] as { hangoutLink?: string }).hangoutLink))?.[1])));
    expect(meet[1]!.body).toEqual({ name: "spaces/AbCdEf123", config: { artifactConfig: { recordingConfig: { autoRecordingGeneration: "ON" }, transcriptionConfig: { autoTranscriptionGeneration: "ON" }, smartNotesConfig: { autoSmartNotesGeneration: "ON" } } } });
    // A series needs its time zone.
    await expect(cal.create({ ...series, request_id: "PEN-7782-other-1-1", start: event.start, end: event.end })).rejects.toThrow(/timeZone/);
  });

  it("keeps the event when Meet's settings aren't allowed yet, and says so", async () => {
    const g = fakeGoogle();
    g.state.meet = 403;
    const b = board();
    const cal = new AssistantCalendar("primary", () => creds, b.gate, b.refund, g.fetcher);
    expect(await cal.create({ ...event, meet_artifacts: { transcript: true } })).toMatchObject({ created: true, meet_settings: expect.stringMatching(/reconnects Google/) });
    expect(b.refunded).toEqual([]);
  });

  it("changes a series' cadence only on the series, never on one meeting", async () => {
    const g = fakeGoogle({
      series00: { id: "series00", summary: "1:1", start: { dateTime: "2026-12-14T11:30:00+01:00", timeZone: "Europe/Madrid" }, organizer: { self: true }, extendedProperties: { private: { [MARKER]: "1" } } },
      series00_20261214T103000Z: { id: "series00_20261214T103000Z", recurringEventId: "series00", summary: "1:1", organizer: { self: true }, extendedProperties: { private: { [MARKER]: "1" } } },
    });
    const cal = new AssistantCalendar("primary", () => creds, board().gate, noRefund, g.fetcher);
    await expect(cal.update({ task: "PEN-12", comment: "c", event_id: "series00_20261214T103000Z", recurrence: { frequency: "weekly", interval: 2 } })).rejects.toThrow(/series' own id/);
    expect(await cal.update({ task: "PEN-12", comment: "c", event_id: "series00", recurrence: { frequency: "weekly", interval: 2 } })).toMatchObject({ updated: true });
    expect(g.calls.find((c) => c.method === "PATCH")!.body).toEqual({ recurrence: ["RRULE:FREQ=WEEKLY;INTERVAL=2"] });
  });

  it("reads free/busy without the check", async () => {
    const g = fakeGoogle();
    const cal = new AssistantCalendar("primary", () => creds, refusing, noRefund, g.fetcher);
    expect(await cal.freeBusy({ emails: ["ana@example.com", "x@other.com"], time_min: "2026-12-10T08:00:00Z", time_max: "2026-12-12T18:00:00Z" })).toEqual({
      "ana@example.com": { busy: [{ start: "x", end: "y" }] },
      "x@other.com": { unavailable: "notFound" },
    });
    await expect(cal.freeBusy({ emails: ["a@x.com"], time_min: "2026-12-01T00:00:00Z", time_max: "2027-02-01T00:00:00Z" })).rejects.toThrow();
  });
});
