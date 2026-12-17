// The attack monitor's routes (D-107): the runner's checks and the context the next one starts from,
// on the internal API; the check log and Cliff's knowledge for the Watch view, on the board's own API.
import type { Logger } from "pino";
import { z } from "zod";
import { BadRequest } from "./board.js";
import { CheckReportSchema, KNOWLEDGE_KINDS, KnowledgeNotFound, SecondLookSchema, type MonitorStore } from "./monitor.js";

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

export function monitorRoutes({ monitor, log, fail }: { monitor: MonitorStore; log: Logger; fail: (status: number, message: string) => Error }) {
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
