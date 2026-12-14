#!/usr/bin/env node
// penny: Pennyworth's board from the command line (D-91), for the user's local agents and the user.
// Signs in to any deployment (`penny login <url>`, approved on the board) and reads and writes the board
// through its own API. What it writes is marked by the board as a local agent's: it never counts as the
// user's word, and it wakes nobody unless `--wake` names one of the runner's roles.
// Plain Node (>= 22), no dependencies.
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir, hostname, userInfo } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** The board's columns (D-98): `active` is In Progress. Snoozed tasks are out of the columns, in `snoozed`. */
export const BUCKETS = ["triage", "active", "later", "backlog"];
const BUCKET_NAMES = { triage: "Triage", active: "In Progress", later: "Later", backlog: "Backlog" };
/** Other words for In Progress, the old Today and Tomorrow included (D-98). */
const ACTIVE = new Set(["in-progress", "in_progress", "inprogress", "progress", "now", "today", "tomorrow"]);
const STATUSES = ["todo", "in_progress", "done", "cancelled"];
const REF = /^(?:[0-9a-f-]{36}|[A-Za-z][A-Za-z0-9]{1,9}-\d{1,7})$/;

const HELP = `penny: Pennyworth's board from the command line

Sign in
  penny login <url> [--name <name>] [--device <label>]   approve the code on the board
  penny logout                                          remove this token from the board
  penny whoami                                          the deployment and this token
  penny deployments | penny use <name>                  several deployments

Read
  penny board [--bucket <b>|snoozed] [--query <text>]   the columns, or one
  penny search <text>                                   every task, closed ones too (title and description)
  penny show <PEN-n> [--comments <n>|--all]              a task, its crew and conversation
  penny agents                                          what the crew is doing

Write (marked as a local agent's, never your word)
  penny new <title> [-d <text>|-] [--bucket <b>]         a task (Triage by default)
  penny comment <PEN-n> <text>|- [--wake <agent>]        a note; --wake starts that agent's turn
  penny edit <PEN-n> [--title <t>] [-d <text>|-] [--priority <p>]
  penny start|done|cancel|reopen <PEN-n>                 in progress, done, cancelled, to do
  penny move <PEN-n> <bucket> [--bottom]                 ${BUCKETS.join(", ")} (active is In Progress)
  penny snooze <PEN-n> <YYYY-MM-DD> [--bucket <b>] | --clear   away until then, then on top of In Progress
  penny subtask <PEN-n> <title> [-d <text>|-]
  penny attach <PEN-n> <file>
  penny api <METHOD> <path> [<json>|-]                  any board API call

Options
  --json                 print the board's JSON
  --deployment <name>    instead of the default (or PENNY_DEPLOYMENT)
  PENNY_URL, PENNY_TOKEN use these instead of the saved sign-in
`;

export class Usage extends Error {}

/** argv → { _: positionals, flags }. `-d` is `--description`; a lone `-` stays positional (stdin). */
export function parseArgs(argv) {
  const out = { _: [], flags: {} };
  const bools = new Set(["json", "all", "bottom", "clear", "help"]);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") {
      out._.push(...argv.slice(i + 1));
      break;
    }
    if (a === "-h") out.flags.help = true;
    else if (a === "-d") out.flags.description = argv[++i];
    else if (a.startsWith("--")) {
      const [k, inline] = a.slice(2).split(/=(.*)/s, 2);
      if (bools.has(k)) out.flags[k] = true;
      else {
        const v = inline ?? argv[++i];
        if (v === undefined) throw new Usage(`--${k} needs a value`);
        out.flags[k] = v;
      }
    } else out._.push(a);
  }
  return out;
}

// ---------------------------------------------------------------- config

export function configPath(env = process.env) {
  return env.PENNY_CONFIG || join(env.XDG_CONFIG_HOME || join(homedir(), ".config"), "penny", "config.json");
}

export function loadConfig(path) {
  if (!existsSync(path)) return { default: null, deployments: {} };
  const c = JSON.parse(readFileSync(path, "utf8"));
  return { default: c.default ?? null, deployments: c.deployments ?? {} };
}

/** Written 0600 in a 0700 folder, atomically: the file holds tokens. */
export function saveConfig(path, config) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  chmodSync(dirname(path), 0o700);
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
}

/** The deployment to talk to: PENNY_URL/PENNY_TOKEN, else --deployment, PENNY_DEPLOYMENT or the default. */
export function target(config, flags, env = process.env) {
  if (env.PENNY_URL && env.PENNY_TOKEN) return { name: "env", url: normalizeUrl(env.PENNY_URL), token: env.PENNY_TOKEN };
  const name = flags.deployment ?? env.PENNY_DEPLOYMENT ?? config.default;
  const d = name ? config.deployments[name] : undefined;
  if (!d) throw new Usage(name ? `no deployment named ${name}: penny deployments lists them` : "not signed in: penny login <url>");
  return { name, ...d };
}

export function normalizeUrl(raw) {
  const u = new URL(/^https?:\/\//.test(raw) ? raw : `https://${raw}`);
  if (u.protocol === "http:" && !/^(localhost|127\.0\.0\.1|\[::1\])$/.test(u.hostname) && !u.hostname.endsWith(".local")) {
    // Tokens over plain HTTP only on loopback or the home network's .local name (D-23's own limit).
    throw new Usage(`use https for ${u.hostname}: the token would cross the network in the clear`);
  }
  return `${u.protocol}//${u.host}`;
}

/** A deployment's default name: the host's first label ("pennyworth"), or "local" for an address. */
const nameFor = (url) => {
  const host = new URL(url).hostname;
  return /^[\d.]+$|^\[/.test(host) || host === "localhost" ? "local" : host.split(".")[0] || "default";
};

// ---------------------------------------------------------------- HTTP

export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/** A board API call. Writes carry the board's header and JSON, as its own page sends them. */
export async function call(t, method, path, body, { fetchImpl = fetch } = {}) {
  const headers = { accept: "application/json", "x-pennyworth-board": "1" };
  if (t.token) headers.authorization = `Bearer ${t.token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  let res;
  try {
    res = await fetchImpl(`${t.url}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: "error" });
  } catch (err) {
    throw new ApiError(0, `can't reach ${t.url}: ${err.cause?.code ?? err.message}`);
  }
  const text = await res.text();
  let data;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  if (!res.ok) {
    const msg = (data && typeof data === "object" && data.error) || (typeof data === "string" && data.slice(0, 200)) || res.statusText;
    if (res.status === 401) throw new ApiError(401, `${msg} (penny login ${t.url})`);
    throw new ApiError(res.status, msg);
  }
  return data;
}

// ---------------------------------------------------------------- rendering

const STATUS_LABEL = { todo: "todo", in_progress: "in progress", done: "done", cancelled: "cancelled", blocked: "blocked", in_review: "in review", backlog: "backlog" };

/** Agent id → its persona's name (Ada, Alfred…), from the board's assignees. */
const names = (assignees = []) => new Map(assignees.map((a) => [a.key, a.persona?.name ?? a.name]));

export function renderCard(c, who) {
  const bits = [STATUS_LABEL[c.status] ?? c.status];
  if (c.working) bits.push(`${who.get(c.working.agent) ?? c.working.agent} ${c.working.queued ? "queued" : "working"}`);
  const crew = (c.crew ?? []).map((m) => `${who.get(m.agent) ?? "agent"}: ${m.state}`);
  if (crew.length) bits.push(crew.join(", "));
  if (c.subtasks?.total) bits.push(`${c.subtasks.total - c.subtasks.open}/${c.subtasks.total} subtasks`);
  if (c.scheduled) bits.push(`snoozed until ${c.scheduled.date}${c.scheduled.bucket === "active" ? "" : `, then ${c.scheduled.bucket}`}`);
  if (c.back) bits.push("back from snooze");
  if (c.recurring) bits.push(`repeats: ${c.recurring.summary}`);
  return `${c.unread ? "*" : " "} ${c.identifier.padEnd(9)} ${c.title}  (${bits.join(" · ")})`;
}

export function renderBoard(b, { bucket, query } = {}) {
  const who = names(b.assignees);
  const q = query?.toLowerCase();
  const lines = [];
  for (const name of bucket ? [bucket] : [...BUCKETS, "snoozed"]) {
    const cards = (name === "snoozed" ? (b.snoozed ?? []) : (b.buckets?.[name] ?? [])).filter((c) => !q || `${c.identifier} ${c.title}`.toLowerCase().includes(q));
    if (bucket || cards.length) lines.push(`${BUCKET_NAMES[name] ?? "Snoozed"} (${cards.length})`, ...cards.map((c) => renderCard(c, who)), "");
  }
  if (!bucket && b.recurring?.length) lines.push(`Recurring (${b.recurring.length})`, ...b.recurring.filter((c) => !q || c.title.toLowerCase().includes(q)).map((c) => renderCard(c, who)), "");
  return lines.join("\n").trimEnd() || "Nothing here.";
}

export function renderIssue(i, { comments = 10, all = false, assignees = [] } = {}) {
  const who = names(assignees);
  const out = [`${i.identifier}  ${i.title}`, `${STATUS_LABEL[i.status] ?? i.status} · ${i.priority}${i.bucket ? ` · ${i.bucket}` : ""}${i.parent ? ` · part of ${i.parent.identifier}` : ""}`];
  if (i.scheduled) out.push(`Snoozed until ${i.scheduled.date}, then ${i.scheduled.bucket}`);
  if (i.recurring) out.push(`Repeats: ${i.recurring.summary ?? ""}`);
  if (i.working) out.push(`Working: ${i.working.agent ?? "an agent"}${i.working.said ? `: ${i.working.said}` : ""}`);
  if (i.description) out.push("", i.description);
  if (i.crew?.length) {
    out.push("", "Crew:");
    for (const m of i.crew) out.push(`  ${who.get(m.agent) ?? m.agent}: ${m.state}${m.issues?.length ? ` (${m.issues.map((x) => x.identifier).join(", ")})` : ""}${m.said?.text ? `: ${m.said.text.replace(/\s+/g, " ").slice(0, 160)}` : ""}`);
  }
  if (i.subtasks?.length) {
    out.push("", "Subtasks:");
    for (const s of i.subtasks) out.push(`  ${s.identifier} ${s.title} (${STATUS_LABEL[s.status] ?? s.status})`);
  }
  if (i.files?.length) out.push("", `Files: ${i.files.map((f) => f.name).join(", ")}`);
  const list = i.comments ?? [];
  const shown = all ? list : list.slice(-comments);
  if (list.length) out.push("", `Conversation${shown.length < list.length ? ` (last ${shown.length} of ${list.length}; --all for everything)` : ""}:`);
  for (const c of shown) out.push("", `— ${c.author?.name ?? "?"} · ${c.createdAt?.slice(0, 16).replace("T", " ")}`, c.body);
  return out.join("\n");
}

// ---------------------------------------------------------------- commands

const readStdin = async () => {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString("utf8");
};
/** A text argument, or stdin when it's "-". */
const textOf = async (v) => (v === "-" ? (await readStdin()).trim() : v);
const ref = (v) => {
  if (!v || !REF.test(v)) throw new Usage(`expected a task like PEN-12, got ${v ?? "nothing"}`);
  return encodeURIComponent(/^[0-9a-f-]{36}$/.test(v) ? v : v.toUpperCase());
};
const bucketOf = (v) => {
  const b = ACTIVE.has(String(v).toLowerCase()) ? "active" : v;
  if (!BUCKETS.includes(b)) throw new Usage(`bucket is one of ${BUCKETS.join(", ")}`);
  return b;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Task text is other people's: no escape sequences reach the terminal from it. */
export const plain = (s) => String(s).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");

export async function run(argv, { env = process.env, stdout = (s) => process.stdout.write(`${plain(s)}\n`), stderr = (s) => process.stderr.write(`${plain(s)}\n`), fetchImpl = fetch, pollMs } = {}) {
  const { _: args, flags } = parseArgs(argv);
  const [cmd, ...rest] = args;
  const json = (v) => stdout(JSON.stringify(v, null, 2));
  const path = configPath(env);
  const config = loadConfig(path);
  if (!cmd || flags.help || cmd === "help") return void stdout(HELP);
  const t = () => target(config, flags, env);
  const api = (method, p, body) => call(t(), method, p, body, { fetchImpl });

  switch (cmd) {
    case "login": {
      if (!rest[0]) throw new Usage("penny login <url>, e.g. penny login https://pennyworth.example.ts.net");
      const url = normalizeUrl(rest[0]);
      const name = flags.name ?? nameFor(url);
      const device = flags.device ?? `${safeUser()}@${hostname()}`;
      const start = await call({ url }, "POST", "/api/cli/login", { device }, { fetchImpl });
      stderr(`Approve this sign-in on the board (it shows the same code and "${device}"):\n\n  ${start.approveUrl}\n\n  Code: ${start.code.replace(/^(.{4})/, "$1-")}\n\nWaiting…`);
      const until = Date.parse(start.expiresAt);
      for (;;) {
        await sleep(pollMs ?? (start.interval ?? 2) * 1000);
        const r = await call({ url }, "POST", "/api/cli/poll", { poll: start.poll }, { fetchImpl });
        if (r.state === "approved") {
          config.deployments[name] = { url, token: r.token, device: r.device };
          config.default ??= name;
          saveConfig(path, config);
          return void stdout(`Signed in to ${url} as ${r.device} (deployment "${name}"${config.default === name ? ", the default" : ""}).`);
        }
        if (r.state === "denied") throw new ApiError(403, "the sign-in was denied on the board");
        if (r.state === "expired" || Date.now() > until) throw new ApiError(410, "the sign-in expired: run penny login again");
      }
    }
    case "logout": {
      const d = t();
      await call(d, "POST", "/api/cli/logout", {}, { fetchImpl }).catch((err) => {
        if (err.status !== 401) throw err; // already gone on the board
      });
      delete config.deployments[d.name];
      if (config.default === d.name) config.default = Object.keys(config.deployments)[0] ?? null;
      if (d.name !== "env") saveConfig(path, config);
      return void stdout(`Signed out of ${d.url}.`);
    }
    case "deployments": {
      if (flags.json) return json(Object.fromEntries(Object.entries(config.deployments).map(([k, v]) => [k, { url: v.url, device: v.device, default: k === config.default }])));
      const rows = Object.entries(config.deployments).map(([k, v]) => `${k === config.default ? "*" : " "} ${k}  ${v.url}  (${v.device})`);
      return void stdout(rows.join("\n") || "None: penny login <url>");
    }
    case "use": {
      if (!config.deployments[rest[0]]) throw new Usage(`no deployment named ${rest[0]}`);
      config.default = rest[0];
      saveConfig(path, config);
      return void stdout(`Using ${rest[0]} (${config.deployments[rest[0]].url}).`);
    }
    case "whoami": {
      const d = t();
      const s = await api("GET", "/api/session");
      if (flags.json) return json({ deployment: d.name, url: d.url, ...s });
      return void stdout(s.cli ? `${d.url} as ${s.cli.device} (deployment "${d.name}")` : `${d.url}: this token isn't a CLI token`);
    }
    case "board": {
      const bucket = flags.bucket === undefined || flags.bucket === "snoozed" ? flags.bucket : bucketOf(flags.bucket);
      const b = await api("GET", "/api/board");
      if (flags.json) return json(bucket === "snoozed" ? b.snoozed : bucket ? b.buckets[bucket] : b);
      return void stdout(renderBoard(b, { bucket, query: flags.query }));
    }
    case "search": {
      const q = rest.join(" ").trim();
      if (q.length < 2) throw new Usage("penny search <text>");
      const r = await api("GET", `/api/search?q=${encodeURIComponent(q)}`);
      if (flags.json) return json(r.tasks);
      return void stdout(r.tasks.length ? r.tasks.map((c) => renderCard(c, new Map())).join("\n") : "No tasks match.");
    }
    case "show": {
      const i = await api("GET", `/api/issues/${ref(rest[0])}`);
      if (flags.json) return json(i);
      // The crew by name: the board's assignees carry each agent's persona.
      const assignees = i.crew?.length ? (await api("GET", "/api/board").catch(() => ({}))).assignees : [];
      return void stdout(renderIssue(i, { comments: Number(flags.comments ?? 10), all: flags.all, assignees }));
    }
    case "agents":
      return json(await api("GET", "/api/agents"));
    case "new": {
      const title = rest.join(" ").trim();
      if (!title) throw new Usage('penny new <title> [-d <text>|-] [--bucket triage]');
      const body = { title, description: flags.description !== undefined ? await textOf(flags.description) : "", bucket: bucketOf(flags.bucket ?? "triage") };
      const r = await api("POST", "/api/issues", body);
      return flags.json ? json(r) : void stdout(`${r.identifier} created in ${body.bucket}.`);
    }
    case "comment": {
      const [task, ...words] = rest;
      const text = words.length === 1 && words[0] === "-" ? await textOf("-") : words.join(" ").trim();
      if (!text) throw new Usage("penny comment <PEN-n> <text>|- [--wake <agent>]");
      const r = await api("POST", `/api/issues/${ref(task)}/comments`, { body: text, ...(flags.wake ? { wake: flags.wake } : {}) });
      return flags.json ? json(r) : void stdout(flags.wake ? `Posted on ${r.movedTo ?? r.identifier} for ${flags.wake}; the runner starts their turn.` : `Posted on ${r.identifier}.`);
    }
    case "edit": {
      const patch = {};
      if (flags.title !== undefined) patch.title = flags.title;
      if (flags.description !== undefined) patch.description = await textOf(flags.description);
      if (flags.priority !== undefined) patch.priority = flags.priority;
      if (flags.status !== undefined) patch.status = flags.status;
      if (!Object.keys(patch).length) throw new Usage("penny edit <PEN-n> [--title <t>] [-d <text>|-] [--priority <p>] [--status <s>]");
      return updated(await api("PATCH", `/api/issues/${ref(rest[0])}`, patch));
    }
    case "start":
    case "done":
    case "cancel":
    case "reopen": {
      const status = { start: "in_progress", done: "done", cancel: "cancelled", reopen: "todo" }[cmd];
      return updated(await api("PATCH", `/api/issues/${ref(rest[0])}`, { status }));
    }
    case "move": {
      const bucket = bucketOf(rest[1]);
      const r = await api("POST", `/api/issues/${ref(rest[0])}/move`, { bucket, position: flags.bottom ? "bottom" : "top" });
      return flags.json ? json(r) : void stdout(`${rest[0].toUpperCase()} → ${BUCKET_NAMES[bucket]}${flags.bottom ? " (bottom)" : ""}.`);
    }
    case "snooze":
    case "schedule": {
      const body = flags.clear ? { clear: true } : { date: rest[1], bucket: bucketOf(flags.bucket ?? "active"), position: flags.bottom ? "bottom" : "top" };
      if (!flags.clear && !/^\d{4}-\d{2}-\d{2}$/.test(rest[1] ?? "")) throw new Usage("penny snooze <PEN-n> <YYYY-MM-DD> [--bucket active] | --clear");
      const r = await api("POST", `/api/issues/${ref(rest[0])}/schedule`, body);
      return flags.json ? json(r) : void stdout(flags.clear ? `${r.identifier}: no longer snoozed.` : `${r.identifier} snoozed until ${body.date}, then ${BUCKET_NAMES[body.bucket]}.`);
    }
    case "subtask": {
      const [task, ...words] = rest;
      const title = words.join(" ").trim();
      if (!title) throw new Usage("penny subtask <PEN-n> <title> [-d <text>|-]");
      const r = await api("POST", `/api/issues/${ref(task)}/subtasks`, { title, description: flags.description !== undefined ? await textOf(flags.description) : "" });
      const added = [...(r.subtasks ?? [])].sort((a, b) => String(a.createdAt ?? "").localeCompare(String(b.createdAt ?? ""))).at(-1);
      return flags.json ? json(r) : void stdout(`Subtask${added ? ` ${added.identifier}` : ""} added to ${r.identifier}.`);
    }
    case "attach": {
      const [task, file] = rest;
      if (!file) throw new Usage("penny attach <PEN-n> <file>");
      const data = readFileSync(file);
      await api("POST", `/api/issues/${ref(task)}/files`, { name: basename(file), type: "", data: data.toString("base64") });
      return void stdout(`Attached ${basename(file)} to ${task.toUpperCase()}.`);
    }
    case "api": {
      const [method, p, raw] = rest;
      if (!method || !p?.startsWith("/api/")) throw new Usage("penny api <METHOD> /api/... [<json>|-]");
      const body = raw === undefined ? undefined : JSON.parse(await textOf(raw));
      return json(await api(method.toUpperCase(), p, body));
    }
    default:
      throw new Usage(`unknown command ${cmd}: penny help`);
  }

  function updated(r) {
    return flags.json ? json(r) : void stdout(`${r.identifier}: ${STATUS_LABEL[r.status] ?? r.status} · ${r.title}`);
  }
}

function safeUser() {
  try {
    return userInfo().username;
  } catch {
    return "user";
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === (await import("node:fs")).realpathSync(process.argv[1])) {
  run(process.argv.slice(2)).catch((err) => {
    process.stderr.write(`penny: ${plain(err.message)}\n`);
    process.exit(err instanceof Usage ? 2 : 1);
  });
}

export { STATUSES };
