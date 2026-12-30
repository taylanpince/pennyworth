import type { Agents, Board, Bucket, Cadence, Card, IssueView, Models, RecurringView, TelegramStep, Update, Engine, Executor } from "./types";
import type { Automation, AutomationView, Connections, MonitorCheck, MonitorKnowledge, MonitorStatus, SignInSession } from "./types";
import type { Episode, Memory, MemoryKind, MemoryList, MemoryPatch, Sparklines, Stats, StatsRange } from "./types";

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    headers: { accept: "application/json", ...(method === "GET" ? {} : { "content-type": "application/json", "x-pennyworth-board": "1" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  const data = text ? JSON.parse(text) : {};
  if (res.status === 401 && data.error === "pair") throw new PairRequired();
  if (!res.ok) throw new Error(data.error ?? `${res.status}`);
  return data as T;
}

/** A file's bytes as base64 (uploads are JSON, like every other write: checkRequest). */
function base64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/, ""));
    reader.onerror = () => reject(new Error(`couldn't read ${file.name}`));
    reader.readAsDataURL(file);
  });
}

/** This device isn't paired with the board yet (LAN access, D-23). */
export class PairRequired extends Error {
  constructor() {
    super("pair");
  }
}

export interface Session {
  mode: "local" | "lan";
  paired: boolean;
  lan?: { url: string } | null;
}

export interface Device {
  id: string;
  device: string;
  /** A paired browser, or a CLI token (`penny`, D-91). */
  kind: "device" | "cli";
  createdAt: string;
  lastSeen: string;
}

/** A CLI's sign-in waiting for the user's answer (D-91). */
export interface CliLogin {
  device: string;
  createdAt: string;
  expiresAt: string;
  state: "pending" | "approved" | "denied" | "issued";
}

export const api = {
  session: () => call<Session>("GET", "/api/session"),
  pair: (code: string, device: string) => call<{ ok: true }>("POST", "/api/pair", { code, device }),
  pairing: () => call<{ url: string; base: string; code: string; expiresAt: string }>("POST", "/api/pairing", {}),
  devices: () => call<Device[]>("GET", "/api/devices"),
  revokeDevice: (id: string) => call("DELETE", `/api/devices/${id}`),
  cliLogin: (code: string) => call<CliLogin>("GET", `/api/cli/login/${encodeURIComponent(code)}`),
  answerCliLogin: (code: string, approve: boolean) => call<{ ok: true }>("POST", `/api/cli/login/${encodeURIComponent(code)}/${approve ? "approve" : "deny"}`, {}),
  board: () => call<Board>("GET", "/api/board"),
  agents: () => call<Agents>("GET", "/api/agents"),
  issue: (ref: string) => call<IssueView>("GET", `/api/issues/${encodeURIComponent(ref)}`),
  search: (q: string) => call<{ tasks: Card[] }>("GET", `/api/search?q=${encodeURIComponent(q)}`),
  update: (ref: string, u: Update) => call<IssueView>("PATCH", `/api/issues/${encodeURIComponent(ref)}`, u),
  comment: (ref: string, body: string) => call<IssueView>("POST", `/api/issues/${encodeURIComponent(ref)}/comments`, { body }),
  attach: async (ref: string, file: File) =>
    call<IssueView>("POST", `/api/issues/${encodeURIComponent(ref)}/files`, { name: file.name, type: file.type, data: await base64(file) }),
  move: (ref: string, bucket: Bucket, position: "top" | "bottom" = "top") => call("POST", `/api/issues/${encodeURIComponent(ref)}/move`, { bucket, position }),
  order: (bucket: Bucket, ids: string[]) => call("PUT", `/api/buckets/${bucket}`, { ids }),
  create: (title: string, bucket: Bucket, description = "") => call<{ id: string; identifier: string }>("POST", "/api/issues", { title, bucket, description }),
  schedule: (ref: string, body: { date: string; bucket?: Bucket } | { clear: true }) =>
    call<{ scheduled: IssueView["scheduled"]; movedNow: boolean }>("POST", `/api/issues/${encodeURIComponent(ref)}/schedule`, body),
  recurring: (ref: string, body: { action: "set"; cadence: Cadence; time: string; repos: string[] } | { action: "pause" | "resume" | "stop" | "run_now" }) =>
    call<{ recurring: RecurringView | null }>("POST", `/api/issues/${encodeURIComponent(ref)}/recurring`, body),
  addAgent: (ref: string, agent: string, instructions: string, executor: Executor = {}) => call<IssueView>("POST", `/api/issues/${encodeURIComponent(ref)}/agents`, { agent, instructions, ...executor }),
  addSubtask: (ref: string, title: string) => call<IssueView>("POST", `/api/issues/${encodeURIComponent(ref)}/subtasks`, { title }),
  assignSubtasks: (ref: string, subtasks: string[], agent: string, instructions: string, executor: Executor = {}) =>
    call<IssueView>("POST", `/api/issues/${encodeURIComponent(ref)}/subtasks/agents`, { subtasks, agent, instructions, ...executor }),
  setParent: (ref: string, parent: string | null) => call<IssueView>("POST", `/api/issues/${encodeURIComponent(ref)}/parent`, { parent }),
  merge: (ref: string, into: string) => call<{ merged: string; into: string; files: number }>("POST", `/api/issues/${encodeURIComponent(ref)}/merge`, { into }),
  handOver: (ref: string, from: string, to: string) => call<IssueView>("POST", `/api/issues/${encodeURIComponent(ref)}/handover`, { from, to }),
  models: (assignee: string, engine?: Engine, slot?: 2) => call<Models>("GET", `/api/models/${assignee}?${new URLSearchParams({ ...(engine ? { engine } : {}), ...(slot ? { slot: String(slot) } : {}) })}`),
  connections: () => call<Connections>("GET", "/api/connections"),
  automation: () => call<AutomationView>("GET", "/api/automation"),
  setAutomation: (value: Automation) => call<AutomationView>("POST", "/api/automation", value),
  hideBanner: (id: string, since: string) => call<{ hiddenBanners: Record<string, string> }>("POST", `/api/banners/${id}/hide`, { since }),
  showBanner: (id: string) => call<{ hiddenBanners: Record<string, string> }>("POST", `/api/banners/${id}/show`, {}),
  checkConnections: () => call<Connections>("POST", "/api/connections/check", {}),
  removeAccount: (service: "jira" | "cloudflare", id: string) => call<{ ok: true }>("DELETE", `/api/connections/${service}/accounts/${id}`),
  signIn: (provider: string) => call<{ session: SignInSession | null; runnerOnline: boolean }>("GET", `/api/connections/signin/${provider}`),
  /** A provider's sign-in, finished by pasting the address it sends the browser back to (D-92). */
  startPasteSignIn: (provider: string) => call<{ url: string }>("POST", `/api/connections/${provider}/start`, {}),
  finishPasteSignIn: (provider: string, callback: string) => call<unknown>("POST", `/api/connections/${provider}/finish`, { callback }),
  startSignIn: (provider: string) => call<{ session: SignInSession }>("POST", `/api/connections/signin/${provider}`, {}),
  answerSignIn: (provider: string, text: string) => call<{ session: SignInSession }>("POST", `/api/connections/signin/${provider}/input`, { text }),
  monitorStatus: () => call<MonitorStatus>("GET", "/api/monitor/status"),
  pauseAlerts: (hours: number | "untilResumed") => call<{ pausedUntil: string | null }>("POST", "/api/monitor/pause", hours === "untilResumed" ? { untilResumed: true } : { hours }),
  setQuietHours: (q: { start: string; end: string } | null) => call<{ quietHours: { start: string; end: string } | null }>("POST", "/api/monitor/quiet-hours", q ?? { off: true }),
  monitorChecks: (limit = 100) => call<{ checks: MonitorCheck[] }>("GET", `/api/monitor/checks?limit=${limit}`),
  monitorReport: (id: string) => call<{ report: string }>("GET", `/api/monitor/checks/${encodeURIComponent(id)}/report`),
  monitorKnowledge: () => call<{ knowledge: MonitorKnowledge[] }>("GET", "/api/monitor/knowledge"),
  /** The user's own edit of an entry: active at once, whatever its kind (D-107). */
  editKnowledge: (id: string, e: { kind: string; title: string; body: string; severity: string | null }) => call<MonitorKnowledge>("POST", `/api/monitor/knowledge/${encodeURIComponent(id)}`, e),
  decideKnowledge: (id: string, decision: "accept" | "reject" | "retire") => call<MonitorKnowledge>("POST", `/api/monitor/knowledge/${encodeURIComponent(id)}/decision`, { decision }),
  cancelSignIn: (provider: string) => call<{ session: SignInSession | null }>("POST", `/api/connections/signin/${provider}/cancel`, {}),
  telegramStart: (phone: string) => call<TelegramStep>("POST", "/api/telegram/start", { phone }),
  telegramCode: (login_id: string, code: string) => call<TelegramStep>("POST", "/api/telegram/code", { login_id, code }),
  telegramPassword: (login_id: string, password: string) => call<TelegramStep>("POST", "/api/telegram/password", { login_id, password }),
};

/** The Memory view (D-61): the agents' memories, proposals to review, and past tasks. */
export const memoryApi = {
  list: () => call<MemoryList>("GET", "/api/memory"),
  pending: () => call<{ pending: number }>("GET", "/api/memory/pending"),
  episodes: (q = "") => call<{ episodes: Episode[] }>("GET", `/api/memory/episodes${q ? `?q=${encodeURIComponent(q)}` : ""}`),
  add: (m: { scope: string; kind: MemoryKind; text: string }) => call<Memory>("POST", "/api/memory", m),
  update: (id: number, patch: MemoryPatch) => call<Memory>("PATCH", `/api/memory/${id}`, patch),
  accept: (id: number, patch: Pick<MemoryPatch, "text" | "kind" | "scope"> = {}) => call<Memory>("POST", `/api/memory/${id}/accept`, patch),
  reject: (id: number) => call<Memory>("POST", `/api/memory/${id}/reject`, {}),
  remove: (id: number) => call<{ ok: true }>("DELETE", `/api/memory/${id}`),
};

/** The Stats view (D-62): one precomputed payload per range, and weekly tokens for the Crew tiles. */
export const statsApi = {
  get: (range: StatsRange) => call<Stats>("GET", `/api/stats?range=${range}`),
  sparklines: () => call<Sparklines>("GET", "/api/stats/sparklines"),
};
