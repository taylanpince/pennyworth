// The attack monitor's routes (D-107): the runner's checks and the context the next one starts from,
// on the internal API; the check log and Cliff's knowledge for the Watch view, on the board's own API.
import type { Logger } from "pino";
import { z } from "zod";
import { BadRequest } from "./board.js";
import { CheckReportSchema, KNOWLEDGE_KINDS, KnowledgeNotFound, SecondLookSchema, type MonitorStore } from "./monitor.js";
import { acknowledged, quietHours, settle, sweep } from "./monitoralerts.js";
import type { Paperclip } from "./paperclip.js";
import type { Store } from "./store.js";

type Route = { method: string; path: RegExp; maxBody?: number; handle: (m: RegExpMatchArray, body: unknown, url: URL) => Promise<unknown> };

/** A check's report.md fits; the default 256 kB might not. */
export const CHECK_MAX_BODY = 400_000;

function parse<T extends z.ZodType>(schema: T, body: unknown): z.infer<T> {
  const r = schema.safeParse(body);
  if (!r.success) throw new BadRequest(r.error.issues.slice(0, 5).map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; "));
  return r.data;
}

const Decision = z.object({ decision: z.enum(["accept", "reject", "retire"]) }).strict();
const Entry = z
  .object({
    kind: z.enum(KNOWLEDGE_KINDS),
    title: z.string().trim().min(1).max(100),
    body: z.string().trim().min(1).max(4000),
    severity: z.enum(["low", "high", "critical"]).nullable().optional(),
  })
  .strict();

const Receipt = z.object({ receipt: z.string().regex(/^[A-Za-z0-9]{10,64}$/) }).strict();
const Done = z.object({ acknowledgedAt: z.iso.datetime().optional() }).strict();
/** Hours (0 resumes), or until the user resumes them. */
const Pause = z.union([z.object({ hours: z.number().min(0).max(48) }).strict(), z.object({ untilResumed: z.literal(true) }).strict()]);
const HHMM = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const Quiet = z.union([z.object({ start: HHMM, end: HHMM }).strict(), z.object({ off: z.literal(true) }).strict()]);
/** Paused until the user resumes: a date no check reaches. */
export const UNTIL_RESUMED = "9999-12-31T23:59:59.000Z";

export function monitorRoutes({ monitor, pc, store, timezone, log, fail }: { monitor: MonitorStore; pc: Paperclip; store: Store; timezone: string; log: Logger; fail: (status: number, message: string) => Error }) {
  const internal: Route[] = [
    {
      // A finished check: validated and learned from here, whatever the runner thought of it.
      method: "POST",
      path: /^\/internal\/runner\/monitor\/checks$/,
      maxBody: CHECK_MAX_BODY,
      handle: async (_m, body) => {
        const c = monitor.recordCheck(parse(CheckReportSchema, body));
        log.info({ check: c.id, status: c.status, verdict: c.verdict, learned: c.learned }, "monitor check recorded");
        return { id: c.id, status: c.status, verdict: c.verdict, error: c.error, learned: c.learned };
      },
    },
    {
      method: "POST",
      path: /^\/internal\/runner\/monitor\/checks\/([0-9a-z-]{8,64})\/second$/,
      maxBody: CHECK_MAX_BODY,
      handle: async (m, body) => {
        const c = monitor.recordSecondLook(m[1]!, parse(SecondLookSchema, body));
        if (!c) throw fail(404, "no such check");
        return { id: c.id, second: c.second };
      },
    },
    {
      // After the last look: tasks, updates and the alerts the runner is to send (stage 2b). Once per check.
      method: "POST",
      path: /^\/internal\/runner\/monitor\/checks\/([0-9a-z-]{8,64})\/settle$/,
      handle: async (m) => {
        if (!monitor.check(m[1]!)) throw fail(404, "no such check");
        const out = await settle({ pc, store, monitor, log, timezone }, m[1]!);
        if (out.opened.length || out.alerts.length) log.warn({ check: m[1], opened: out.opened, updated: out.updated, alerts: out.alerts.map((a) => a.kind) }, "monitor settled");
        return out;
      },
    },
    {
      // Before each check: recent checks left unsettled, and alerts never sent.
      method: "POST",
      path: /^\/internal\/runner\/monitor\/sweep$/,
      handle: async () => {
        const out = await sweep({ pc, store, monitor, log, timezone });
        if (out.settled.length) log.warn({ settled: out.settled, alerts: out.alerts.length }, "monitor: swept checks left unsettled");
        return out;
      },
    },
    {
      method: "POST",
      path: /^\/internal\/runner\/monitor\/alerts\/(\d{1,9})\/receipt$/,
      handle: async (m, body) => {
        if (!monitor.setReceipt(Number(m[1]), parse(Receipt, body).receipt)) throw fail(404, "no such alert");
        return { ok: true };
      },
    },
    {
      // A normal alert Pushover took: it won't come back from a repeated settle.
      method: "POST",
      path: /^\/internal\/runner\/monitor\/alerts\/(\d{1,9})\/sent$/,
      handle: async (m) => {
        if (!monitor.markSent(Number(m[1]))) throw fail(404, "no such alert");
        return { ok: true };
      },
    },
    {
      // Acknowledged on the phone (or expired): the incident's task says when.
      method: "POST",
      path: /^\/internal\/runner\/monitor\/alerts\/(\d{1,9})\/done$/,
      handle: async (m, body) => {
        const { acknowledgedAt } = parse(Done, body);
        if (acknowledgedAt) await acknowledged({ pc, monitor, timezone }, Number(m[1]), acknowledgedAt);
        else monitor.finishAlert(Number(m[1]));
        return { ok: true };
      },
    },
    { method: "GET", path: /^\/internal\/runner\/monitor\/alerts\/pending$/, handle: async () => ({ alerts: monitor.pendingReceipts() }) },
    { method: "GET", path: /^\/internal\/runner\/monitor\/context$/, handle: async () => monitor.context() },
    {
      // `pennyworth notes <id>`: an active entry's whole text, for Cliff. Proposals and rejected ones aren't his to read.
      method: "GET",
      path: /^\/internal\/runner\/monitor\/knowledge\/(K-\d{1,7})$/,
      handle: async (m) => {
        const e = monitor.entry(m[1]!);
        if (!e || e.status !== "active") throw fail(404, `no active entry ${m[1]}`);
        return e;
      },
    },
  ];

  const api: Route[] = [
    {
      method: "GET",
      path: /^\/api\/monitor\/checks$/,
      handle: async (_m, _b, url) => {
        const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit") ?? 50) || 50));
        const before = url.searchParams.get("before") ?? undefined;
        return { checks: monitor.checks(limit, before) };
      },
    },
    {
      method: "GET",
      path: /^\/api\/monitor\/checks\/([0-9a-z-]{8,64})\/report$/,
      handle: async (m) => {
        const report = monitor.report(m[1]!);
        if (report === undefined) throw fail(404, "no report for that check");
        return { report };
      },
    },
    { method: "GET", path: /^\/api\/monitor\/knowledge$/, handle: async () => ({ knowledge: monitor.knowledge(["active", "proposed"]) }) },
    {
      method: "GET",
      path: /^\/api\/monitor\/status$/,
      handle: async () => ({ pausedUntil: monitor.meta("paused_until") ?? null, quietHours: quietHours(monitor), incidents: monitor.incidents() }),
    },
    {
      // Quiet hours (HH:MM, the board's timezone), or off.
      method: "POST",
      path: /^\/api\/monitor\/quiet-hours$/,
      handle: async (_m, body) => {
        const q = parse(Quiet, body);
        monitor.setMeta("quiet_hours", "off" in q ? "off" : JSON.stringify(q));
        return { quietHours: quietHours(monitor) };
      },
    },
    {
      // Pause the phone for a while, or until resumed (checks and tasks go on); 0 hours resumes.
      method: "POST",
      path: /^\/api\/monitor\/pause$/,
      handle: async (_m, body) => {
        const p = parse(Pause, body);
        monitor.setMeta("paused_until", "untilResumed" in p ? UNTIL_RESUMED : p.hours ? new Date(Date.now() + p.hours * 3_600_000).toISOString() : undefined);
        return { pausedUntil: monitor.meta("paused_until") ?? null };
      },
    },
    {
      method: "POST",
      path: /^\/api\/monitor\/knowledge$/,
      handle: async (_m, body) => {
        try {
          return monitor.write(parse(Entry, body));
        } catch (err) {
          if (err instanceof BadRequest) throw err;
          throw new BadRequest((err as Error).message);
        }
      },
    },
    {
      method: "POST",
      path: /^\/api\/monitor\/knowledge\/(K-\d{1,7})$/,
      handle: async (m, body) => {
        try {
          return monitor.write({ id: m[1]!, ...parse(Entry, body) });
        } catch (err) {
          if (err instanceof KnowledgeNotFound) throw fail(404, err.message);
          if (err instanceof BadRequest) throw err;
          throw new BadRequest((err as Error).message);
        }
      },
    },
    {
      method: "POST",
      path: /^\/api\/monitor\/knowledge\/(K-\d{1,7})\/decision$/,
      handle: async (m, body) => {
        const e = monitor.decide(m[1]!, parse(Decision, body).decision);
        if (!e) throw fail(404, "no such entry");
        return e;
      },
    },
  ];

  return { internal, api };
}
