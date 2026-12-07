import { createHash, randomBytes, randomInt } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { MemoryStore } from "./memory.js";
import { StatsStore } from "./stats.js";
import type { Rule } from "./recurrence.js";

/** The board's own columns. Paperclip has no ordering or buckets, so these live here (D-22). */
export const BUCKETS = ["triage", "today", "tomorrow", "later", "backlog"] as const;
export type Bucket = (typeof BUCKETS)[number];
export const isBucket = (b: unknown): b is Bucket => typeof b === "string" && (BUCKETS as readonly string[]).includes(b);

/** The local calendar date (YYYY-MM-DD) in the user's timezone. */
export const localDate = (tz: string, at = new Date()) => new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(at);

export interface Placement {
  bucket: Bucket;
  rank: number;
  /** How many rollovers the task has stayed in Today through, unfinished (0 once it's moved or kept). */
  carried: number;
}

export interface NewIssue {
  id: string;
  createdAt: string;
  /** Paperclip's own status: tasks already in Paperclip's backlog start in Backlog. */
  status: string;
}

export interface ScheduledMove {
  date: string;
  bucket: Bucket;
  position: "top" | "bottom";
}

export interface Recurring {
  issueId: string;
  rule: Rule;
  /** GitHub repositories (owner/name) whose activity the runner collects for each run. */
  repos: string[];
  nextRun: string | null;
  manualAt: string | null;
  paused: boolean;
  /** End of the window the last run covered: the next window starts here. */
  lastUntil: string | null;
}

export interface RecurringRun {
  issueId: string;
  /** Local date and time of the run ("2026-10-12T07:00"): one run per definition and occurrence. */
  occurrence: string;
  outputId: string;
  outputIdentifier: string;
  since: string;
  until: string;
  previous: string | null;
  state: "claimed" | "started" | "failed";
  attempts: number;
  claimedAt: string;
}

interface RunRow {
  issue_id: string;
  occurrence: string;
  output_id: string;
  output_identifier: string;
  since: string;
  until: string;
  previous: string | null;
  state: string;
  attempts: number;
  claimed_at: string;
}

const toRun = (r: RunRow): RecurringRun => ({
  issueId: r.issue_id,
  occurrence: r.occurrence,
  outputId: r.output_id,
  outputIdentifier: r.output_identifier,
  since: r.since,
  until: r.until,
  previous: r.previous,
  state: r.state as RecurringRun["state"],
  attempts: r.attempts,
  claimedAt: r.claimed_at,
});

/** Bucket and rank per Paperclip issue, read markers, the rollover date, scheduled moves and recurring tasks. */
export class Store {
  private db: DatabaseSync;
  /** Memories and past tasks (D-61), in the same database file (so the backup has them). */
  readonly memory: MemoryStore;
  /** Usage and task facts for the Stats view (D-62), in the same file. */
  readonly stats: StatsStore;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS placements (issue_id TEXT PRIMARY KEY, bucket TEXT NOT NULL, rank REAL NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS seen (issue_id TEXT PRIMARY KEY, seen_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, device TEXT NOT NULL, created_at TEXT NOT NULL, last_seen TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS pairings (code_hash TEXT PRIMARY KEY, expires_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS cli_logins (code_hash TEXT PRIMARY KEY, poll_hash TEXT NOT NULL UNIQUE, device TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL, state TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS scheduled_moves (issue_id TEXT PRIMARY KEY, date TEXT NOT NULL, bucket TEXT NOT NULL, position TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS recurring (issue_id TEXT PRIMARY KEY, rule TEXT NOT NULL, repos TEXT NOT NULL, next_run TEXT, manual_at TEXT, paused INTEGER NOT NULL DEFAULT 0, last_until TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS recurring_runs (issue_id TEXT NOT NULL, occurrence TEXT NOT NULL, output_id TEXT NOT NULL, output_identifier TEXT NOT NULL, since TEXT NOT NULL, until TEXT NOT NULL, previous TEXT, state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, claimed_at TEXT NOT NULL, PRIMARY KEY (issue_id, occurrence));
    `);
    const columns = (this.db.prepare("PRAGMA table_info(placements)").all() as { name: string }[]).map((c) => c.name);
    if (!columns.includes("carried")) this.db.exec("ALTER TABLE placements ADD COLUMN carried INTEGER NOT NULL DEFAULT 0");
    // CLI tokens (D-91) are sessions of their own kind: what they write is a local agent's, never the user's word.
    const sessionColumns = (this.db.prepare("PRAGMA table_info(sessions)").all() as { name: string }[]).map((c) => c.name);
    if (!sessionColumns.includes("kind")) this.db.exec("ALTER TABLE sessions ADD COLUMN kind TEXT NOT NULL DEFAULT 'device'");
    if (!this.meta("installed_at")) this.setMeta("installed_at", new Date().toISOString());
    this.memory = new MemoryStore(this.db);
    this.stats = new StatsStore(this.db);
  }

  meta(key: string): string | undefined {
    return (this.db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | undefined)?.value;
  }

  setMeta(key: string, value: string): void {
    this.db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
  }

  /**
   * Connection banners the user hid (Settings, D-67): the service and the moment its state began
   * (`since`). A banner stays hidden only while that same state lasts.
   */
  hiddenBanners(): Record<string, string> {
    try {
      return JSON.parse(this.meta("hidden_banners") ?? "{}") as Record<string, string>;
    } catch {
      return {};
    }
  }

  hideBanner(id: string, since: string | null): void {
    const all = this.hiddenBanners();
    if (since === null) delete all[id];
    else all[id] = since;
    this.setMeta("hidden_banners", JSON.stringify(all));
  }

  placements(): Map<string, Placement> {
    const rows = this.db.prepare("SELECT issue_id, bucket, rank, carried FROM placements").all() as { issue_id: string; bucket: string; rank: number; carried: number }[];
    return new Map(rows.filter((r) => isBucket(r.bucket)).map((r) => [r.issue_id, { bucket: r.bucket as Bucket, rank: r.rank, carried: r.carried }]));
  }

  /** New tasks land at the top of Triage, newest first (Paperclip backlog tasks go to Backlog). */
  placeNew(issues: NewIssue[]): void {
    if (!issues.length) return;
    const known = this.placements();
    const fresh = issues.filter((i) => !known.has(i.id)).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    this.tx(() => {
      for (const i of fresh) this.put(i.id, i.status === "backlog" ? "backlog" : "triage", "top");
    });
  }

  /** Move one task to the top or bottom of a bucket. A move by hand replaces a scheduled one. */
  move(issueId: string, bucket: Bucket, position: "top" | "bottom" = "top"): void {
    this.tx(() => {
      this.put(issueId, bucket, position);
      this.unschedule(issueId);
    });
  }

  /**
   * The full new order of one bucket (after a drag): ranks 0..n-1, moving tasks into it as needed.
   * Reordering keeps a task's carried-over count; arriving from another column resets it.
   */
  setOrder(bucket: Bucket, ids: string[]): void {
    const now = new Date().toISOString();
    const stmt = this.db.prepare(
      "INSERT INTO placements (issue_id, bucket, rank, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(issue_id) DO UPDATE SET carried = CASE WHEN placements.bucket = excluded.bucket THEN placements.carried ELSE 0 END, bucket = excluded.bucket, rank = excluded.rank, updated_at = excluded.updated_at",
    );
    const before = this.placements();
    this.tx(() =>
      ids.forEach((id, i) => {
        stmt.run(id, bucket, i, now);
        // Dragged here from another column: that replaces a scheduled move.
        if (before.get(id)?.bucket !== bucket) this.unschedule(id);
      }),
    );
  }

  // ---------------------------------------------------------------- scheduled moves (D-25)

  /** On `date` (local), move the task to the top or bottom of `bucket`. One schedule per task. */
  schedule(issueId: string, date: string, bucket: Bucket, position: "top" | "bottom" = "top"): void {
    this.db
      .prepare(
        "INSERT INTO scheduled_moves (issue_id, date, bucket, position, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(issue_id) DO UPDATE SET date = excluded.date, bucket = excluded.bucket, position = excluded.position, created_at = excluded.created_at",
      )
      .run(issueId, date, bucket, position, new Date().toISOString());
  }

  unschedule(issueId: string): boolean {
    return Number(this.db.prepare("DELETE FROM scheduled_moves WHERE issue_id = ?").run(issueId).changes) > 0;
  }

  schedules(): Map<string, ScheduledMove> {
    const rows = this.db.prepare("SELECT issue_id, date, bucket, position FROM scheduled_moves").all() as { issue_id: string; date: string; bucket: string; position: string }[];
    return new Map(rows.filter((r) => isBucket(r.bucket)).map((r) => [r.issue_id, { date: r.date, bucket: r.bucket as Bucket, position: r.position === "bottom" ? "bottom" : "top" }]));
  }

  /** Apply the moves due on or before `today` (catching up after downtime). Returns the moved task ids. */
  applySchedules(today: string): string[] {
    const due = this.db.prepare("SELECT issue_id, bucket, position FROM scheduled_moves WHERE date <= ? ORDER BY date, created_at").all(today) as { issue_id: string; bucket: string; position: string }[];
    this.tx(() => {
      for (const r of due) {
        if (isBucket(r.bucket)) this.put(r.issue_id, r.bucket, r.position === "bottom" ? "bottom" : "top");
        this.unschedule(r.issue_id);
      }
    });
    return due.map((r) => r.issue_id);
  }

  // ---------------------------------------------------------------- recurring tasks (D-25)

  setRecurring(issueId: string, rule: Rule, repos: string[], nextRun: string): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        "INSERT INTO recurring (issue_id, rule, repos, next_run, paused, created_at, updated_at) VALUES (?, ?, ?, ?, 0, ?, ?) ON CONFLICT(issue_id) DO UPDATE SET rule = excluded.rule, repos = excluded.repos, next_run = excluded.next_run, paused = 0, updated_at = excluded.updated_at",
      )
      .run(issueId, JSON.stringify(rule), JSON.stringify(repos), nextRun, now, now);
  }

  recurring(issueId: string): Recurring | undefined {
    return this.allRecurring().get(issueId);
  }

  allRecurring(): Map<string, Recurring> {
    const rows = this.db.prepare("SELECT issue_id, rule, repos, next_run, manual_at, paused, last_until FROM recurring").all() as {
      issue_id: string;
      rule: string;
      repos: string;
      next_run: string | null;
      manual_at: string | null;
      paused: number;
      last_until: string | null;
    }[];
    return new Map(
      rows.map((r) => [
        r.issue_id,
        { issueId: r.issue_id, rule: JSON.parse(r.rule) as Rule, repos: JSON.parse(r.repos) as string[], nextRun: r.next_run, manualAt: r.manual_at, paused: r.paused === 1, lastUntil: r.last_until },
      ]),
    );
  }

  /**
   * Pause (no next run, any "run now" dropped) or resume with the given next run. After a pause the
   * next window is one period again, not everything since the last run.
   */
  setPaused(issueId: string, paused: boolean, nextRun: string | null): void {
    const now = new Date().toISOString();
    if (paused) this.db.prepare("UPDATE recurring SET paused = 1, next_run = NULL, manual_at = NULL, updated_at = ? WHERE issue_id = ?").run(now, issueId);
    else this.db.prepare("UPDATE recurring SET paused = 0, next_run = ?, last_until = NULL, updated_at = ? WHERE issue_id = ?").run(nextRun, now, issueId);
  }

  /** Move the rule on without a run (this occurrence already ran). */
  skipTo(issueId: string, nextRun: string): void {
    this.db.prepare("UPDATE recurring SET next_run = ?, manual_at = NULL, updated_at = ? WHERE issue_id = ?").run(nextRun, new Date().toISOString(), issueId);
  }

  /** An extra run the next time the runner checks. */
  runNow(issueId: string): void {
    const now = new Date().toISOString();
    this.db.prepare("UPDATE recurring SET manual_at = ?, updated_at = ? WHERE issue_id = ?").run(now, now, issueId);
  }

  stopRecurring(issueId: string): boolean {
    return Number(this.db.prepare("DELETE FROM recurring WHERE issue_id = ?").run(issueId).changes) > 0;
  }

  /** Recurring tasks with a run due at `now` (scheduled or "run now"); paused ones are left out. */
  dueRecurring(now: string): Recurring[] {
    return [...this.allRecurring().values()].filter((r) => !r.paused && ((r.nextRun !== null && r.nextRun <= now) || r.manualAt !== null));
  }

  /**
   * Record a claimed run and move the rule on: the next run after now, any "run now" cleared, and
   * for a scheduled run the end of the window just covered (where the next window starts).
   */
  claimRun(run: Omit<RecurringRun, "state" | "attempts">, nextRun: string, scheduled = true): void {
    this.tx(() => {
      this.db
        .prepare("INSERT INTO recurring_runs (issue_id, occurrence, output_id, output_identifier, since, until, previous, state, attempts, claimed_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'claimed', 1, ?)")
        .run(run.issueId, run.occurrence, run.outputId, run.outputIdentifier, run.since, run.until, run.previous, run.claimedAt);
      if (scheduled) this.db.prepare("UPDATE recurring SET next_run = ?, last_until = ?, manual_at = NULL, updated_at = ? WHERE issue_id = ?").run(nextRun, run.until, new Date().toISOString(), run.issueId);
      else this.db.prepare("UPDATE recurring SET next_run = ?, manual_at = NULL, updated_at = ? WHERE issue_id = ?").run(nextRun, new Date().toISOString(), run.issueId);
    });
  }

  run(issueId: string, occurrence: string): RecurringRun | undefined {
    const r = this.db.prepare("SELECT * FROM recurring_runs WHERE issue_id = ? AND occurrence = ?").get(issueId, occurrence) as unknown as RunRow | undefined;
    return r && toRun(r);
  }

  /** Runs claimed but not started within `staleMs` (the runner stopped mid-way), handed out again a few times. */
  retryRuns(staleMs: number, maxAttempts: number): RecurringRun[] {
    const cutoff = new Date(Date.now() - staleMs).toISOString();
    const rows = this.db.prepare("SELECT * FROM recurring_runs WHERE state = 'claimed' AND claimed_at < ? AND attempts < ?").all(cutoff, maxAttempts) as unknown as RunRow[];
    const now = new Date().toISOString();
    const stmt = this.db.prepare("UPDATE recurring_runs SET attempts = attempts + 1, claimed_at = ? WHERE issue_id = ? AND occurrence = ?");
    this.tx(() => rows.forEach((r) => stmt.run(now, r.issue_id, r.occurrence)));
    return rows.map((r) => ({ ...toRun(r), attempts: r.attempts + 1, claimedAt: now }));
  }

  /** Claimed runs that were never started and are out of attempts. */
  abandonedRuns(staleMs: number, maxAttempts: number): RecurringRun[] {
    const cutoff = new Date(Date.now() - staleMs).toISOString();
    return (this.db.prepare("SELECT * FROM recurring_runs WHERE state = 'claimed' AND claimed_at < ? AND attempts >= ?").all(cutoff, maxAttempts) as unknown as RunRow[]).map(toRun);
  }

  setRunState(issueId: string, occurrence: string, state: "started" | "failed"): boolean {
    return Number(this.db.prepare("UPDATE recurring_runs SET state = ? WHERE issue_id = ? AND occurrence = ?").run(state, issueId, occurrence).changes) > 0;
  }

  /** The output task of the latest run so far (the next run builds on it). */
  lastOutput(issueId: string): string | undefined {
    return (this.db.prepare("SELECT output_identifier FROM recurring_runs WHERE issue_id = ? ORDER BY until DESC LIMIT 1").get(issueId) as { output_identifier: string } | undefined)?.output_identifier;
  }

  /**
   * Rollover: on the first check of a new workday (D-28), Tomorrow joins Today below what's already
   * there. Unfinished Today tasks stay on top and count one more day carried over. Days off don't
   * roll over, so Friday's Tomorrow lands on Monday. Returns how many tasks moved.
   */
  rollover(today: string, workday = true): number {
    const last = this.meta("rollover_date");
    if (last === today || !workday) return 0;
    let moved = 0;
    this.tx(() => {
      if (last && last < today) {
        this.db.prepare("UPDATE placements SET carried = carried + 1 WHERE bucket = 'today'").run();
        const max = (this.db.prepare("SELECT MAX(rank) AS m FROM placements WHERE bucket = 'today'").get() as { m: number | null }).m ?? -1;
        const rows = this.db.prepare("SELECT issue_id FROM placements WHERE bucket = 'tomorrow' ORDER BY rank").all() as { issue_id: string }[];
        const stmt = this.db.prepare("UPDATE placements SET bucket = 'today', rank = ?, carried = 0, updated_at = ? WHERE issue_id = ?");
        const now = new Date().toISOString();
        rows.forEach((r, i) => stmt.run(max + 1 + i, now, r.issue_id));
        moved = rows.length;
      }
      this.setMeta("rollover_date", today);
    });
    return moved;
  }

  /** Today's carried-over tasks, top first. */
  carried(): string[] {
    return (this.db.prepare("SELECT issue_id FROM placements WHERE bucket = 'today' AND carried > 0 ORDER BY rank").all() as { issue_id: string }[]).map((r) => r.issue_id);
  }

  /** Keep the carried-over tasks in Today: they count as planned for today from now on. */
  keepCarried(): number {
    return Number(this.db.prepare("UPDATE placements SET carried = 0 WHERE bucket = 'today' AND carried > 0").run().changes);
  }

  /** Move the given tasks, in order, to the top of another column (like moving each by hand). */
  moveAll(ids: string[], bucket: Bucket): void {
    this.tx(() => {
      for (const id of [...ids].reverse()) {
        this.put(id, bucket, "top");
        this.unschedule(id);
      }
    });
  }

  seenAt(issueId: string): string {
    return (this.db.prepare("SELECT seen_at FROM seen WHERE issue_id = ?").get(issueId) as { seen_at: string } | undefined)?.seen_at ?? this.meta("installed_at")!;
  }

  allSeen(): Map<string, string> {
    return new Map((this.db.prepare("SELECT issue_id, seen_at FROM seen").all() as { issue_id: string; seen_at: string }[]).map((r) => [r.issue_id, r.seen_at]));
  }

  markSeen(issueId: string, at = new Date().toISOString()): void {
    this.db.prepare("INSERT INTO seen (issue_id, seen_at) VALUES (?, ?) ON CONFLICT(issue_id) DO UPDATE SET seen_at = MAX(seen_at, excluded.seen_at)").run(issueId, at);
  }

  // ---------------------------------------------------------------- paired devices (LAN access)

  /**
   * A one-time pairing code, valid for a few minutes; only its hash is stored. Eight characters
   * without look-alikes, short enough to type on a phone; failed attempts are
   * rate-limited in app.ts.
   */
  createPairing(ttlMs = 10 * 60_000): { code: string; expiresAt: string } {
    const code = Array.from({ length: 8 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join("");
    const expiresAt = new Date(Date.now() + ttlMs).toISOString();
    this.db.prepare("DELETE FROM pairings WHERE expires_at < ?").run(new Date().toISOString());
    this.db.prepare("INSERT INTO pairings (code_hash, expires_at) VALUES (?, ?)").run(sha256(code), expiresAt);
    return { code, expiresAt };
  }

  /** Spend a pairing code and open a session for the device; the session token is returned once. */
  pair(code: string, device: string): string | undefined {
    const row = this.db.prepare("DELETE FROM pairings WHERE code_hash = ? RETURNING expires_at").get(sha256(normalizeCode(code))) as { expires_at: string } | undefined;
    if (!row || row.expires_at < new Date().toISOString()) return undefined;
    const token = randomBytes(32).toString("base64url");
    const now = new Date().toISOString();
    this.db.prepare("INSERT INTO sessions (id, token_hash, device, created_at, last_seen) VALUES (?, ?, ?, ?, ?)").run(randomBytes(8).toString("hex"), sha256(token), device.slice(0, 80) || "Device", now, now);
    return token;
  }

  /** Whether a session token is valid (and note when it was last used, at most once a minute). */
  checkSession(token: string | undefined): boolean {
    return Boolean(this.session(token));
  }

  /** The session a token opens: a paired device's (the user's own browser) or a CLI token's (D-91). */
  session(token: string | undefined): Session | undefined {
    if (!token) return undefined;
    const hash = sha256(token);
    const row = this.db.prepare("SELECT id, device, kind, last_seen FROM sessions WHERE token_hash = ?").get(hash) as { id: string; device: string; kind: string; last_seen: string } | undefined;
    if (!row) return undefined;
    if (Date.now() - Date.parse(row.last_seen) > 60_000) this.db.prepare("UPDATE sessions SET last_seen = ? WHERE token_hash = ?").run(new Date().toISOString(), hash);
    return { id: row.id, device: row.device, kind: row.kind === "cli" ? "cli" : "device" };
  }

  devices(): { id: string; device: string; kind: SessionKind; createdAt: string; lastSeen: string }[] {
    return (this.db.prepare("SELECT id, device, kind, created_at, last_seen FROM sessions ORDER BY created_at").all() as { id: string; device: string; kind: string; created_at: string; last_seen: string }[]).map((r) => ({
      id: r.id,
      device: r.device,
      kind: r.kind === "cli" ? "cli" : "device",
      createdAt: r.created_at,
      lastSeen: r.last_seen,
    }));
  }

  /** A device's kind, for revoking from a paired device (CLI tokens only there). */
  deviceKind(id: string): SessionKind | undefined {
    const row = this.db.prepare("SELECT kind FROM sessions WHERE id = ?").get(id) as { kind: string } | undefined;
    return row ? (row.kind === "cli" ? "cli" : "device") : undefined;
  }

  // ---------------------------------------------------------------- CLI sign-in (D-91)

  /**
   * A CLI asks to sign in: a code the user checks and approves on the board, and a poll secret only the
   * CLI holds, which collects the token once approved. Only hashes are stored; at most 10 waiting.
   */
  startCliLogin(device: string, ttlMs = 10 * 60_000): { code: string; poll: string; expiresAt: string } | undefined {
    const now = new Date().toISOString();
    this.db.prepare("DELETE FROM cli_logins WHERE expires_at < ?").run(now);
    const waiting = (this.db.prepare("SELECT COUNT(*) AS n FROM cli_logins WHERE state = 'pending'").get() as { n: number }).n;
    if (waiting >= 10) return undefined;
    const code = Array.from({ length: 8 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join("");
    const poll = randomBytes(32).toString("base64url");
    const expiresAt = new Date(Date.now() + ttlMs).toISOString();
    this.db.prepare("INSERT INTO cli_logins (code_hash, poll_hash, device, created_at, expires_at, state) VALUES (?, ?, ?, ?, ?, 'pending')").run(sha256(code), sha256(poll), cliDeviceName(device), now, expiresAt);
    return { code, poll, expiresAt };
  }

  /** A waiting sign-in, by the code the CLI shows. */
  cliLogin(code: string): { device: string; createdAt: string; expiresAt: string; state: string } | undefined {
    const row = this.db.prepare("SELECT device, created_at, expires_at, state FROM cli_logins WHERE code_hash = ?").get(sha256(normalizeCode(code))) as { device: string; created_at: string; expires_at: string; state: string } | undefined;
    if (!row || row.expires_at < new Date().toISOString()) return undefined;
    return { device: row.device, createdAt: row.created_at, expiresAt: row.expires_at, state: row.state };
  }

  /** The user's answer to a waiting sign-in; false when there's none waiting under that code. */
  answerCliLogin(code: string, approve: boolean): boolean {
    const r = this.db.prepare("UPDATE cli_logins SET state = ? WHERE code_hash = ? AND state = 'pending' AND expires_at >= ?").run(approve ? "approved" : "denied", sha256(normalizeCode(code)), new Date().toISOString());
    return Number(r.changes) > 0;
  }

  /** The CLI's poll: once approved, the token is made and handed over exactly once. */
  pollCliLogin(poll: string): { state: "pending" | "denied" | "expired" } | { state: "approved"; token: string; device: string } {
    const row = this.db.prepare("SELECT code_hash, device, expires_at, state FROM cli_logins WHERE poll_hash = ?").get(sha256(poll)) as { code_hash: string; device: string; expires_at: string; state: string } | undefined;
    if (!row || row.state === "issued" || (row.state === "pending" && row.expires_at < new Date().toISOString())) return { state: "expired" };
    if (row.state === "pending") return { state: "pending" };
    if (row.state === "denied") return { state: "denied" };
    const taken = this.db.prepare("UPDATE cli_logins SET state = 'issued' WHERE code_hash = ? AND state = 'approved'").run(row.code_hash);
    if (!Number(taken.changes)) return { state: "expired" };
    const token = randomBytes(32).toString("base64url");
    const now = new Date().toISOString();
    this.db.prepare("INSERT INTO sessions (id, token_hash, device, created_at, last_seen, kind) VALUES (?, ?, ?, ?, ?, 'cli')").run(randomBytes(8).toString("hex"), sha256(token), row.device, now, now);
    return { state: "approved", token, device: row.device };
  }

  revokeDevice(id: string): boolean {
    return Number(this.db.prepare("DELETE FROM sessions WHERE id = ?").run(id).changes) > 0;
  }

  close(): void {
    this.db.close();
  }

  private put(issueId: string, bucket: Bucket, position: "top" | "bottom"): void {
    const agg = position === "top" ? "MIN(rank) - 1" : "MAX(rank) + 1";
    const rank = (this.db.prepare(`SELECT ${agg} AS r FROM placements WHERE bucket = ? AND issue_id != ?`).get(bucket, issueId) as { r: number | null }).r ?? 0;
    this.db
      .prepare("INSERT INTO placements (issue_id, bucket, rank, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(issue_id) DO UPDATE SET bucket = excluded.bucket, rank = excluded.rank, carried = 0, updated_at = excluded.updated_at")
      .run(issueId, bucket, rank, new Date().toISOString());
  }

  private tx(fn: () => void): void {
    this.db.exec("BEGIN");
    try {
      fn();
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

// Letters and digits without the look-alikes 0/O and 1/I/L (31 characters, ~39.6 bits for 8).
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

export type SessionKind = "device" | "cli";
export interface Session {
  id: string;
  device: string;
  kind: SessionKind;
}

/** A CLI's name for itself, shown on the board next to what it writes: plain text, short. */
export function cliDeviceName(device: string): string {
  return String(device ?? "").replace(/[^\w .@:()\/-]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 60) || "CLI";
}

/** "k7qm-3xwp" → "K7QM3XWP": case, spaces and dashes don't matter when typing a code. */
export const normalizeCode = (code: string) => code.toUpperCase().replace(/[^A-Z0-9]/g, "");
