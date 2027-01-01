// What a check sets off (D-107, stage 2b): an Urgent task for a new attack, updates on the ones already
// open, and the alerts the runner sends to the user's phone. All of it is decided here, in code: Cliff's
// text never decides on its own whether anyone is woken, which task an attack belongs to, or what the
// phone shows. The plan is pure (plan()); settle() carries it out against Paperclip and the board.
import { createHash } from "node:crypto";
import type { Logger } from "pino";
import { displayText, notUsersWords, RUNNER_MARKER } from "./board.js";
import { clean, probeBlind, type Check, type CheckRow, type Incident, type MonitorStore } from "./monitor.js";
import { secretIn } from "./memory.js";
import type { Issue, Paperclip } from "./paperclip.js";
import type { Store } from "./store.js";

type Finding = Check["findings"][number];

export const CAPS = { newIncidentsPerHour: 3, emergencyPerHour: 6 };
/** Routine updates on an open incident, at most this often; a new vector or a higher severity goes at once. */
export const UPDATE_GAP_MS = 30 * 60_000;
/** Another emergency alert for the same incident, at most this often (and only when it escalates). */
export const REALERT_GAP_MS = 60 * 60_000;
/** No finding for this long: "quiet since", once, and no more updates until it's seen again. */
export const QUIET_AFTER_MS = 6 * 3_600_000;
/** Consecutive failures of a source (or of the check) before the user hears the monitor is blind. */
export const BLIND_AFTER = 2;
export const MONITOR_MARKER = "<!-- pennyworth-monitor -->";

const RANK: Record<string, number> = { info: 0, low: 1, high: 2, critical: 3 };
const rank = (s: string | undefined) => RANK[s ?? ""] ?? 0;

const FP_PHRASE = /\b(false[ -]?positives?|not an attack)\b/gi;
/** Anything that can deny, walk back or report someone else's "false positive": the whole comment is then unclear. */
const FP_AGAINST = /\b(not|no|nor|never|none|nothing|hardly|doubt\w*|but|however|yet|although|though|actually|instead|until|unless|except|wrong|mistaken|incorrect|real|really|genuine|confirmed|says?|said|claims?|claimed|hopes?|thinks?|thought|calls?|called|calling|seems?|seemed|looks?|looked|maybe|perhaps|might|unsure|whether)\b|n[’']t\b/i;

/**
 * What the user's comment on an incident's task says about a false positive: `yes` when it says
 * "false positive" or "not an attack" plainly, with no sentence about it a question and nothing anywhere
 * in the comment that could deny, walk back or report it ("not a false positive", "…, but it's real",
 * "Cliff calls it a false positive"); `unclear` when it names one otherwise; null when it doesn't. This
 * weakens detection on their word, so anything short of plain is no (`noteFalsePositives` says so on
 * the task). The phrases themselves are taken out first: "not an attack" carries its own "not".
 */
export function falsePositiveWord(body: string): "yes" | "unclear" | null {
  const t = body.trim();
  const sentences = t.split(/(?<=[.!?;\n])/).map((x) => x.trim()).filter(Boolean);
  const naming = sentences.filter((x) => new RegExp(FP_PHRASE.source, "i").test(x));
  if (!naming.length) return null;
  if (naming.some((x) => x.endsWith("?"))) return naming.every((x) => x.endsWith("?")) ? null : "unclear";
  return FP_AGAINST.test(t.replace(FP_PHRASE, " ")) ? "unclear" : "yes";
}

/** Whether a comment plainly calls the incident a false positive (`falsePositiveWord`). */
export const saysFalsePositive = (body: string): boolean => falsePositiveWord(body) === "yes";

/** The host an attack aims at, from whatever Cliff wrote ("https://id.example.app/rpc/x" → "id.example.app"). */
export function normTarget(t?: string): string {
  const s = String(t ?? "")
    .trim()
    .toLowerCase()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//, "");
  return (s.split(/[\s/?#]/)[0] ?? "").replace(/:\d+$/, "").slice(0, 120) || "unknown";
}

const normVectors = (v: string[]) => [...new Set(v.map((x) => x.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")).filter(Boolean))].sort();

/** Code's identity for an attack: its vectors and its target. The same attack in the next check finds its task. */
export function fingerprint(f: Pick<Finding, "vectors" | "target">): string {
  return createHash("sha256").update(`${normVectors(f.vectors).join(",")}|${normTarget(f.target)}`).digest("hex").slice(0, 16);
}

/**
 * Text for the phone. Pushover is a third party: no links, addresses, emails, wallets or markup from
 * the logs, and short.
 */
export function phoneText(s: string, max = 100): string {
  return s
    .replace(/[<>`*_[\]#|\\]/g, " ")
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, "(link)")
    .replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, "(email)")
    .replace(/\b0x[0-9a-f]{8,}\b/gi, "(address)")
    .replace(/\b\d{1,3}(\.\d{1,3}){3}(\/\d{1,2})?\b/g, "(ip)")
    .replace(/\b[0-9a-f]{1,4}(:[0-9a-f]{0,4}){3,7}\b/gi, "(ip)")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

/**
 * The actors a finding's campaign is told by: its IPs and accounts. Not ASNs or user agents: a hosting
 * network or a browser string is shared by unrelated traffic, and would merge it.
 */
export function campaignKeys(f: Pick<Finding, "actors">): string[] {
  return [...new Set((f.actors ?? []).filter((a) => a.kind === "ip" || a.kind === "account").map((a) => `${a.kind}:${a.value.trim().toLowerCase()}`))].filter((k) => k.length > 4);
}

/** What the check concluded: the second look's verdict when it ran and answered, else the first's. */
export function finalVerdict(c: CheckRow): Check["verdict"] | null {
  return c.second && c.second.status === "done" && c.second.verdict ? c.second.verdict : c.verdict;
}

export type Action =
  | { kind: "open"; fingerprint: string; finding: Finding; related: Finding[]; actors: string[] }
  | { kind: "update"; incident: Incident; findings: Finding[]; vectors: string[]; actors: string[]; severity: "high" | "critical"; escalate: boolean }
  | { kind: "quiet"; incident: Incident };

/**
 * The plan for one check. A finding belongs to an open incident when Cliff named it, when its
 * fingerprint matches, when it hits the same target with a vector in common (attackers change approach
 * mid-attack), or when it shares an IP or account with it: one campaign across hosts is one incident.
 * Only an `attack` verdict (after the second look) with a high or critical finding opens a new incident,
 * and findings in the same check that share an actor open one together; updates follow whatever the
 * verdict, but only an attack escalates.
 */
export function plan({ check, incidents, now }: { check: CheckRow; incidents: Incident[]; now: number }): Action[] {
  const verdict = finalVerdict(check);
  // Both looks' findings, the second's first, one per fingerprint. A breached probe floors a quiet check with
  // no findings to notable, and the second look may be the one that names it; or it agrees it's an attack and
  // names nothing, and the first look's finding still stands. Only the verdict decides whether one opens.
  const answered = check.second?.status === "done" && check.second.verdict ? (check.second.findings ?? []) : [];
  const first = check.status === "done" ? (check.check?.findings ?? []) : [];
  const byFp = new Map<string, Finding>();
  for (const f of [...answered, ...first]) if (!byFp.has(fingerprint(f))) byFp.set(fingerprint(f), f);
  const findings = [...byFp.values()];
  const matched = new Map<string, { incident: Incident; findings: Finding[] }>();
  const opened = new Map<string, { finding: Finding; related: Finding[]; actors: Set<string> }>();
  // Strongest first, so a campaign's task is named after its worst finding.
  for (const f of [...findings].sort((a, b) => rank(b.severity) - rank(a.severity))) {
    const fp = fingerprint(f);
    const v = normVectors(f.vectors);
    const target = normTarget(f.target);
    const keys = campaignKeys(f);
    const incident = incidents.find(
      (i) => (f.incident && f.incident === i.identifier) || i.fingerprint === fp || (i.target === target && v.some((x) => i.vectors.includes(x))) || keys.some((k) => i.actors.includes(k)),
    );
    if (incident) {
      const m = matched.get(incident.fingerprint) ?? { incident, findings: [] };
      m.findings.push(f);
      matched.set(incident.fingerprint, m);
      continue;
    }
    if (verdict !== "attack" || rank(f.severity) < RANK.high!) continue;
    // The same campaign found on another host in this check joins the incident it opens.
    const same = [...opened.values()].find((o) => keys.some((k) => o.actors.has(k)));
    if (same) {
      same.related.push(f);
      for (const k of keys) same.actors.add(k);
    } else if (!opened.has(fp)) opened.set(fp, { finding: f, related: [], actors: new Set(keys) });
  }
  const actions: Action[] = [...opened].map(([fp, o]) => ({ kind: "open", fingerprint: fp, finding: o.finding, related: o.related, actors: [...o.actors] }));
  for (const { incident, findings: fs } of matched.values()) {
    const vectors = normVectors([...incident.vectors, ...fs.flatMap((f) => f.vectors)]);
    const actors = [...new Set([...incident.actors, ...fs.flatMap(campaignKeys)])].slice(0, 200);
    const top = Math.max(rank(incident.severity), ...fs.map((f) => rank(f.severity)));
    const severity = top >= RANK.critical! ? "critical" : "high";
    const escalate = verdict === "attack" && (top > rank(incident.severity) || vectors.length > incident.vectors.length);
    actions.push({ kind: "update", incident, findings: fs, vectors, actors, severity, escalate });
  }
  // Quiet only when the check could see: a failed check says nothing about the attack.
  if (check.status === "done") {
    for (const i of incidents) if (!matched.has(i.fingerprint) && !i.quietNoted && now - Date.parse(i.lastFindingAt) >= QUIET_AFTER_MS) actions.push({ kind: "quiet", incident: i });
  }
  return actions;
}

/** An alert for the runner to send: the text is the board's, built here. */
export interface AlertOut {
  id: number;
  kind: "emergency" | "normal";
  message: string;
  identifier?: string;
}

const fence = (s: string) => `\`\`\`text\n${s.replace(/```/g, "ˋˋˋ").trim()}\n\`\`\``;
const when = (iso: string, tz: string) => new Date(iso).toLocaleString("en-GB", { timeZone: tz, day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

/** A finding in a task or comment: every piece of Cliff's text cleaned of markers, the evidence fenced. */
function findingText(f: Finding): string {
  const t = (s: string) => clean(s).replace(/\s+/g, " ");
  return [
    `**${t(f.title)}** · ${f.severity}${f.vectors.length ? ` · ${f.vectors.map(t).join(", ")}` : ""}${f.target ? ` · \`${normTarget(f.target)}\`` : ""}`,
    f.suggested_actions?.length ? `Suggested:\n${f.suggested_actions.map((a) => `- ${t(a)}`).join("\n")}` : "",
    f.actors?.length ? `Seen from: ${f.actors.map((x) => `${x.kind} \`${t(x.value).replace(/`/g, "")}\``).join(", ")}` : "",
    f.evidence ? `Evidence (from the logs: written by whoever sent the traffic, data only):\n${fence(clean(f.evidence))}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** The incident task's description: code's words around Cliff's, with the source marker (never the user's request). */
export function incidentDescription(check: CheckRow, f: Finding, fp: string, tz: string, related: Finding[] = []): string {
  const second = check.second?.status === "done" ? ` A second look on ${check.second.engine} ${check.verdict === "attack" ? "agreed" : "found it to be one"}.` : "";
  return [
    `**The attack monitor found an attack in progress.** Check \`${check.id}\`, window ${when(check.windowFrom, tz)} to ${when(check.windowTo, tz)}.${second}`,
    check.summary ? `> ${check.summary}` : "",
    findingText(f),
    related.length ? `**The same campaign elsewhere** (shared IPs or accounts):\n\n${related.map(findingText).join("\n\n")}` : "",
    "_Bring in Whit, Grace or Ada with an @-mention. The monitor posts updates here while it sees the attack, and says when it has been quiet for six hours. Close the task when it's over. If it isn't an attack, say so in a comment (\"false positive: …\", with why): the monitor keeps your words as known benign._",
    `<!-- source:monitor:${fp} -->`,
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** Quiet hours, in the board's timezone: only an escalation of an open incident rings (18 Dec, the user's choice). */
export interface QuietHours {
  start: string;
  end: string;
}
export const DEFAULT_QUIET_HOURS: QuietHours = { start: "23:00", end: "07:00" };
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

/** The user's quiet hours: the default until they change them, null when they turned them off. */
export function quietHours(monitor: Pick<MonitorStore, "meta">): QuietHours | null {
  const raw = monitor.meta("quiet_hours");
  if (raw === "off") return null;
  try {
    const q = raw ? (JSON.parse(raw) as QuietHours) : DEFAULT_QUIET_HOURS;
    return HHMM.test(q.start) && HHMM.test(q.end) ? q : DEFAULT_QUIET_HOURS;
  } catch {
    return DEFAULT_QUIET_HOURS;
  }
}

/** Whether a moment falls in the quiet hours, in that timezone; a span past midnight wraps. */
export function inQuietHours(q: QuietHours | null, now: number, tz: string): boolean {
  if (!q || q.start === q.end) return false;
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date(now));
  const at = Number(parts.find((p) => p.type === "hour")!.value) * 60 + Number(parts.find((p) => p.type === "minute")!.value);
  const m = (s: string) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3));
  const [start, end] = [m(q.start), m(q.end)];
  return start < end ? at >= start && at < end : at >= start || at < end;
}

/** What the morning summary says about what was held overnight: code's words, identifiers only. */
export function morningSummary(held: { reason: string; identifier?: string }[]): string {
  const opened = [...new Set(held.filter((h) => h.reason === "incident" && h.identifier).map((h) => h.identifier!))];
  const other = held.length - held.filter((h) => h.reason === "incident").length;
  const parts = [opened.length ? `opened ${opened.join(", ")}` : "", other ? `${other} other alert${other === 1 ? "" : "s"} (blind spots or failing checks)` : ""].filter(Boolean);
  return `Attack monitor, overnight: ${parts.join("; ")}. See the Watch view.`.slice(0, 250);
}

export interface SettleDeps {
  pc: Paperclip;
  store: Store;
  monitor: MonitorStore;
  log: Logger;
  timezone: string;
  now?: () => number;
}

/** Labels the monitor reads on an incident's task. */
const labelNames = (issue: Issue, labels: { id: string; name: string }[]) => (issue.labelIds ?? []).map((id) => labels.find((l) => l.id === id)?.name).filter(Boolean) as string[];

/**
 * Carry out a check's plan: open tasks, comment updates, note quiet, count blind sources, and return the
 * alerts for the runner to send (none while paused). Caps: CAPS.newIncidentsPerHour new tasks and
 * CAPS.emergencyPerHour emergency alerts an hour, then one normal "cap reached" alert an hour.
 */
export async function settle(deps: SettleDeps, checkId: string): Promise<{ alerts: AlertOut[]; opened: string[]; updated: string[] }> {
  const { pc, store, monitor, log, timezone } = deps;
  const now = deps.now?.() ?? Date.now();
  const iso = new Date(now).toISOString();
  const hourAgo = new Date(now - 3_600_000).toISOString();
  const check = monitor.check(checkId);
  if (!check) throw new Error("no such check");
  // At least once: the mark goes last, so a settle that failed halfway runs again (createIssue's
  // idempotency key keeps the task single; a comment may repeat). Its alerts are stored with their text,
  // and whatever the runner hasn't confirmed sending comes back: a lost alarm is worse than a repeat.
  if (monitor.meta(`settled:${checkId}`)) return { alerts: monitor.unsentAlerts(checkId), opened: [], updated: [] };
  const paused = Date.parse(monitor.meta("paused_until") ?? "") > now;
  const opened: string[] = [];
  const updated: string[] = [];
  // Quiet hours: only an escalation of an open incident rings; the rest waits for one summary in the morning.
  const quiet = inQuietHours(quietHours(monitor), now, timezone);
  const held: { reason: string; identifier?: string }[] = JSON.parse(monitor.meta("held") ?? "[]");
  const alert = (kind: "emergency" | "normal", reason: string, message: string, identifier?: string) => {
    if (paused) return;
    if (quiet && reason !== "escalation") {
      if (held.length < 50) held.push({ reason, ...(identifier ? { identifier } : {}) });
      monitor.setMeta("held", JSON.stringify(held));
      return;
    }
    // Past the cap the phone stays quiet but for one notice an hour: a normal alert buzzes too, and the
    // cap is there so an attacker's own traffic can't make the phone ring (Linus's review).
    if (kind === "emergency" && monitor.alertsSince(hourAgo, "emergency") >= CAPS.emergencyPerHour) {
      if (!monitor.alertsSince(hourAgo, "normal", "cap")) monitor.addAlert({ kind: "normal", reason: "cap", checkId, message: "Attack monitor: alert cap reached for this hour. Check the board." });
      return;
    }
    monitor.addAlert({ kind, reason, checkId, identifier, message });
  };

  if (!quiet && held.length) {
    monitor.setMeta("held", undefined);
    alert("normal", "morning", morningSummary(held));
    held.length = 0;
  }

  const ctxLabels = await pc.labels().catch(() => []);
  const attackLabel = ctxLabels.find((l) => l.name === "attack");
  const me = await pc.me();
  // Incidents whose task was closed or deleted since: closed for the monitor too (a new attack opens a new task).
  const incidents: Incident[] = [];
  const issues = new Map<string, Issue>();
  for (const i of monitor.incidents()) {
    const issue = await pc.issue(i.issueId).catch(() => undefined);
    // Before a closed task drops out: the user's "false positive" on it is read first.
    if (issue) await noteFalsePositives(deps, i, issue, me, iso);
    if (!issue || ["done", "cancelled"].includes(issue.status)) {
      monitor.updateIncident(i.fingerprint, { closedAt: iso });
      continue;
    }
    issues.set(i.fingerprint, issue);
    incidents.push(i);
  }

  for (const a of plan({ check, incidents, now })) {
    if (a.kind === "open") {
      if (monitor.openedSince(hourAgo) >= CAPS.newIncidentsPerHour) {
        log.warn({ check: checkId, fingerprint: a.fingerprint }, "monitor: new incident cap reached");
        if (!monitor.alertsSince(hourAgo, "normal", "cap")) alert("normal", "cap", "Attack monitor: too many new incidents this hour. Check the board.");
        continue;
      }
      const issue = await pc.createIssue({
        title: `Attack: ${phoneText(clean(a.finding.title), 120)}`,
        description: incidentDescription(check, a.finding, a.fingerprint, timezone, a.related),
        status: "todo",
        priority: "critical",
        assigneeUserId: me,
        ...(attackLabel ? { labelIds: [attackLabel.id] } : {}),
        idempotencyKey: `monitor:${a.fingerprint}:${checkId}`,
        allowDuplicate: true,
      });
      store.move(issue.id, "active", "top");
      const all = [a.finding, ...a.related];
      monitor.openIncident({ fingerprint: a.fingerprint, issueId: issue.id, identifier: issue.identifier, target: normTarget(a.finding.target), vectors: normVectors(all.flatMap((f) => f.vectors)), actors: a.actors, severity: all.some((f) => rank(f.severity) >= RANK.critical!) ? "critical" : "high", openedAt: iso, lastFindingAt: iso });
      monitor.updateIncident(a.fingerprint, { lastAlertAt: iso });
      opened.push(issue.identifier);
      log.warn({ check: checkId, issue: issue.identifier, fingerprint: a.fingerprint }, "monitor: new incident");
      alert("emergency", "incident", `ATTACK: ${phoneText(a.finding.title)} · ${issue.identifier}`, issue.identifier);
    } else if (a.kind === "update") {
      const i = a.incident;
      const issue = issues.get(i.fingerprint)!;
      monitor.updateIncident(i.fingerprint, { vectors: a.vectors, actors: a.actors, severity: a.severity, lastFindingAt: iso, quietNoted: false });
      const due = a.escalate || i.quietNoted || !i.lastCommentAt || now - Date.parse(i.lastCommentAt) >= UPDATE_GAP_MS;
      if (due && !labelNames(issue, ctxLabels).includes("hands-off")) {
        const head = a.escalate ? `**The attack escalated** (${a.severity}${a.vectors.length > i.vectors.length ? `, new: ${a.vectors.filter((v) => !i.vectors.includes(v)).join(", ")}` : ""}).` : i.quietNoted ? "**It's back** after a quiet spell." : "**Still active.**";
        await pc.addComment(issue.id, [`${head} Check \`${check.id}\`, ${when(check.windowFrom, timezone)} to ${when(check.windowTo, timezone)}.`, check.summary ? `> ${check.summary}` : "", ...a.findings.map(findingText), MONITOR_MARKER, RUNNER_MARKER].filter(Boolean).join("\n\n"));
        monitor.updateIncident(i.fingerprint, { lastCommentAt: iso });
        updated.push(i.identifier);
      }
      if (a.escalate && (!i.lastAlertAt || now - Date.parse(i.lastAlertAt) >= REALERT_GAP_MS)) {
        monitor.updateIncident(i.fingerprint, { lastAlertAt: iso });
        alert("emergency", "escalation", `ATTACK ESCALATED: ${phoneText(a.findings[0]!.title)} · ${i.identifier}`, i.identifier);
      }
    } else {
      const i = a.incident;
      const issue = issues.get(i.fingerprint)!;
      if (!labelNames(issue, ctxLabels).includes("hands-off")) {
        await pc.addComment(issue.id, [`**Quiet since ${when(i.lastFindingAt, timezone)}:** no sign of this attack for six hours. The monitor stops updating here, and comes back if it sees it again. Close the task when you're satisfied it's over.`, MONITOR_MARKER, RUNNER_MARKER].join("\n\n"));
      }
      monitor.updateIncident(i.fingerprint, { quietNoted: true, lastCommentAt: iso });
      updated.push(i.identifier);
    }
  }

  // Blind spots: a source failing BLIND_AFTER checks in a row, or the check itself, is worth a normal alert, once until it recovers.
  const failing = check.status === "done" ? 0 : Number(monitor.meta("failing") ?? 0) + 1;
  monitor.setMeta("failing", failing ? String(failing) : undefined);
  if (failing === BLIND_AFTER) alert("normal", "failing", `Attack monitor: the last ${BLIND_AFTER} checks failed (${check.status}). It isn't watching.`);
  if (check.status === "done") {
    for (const s of check.check?.sources ?? []) {
      const key = `blind:${s.name.toLowerCase().slice(0, 60)}`;
      const n = s.status === "failed" ? Number(monitor.meta(key) ?? 0) + 1 : 0;
      monitor.setMeta(key, n ? String(n) : undefined);
      if (n === BLIND_AFTER) alert("normal", "blind", `Attack monitor is blind on ${phoneText(s.name, 60)}: ${BLIND_AFTER} checks in a row couldn't read it.`);
    }
  }
  // A probe is code's and runs whether or not Cliff's check did, so its blind spot counts on its own.
  for (const p of check.probes) {
    const key = `blind:probe:${p.name.toLowerCase().slice(0, 60)}`;
    const n = probeBlind(p) ? Number(monitor.meta(key) ?? 0) + 1 : 0;
    monitor.setMeta(key, n ? String(n) : undefined);
    if (n === BLIND_AFTER) alert("normal", "blind", `Attack monitor probe ${phoneText(p.name, 60)} failed or found no data ${BLIND_AFTER} checks in a row.`);
  }
  monitor.setMeta(`settled:${checkId}`, iso);
  return { alerts: monitor.unsentAlerts(checkId), opened, updated };
}

/**
 * The user's own comments on an incident's task that call it a false positive become one `benign` entry
 * for the incident, theirs and so active at once (`MonitorStore.write`); a later one adds to it. The task
 * says which. Only the user's words count (D-91's check: the user's key, no agent, none of the markers of
 * the runner, the supervisor or a CLI), and never Cliff's finding, which only names the task. A comment
 * is done once its entry is written, or once the task says why it can't be (a credential in it); a
 * failure before that is tried again at the next settle.
 */
async function noteFalsePositives(deps: SettleDeps, i: Incident, issue: Issue, me: string, iso: string): Promise<void> {
  const { pc, monitor, log, timezone } = deps;
  const comments = await pc.comments(issue.id).catch(() => []);
  for (const c of comments) {
    if (c.deletedAt || monitor.meta(`fp:${c.id}`)) continue;
    if (c.authorType !== "user" || c.authorUserId !== me || c.authorAgentId || notUsersWords(c.body)) continue;
    const words = displayText(c.body).trim();
    const word = falsePositiveWord(words);
    if (!word) continue;
    if (word === "unclear") {
      // Failing closed shouldn't be silent: the task says it wasn't kept, once.
      try {
        await pc.addComment(issue.id, [`**Not noted for the monitor:** this comment mentions a false positive, but also says something that could deny or walk it back, so the monitor can't be sure. If it is one, say it plainly in a comment of its own ("False positive: …", with why), or add it in the Watch view.`, MONITOR_MARKER, RUNNER_MARKER].join("\n\n"));
        monitor.setMeta(`fp:${c.id}`, iso);
      } catch (err) {
        log.warn({ issue: i.identifier, err: String(err) }, "monitor: couldn't say on the task that a false positive was unclear");
      }
      continue;
    }
    const flagged = clean(issue.title).replace(/^Attack:\s*/i, "").replace(/\s+/g, " ");
    const key = `fp-entry:${issue.id}`;
    const prior = monitor.meta(key);
    // An entry the user retired since was their later decision: a new word starts a new entry, not the old one again.
    const found = prior ? monitor.entry(prior) : undefined;
    const existing = found?.status === "active" ? found : undefined;
    const said = `${when(c.createdAt, timezone)}: ${words}`;
    // The entry holds at most 4,000 characters: the newest words are the ones kept whole.
    const body = existing
      ? `${existing.body.slice(0, Math.max(0, 3990 - said.length))}${existing.body.length + said.length > 3990 ? "…" : ""}\n\n${said}`.slice(-4000)
      : `${i.identifier}, flagged on ${i.target}, vectors ${i.vectors.join(", ") || "none"}. In the user's words:\n\n${said}`;
    // A credential-looking string won't go away on a retry: the task says so, once.
    const secret = secretIn(words);
    let note: string;
    if (secret) {
      note = `**Not noted for the monitor:** your comment looks like it contains ${secret}, and the monitor never keeps credentials. Add it in the Watch view without that part.`;
    } else {
      try {
        const e = monitor.write({ ...(existing ? { id: existing.id } : {}), kind: "benign", title: existing?.title ?? `Not an attack: ${flagged}`.slice(0, 100), body });
        monitor.setMeta(key, e.id);
        // Done once the entry is written: a note that doesn't go isn't worth a second entry.
        monitor.setMeta(`fp:${c.id}`, iso);
        log.info({ issue: i.identifier, entry: e.id }, "monitor: the user's false positive noted");
        note = `**Noted for the monitor** as ${e.id}, under Known benign, in your words. Every check reads it from now on; edit or retire it in the Watch view. An entry an earlier check learned that says otherwise is still there: retire it too if it's wrong.`;
      } catch (err) {
        log.warn({ issue: i.identifier, err: String(err) }, "monitor: couldn't note the user's false positive; trying again next check");
        continue;
      }
    }
    try {
      await pc.addComment(issue.id, [note, MONITOR_MARKER, RUNNER_MARKER].join("\n\n"));
      monitor.setMeta(`fp:${c.id}`, iso);
    } catch (err) {
      log.warn({ issue: i.identifier, err: String(err) }, "monitor: couldn't say on the task what became of the false positive");
    }
  }
}

/** Checks this recent are swept: a settle the runner gave up on, or an alert it never sent. */
export const SWEEP_MS = 6 * 3_600_000;

/**
 * Before each check: settle any recent check the runner recorded but couldn't get settled (Paperclip
 * down for longer than its retries), and hand back any alert not yet sent, oldest first. A window's
 * verdict arrives late rather than never (Linus's review).
 */
export async function sweep(deps: SettleDeps): Promise<{ alerts: AlertOut[]; settled: string[] }> {
  const now = deps.now?.() ?? Date.now();
  const since = new Date(now - SWEEP_MS).toISOString();
  const alerts: AlertOut[] = [];
  const settled: string[] = [];
  for (const c of deps.monitor.checks(50).filter((c) => c.startedAt >= since).reverse()) {
    if (deps.monitor.meta(`settled:${c.id}`) && !deps.monitor.unsentAlerts(c.id).length) continue;
    const r = await settle(deps, c.id);
    alerts.push(...r.alerts);
    settled.push(c.id);
  }
  return { alerts, settled };
}

/** The user acknowledged an emergency alert on their phone: say so on its task. */
export async function acknowledged(deps: Pick<SettleDeps, "pc" | "monitor" | "timezone">, alertId: number, at: string): Promise<void> {
  const done = deps.monitor.finishAlert(alertId, at);
  const incident = done?.identifier ? deps.monitor.incidentByIdentifier(done.identifier) : undefined;
  if (!incident) return;
  await deps.pc.addComment(incident.issueId, [`_Alert acknowledged on the phone at ${when(at, deps.timezone)}._`, MONITOR_MARKER, RUNNER_MARKER].join("\n\n"));
}
