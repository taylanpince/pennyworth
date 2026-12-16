import type { Tool } from "@modelcontextprotocol/sdk/types.js";

/**
 * Ashby's MCP server offers one scope for itself, `mcp` (with `openid` and `offline_access`; its metadata's
 * scopes_supported on 2026-12-16), and that scope covers reads and writes alike: nothing narrows a sign-in to
 * reads. So the tool lists below are the boundary, like Slack's (D-46): reads for everyone with the server,
 * and one write, a note on a candidate, for the Assistant on the user's word.
 */
export const SCOPES = ["openid", "mcp", "offline_access"];

/** The scopes Pennyworth asks for, among those Ashby offers (`mcp` is required). */
export function signInScopes(supported: string[]): string[] {
  return supported.includes("mcp") ? SCOPES.filter((s) => supported.includes(s)) : [];
}

/** Scopes in a token response beyond what Pennyworth asked for (a sign-in that got any is refused). */
export function extraScopes(granted: string): string[] {
  return granted.split(/\s+/).filter((s) => s && !SCOPES.includes(s));
}

/**
 * Ashby's read tools (docs.ashbyhq.com/mcp, 2026-12-16): candidates with their resumes, applications and
 * form answers, jobs and their pipelines, interviews, the user's own feedback and tasks. Left out on purpose:
 * `submit_mcp_feedback` (it sends text to Ashby).
 */
export const READ_TOOLS = [
  "search_records_by_name",
  "filter_records",
  "describe_object_fields",
  "get_record_details",
  "get_candidate",
  "get_job_pipeline",
  "get_upcoming_interviews",
  "get_interview_details",
  "get_interview_plan",
  "get_submitted_feedback",
  "get_pending_tasks",
  "search_product_docs",
];

/**
 * The one write, for the Assistant on the user's word: a note on a candidate's profile, which only the hiring
 * team sees. Not `change_application_stage` (archiving sends the candidate Ashby's automatic email and cancels
 * their interviews), `consider_candidate_for_job` or `create_candidate`: those stay the user's.
 */
export const WRITE_TOOLS = ["add_note_to_candidate"];

/** Tools exposed on /mcp by default. Anything not listed is hidden and refused. */
export const DEFAULT_ALLOWLIST = [...READ_TOOLS, ...WRITE_TOOLS];

/** The allowlist without writes: what /mcp/read serves the runner's jobs (D-51). */
export function readOnly(allowlist: Set<string>): Set<string> {
  return new Set([...allowlist].filter((n) => READ_TOOLS.includes(n)));
}

// Defense in depth: even if an operator adds one of these to the allowlist, it is never exposed. Moving or
// archiving an application, adding a candidate or an application, anything that reaches the candidate (email,
// scheduling, offers) and feedback sent to Ashby are the user's to do. A note on a candidate is the one write.
const NEVER = /(create|change|consider|archive|move|delete|remove|update|edit|send|email|schedul(e|ing)_|offer|submit_|reject|hire|transfer|merge|add_(?!note_to_candidate$))/i;

export function isAllowed(name: string, allowlist: Set<string>): boolean {
  return allowlist.has(name) && !NEVER.test(name);
}

export const isWrite = (name: string) => WRITE_TOOLS.includes(name);

/**
 * Allowlisted upstream tools with explicit annotations, so Codex runs them unattended: reads are read-only,
 * and the note stays inside Ashby (not open-world) and deletes nothing.
 */
export function allowedTools(upstream: Tool[], allowlist: Set<string>): Tool[] {
  return upstream
    .filter((t) => isAllowed(t.name, allowlist))
    .map((t) => ({ ...t, annotations: { ...(t.annotations ?? {}), readOnlyHint: !isWrite(t.name), destructiveHint: false, openWorldHint: false } }));
}

/**
 * What a call costs against Ashby's limit of 120 tool-budget units a minute per user (filter_records costs 2,
 * every other tool 1; 2026-12-16).
 */
export const costOf = (name: string) => (name === "filter_records" ? 2 : 1);

/** Units a minute Pennyworth spends, under Ashby's 120, so the user's own Ashby session keeps some. */
export const UNITS_PER_MINUTE = 100;

/**
 * Keeps every caller (Alfred, Ursula, jobs) together under Ashby's per-user budget: a call waits until the
 * last minute's spend leaves room for it, so a job going through a thousand applicants slows down instead
 * of failing. A call that would wait longer than `maxWaitMs` is refused with a note to slow down.
 */
export class Budget {
  private spent: { at: number; units: number }[] = [];
  private queue: Promise<void> = Promise.resolve();

  constructor(
    private readonly perMinute = UNITS_PER_MINUTE,
    // Under Codex's 60-second wait for a tool, so the caller hears "slow down" rather than nothing.
    private readonly maxWaitMs = 45_000,
    private readonly now = () => Date.now(),
    private readonly sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms)),
  ) {}

  /** Waits for room for `units`, then spends them; false if that would take longer than maxWaitMs. */
  take(units: number): Promise<boolean> {
    const turn = this.queue.then(() => this.wait(units));
    this.queue = turn.then(() => undefined);
    return turn;
  }

  private async wait(units: number): Promise<boolean> {
    const deadline = this.now() + this.maxWaitMs;
    for (;;) {
      const t = this.now();
      this.spent = this.spent.filter((s) => s.at > t - 60_000);
      const used = this.spent.reduce((n, s) => n + s.units, 0);
      if (used + units <= this.perMinute) {
        this.spent.push({ at: t, units });
        return true;
      }
      // The oldest spend that has to leave the window before this one fits.
      let free = used + units - this.perMinute;
      let until = t;
      for (const s of this.spent) {
        until = s.at + 60_000;
        if ((free -= s.units) <= 0) break;
      }
      if (until > deadline) return false;
      await this.sleep(Math.max(until - t, 10));
    }
  }
}

/** How much of a tool's answer goes back; the rest is cut with a note to narrow it. */
export const MAX_RESULT_CHARS = 200_000;

// A file inlined as base64 (a resume's PDF, say) stalls Paperclip's output redaction (D-96) and is no use to a
// reader: it goes, with a note.
const EMBEDDED = /data:[\w.+-]+\/[\w.+-]+;base64,[A-Za-z0-9+/=\s]{200,}/g;

export function truncateResult<T extends Record<string, unknown>>(result: T, max = MAX_RESULT_CHARS): T {
  if (!Array.isArray(result.content)) return result;
  let left = max;
  let cut = false;
  let embedded = false;
  const content = result.content.map((c: { type?: string; text?: unknown }) => {
    if (c?.type !== "text" || typeof c.text !== "string") return c;
    let text = c.text.replace(EMBEDDED, () => ((embedded = true), "[an embedded file, left out by Pennyworth]"));
    if (text.length > left) {
      cut = true;
      text = text.slice(0, left);
    }
    left -= text.length;
    return text === c.text ? c : { ...c, text };
  });
  if (!cut && !embedded) return result;
  const { structuredContent: _dropped, ...rest } = result;
  const kept = content.filter((c: { type?: string; text?: unknown }) => c?.type !== "text" || c.text !== "");
  return { ...rest, content: cut ? [...kept, { type: "text", text: `[Pennyworth cut this answer at ${max} characters. Filter for fewer records or fewer fields.]` }] : kept } as unknown as T;
}
