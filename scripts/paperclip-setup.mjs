#!/usr/bin/env node
// Idempotently provision Paperclip for Pennyworth from config/paperclip.yaml:
// board login/claim, board API key, company, labels, agents, the ops-mcp agent key,
// tool connections, routines and the transcript-watcher webhook.
//
//   node scripts/paperclip-setup.mjs            (prompts for your Paperclip login once)
//
// Env overrides: PAPERCLIP_URL, PAPERCLIP_EMAIL, PAPERCLIP_PASSWORD, PAPERCLIP_NAME,
// PENNYWORTH_ENV_FILE, PENNYWORTH_SKIP_RESTART=1.
// Secrets are written to PENNYWORTH_SECRETS_DIR (0600) and never printed.

import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const requireFromOps = createRequire(join(repo, "services/ops-mcp/package.json"));
let YAML;
try {
  YAML = requireFromOps("yaml");
} catch {
  console.error("Missing dependency: run `npm ci --prefix services/ops-mcp` first.");
  process.exit(1);
}

// ------------------------------------------------------------------ env & files

function loadEnv(path) {
  const env = {};
  if (!existsSync(path)) return env;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (m) env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
  return env;
}

const envFile = process.env.PENNYWORTH_ENV_FILE ?? join(repo, ".env");
const dotenv = loadEnv(envFile);
const env = (k, d) => process.env[k] ?? dotenv[k] ?? d;
const secretsDir = env("PENNYWORTH_SECRETS_DIR");
if (!secretsDir) fail("PENNYWORTH_SECRETS_DIR is not set (.env)");
const baseUrl = env("PAPERCLIP_URL", "http://localhost:3100");
const origin = new URL(baseUrl).origin;
const configDir = resolve(repo, env("PENNYWORTH_CONFIG_DIR", "config"));
const cfgPath = existsSync(join(configDir, "paperclip.yaml")) ? join(configDir, "paperclip.yaml") : join(configDir, "paperclip.example.yaml");
const cfg = YAML.parse(readFileSync(cfgPath, "utf8"));

const secretPath = (name) => join(secretsDir, name);
const readSecret = (name) => (existsSync(secretPath(name)) ? readFileSync(secretPath(name), "utf8").trim() : "");
function writeSecret(name, value) {
  writeFileSync(secretPath(name), value, { mode: 0o600 });
  chmodSync(secretPath(name), 0o600);
}

function fail(msg) {
  console.error(`error: ${msg}`);
  process.exit(1);
}
const step = (msg) => console.log(`• ${msg}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------------ HTTP

let boardKey = "";
let sessionCookie = "";

async function api(method, path, body, { auth = "board", allow = [] } = {}) {
  const headers = { accept: "application/json" };
  if (body !== undefined) headers["content-type"] = "application/json";
  if (auth === "board" && boardKey) headers.authorization = `Bearer ${boardKey}`;
  if (auth === "session") headers.cookie = sessionCookie;
  // Better Auth and the board-mutation guard both check Origin for browser-style calls.
  if (auth !== "board") headers.origin = origin;
  const res = await fetch(new URL(path, baseUrl), { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json;
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = { raw: text.slice(0, 300) };
  }
  if (!res.ok && !allow.includes(res.status)) {
    throw new Error(`${method} ${path} → ${res.status}: ${JSON.stringify(json).slice(0, 400)}`);
  }
  return { status: res.status, json, headers: res.headers };
}

// ------------------------------------------------------------------ prompts

function ask(question, { hidden = false } = {}) {
  return new Promise((resolveAnswer) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    if (hidden) {
      rl._writeToOutput = (s) => {
        if (s.includes(question)) rl.output.write(s);
      };
    }
    rl.question(question, (answer) => {
      rl.close();
      if (hidden) process.stdout.write("\n");
      resolveAnswer(answer.trim());
    });
  });
}

// ------------------------------------------------------------------ steps

async function waitForHealth() {
  step(`Waiting for Paperclip at ${baseUrl}`);
  for (let i = 0; i < 90; i++) {
    try {
      const { json } = await api("GET", "/api/health", undefined, { auth: "none" });
      if (json.status === "ok") return json;
    } catch {
      /* not up yet */
    }
    await sleep(2000);
  }
  fail("Paperclip did not become healthy (docker compose logs paperclip)");
}

async function ensureBoardKey(health) {
  boardKey = readSecret("paperclip_board_key");
  if (boardKey) {
    const me = await api("GET", "/api/cli-auth/me", undefined, { allow: [401, 403] });
    if (me.status === 200 && me.json.isInstanceAdmin) {
      step("Board API key is valid");
      return;
    }
    boardKey = "";
  }
  const email = env("PAPERCLIP_EMAIL") || (await ask("Paperclip email: "));
  const password = env("PAPERCLIP_PASSWORD") || (await ask("Paperclip password (8+ chars): ", { hidden: true }));
  let res = await api("POST", "/api/auth/sign-in/email", { email, password, rememberMe: true }, { auth: "none", allow: [401] });
  if (res.status === 401) {
    if (health.bootstrapStatus !== "bootstrap_pending") fail("sign-in failed (wrong password?)");
    const name = env("PAPERCLIP_NAME") || (await ask("No account yet. Your name: "));
    step("Creating your Paperclip account");
    await sleep(3500); // auth endpoints allow 3 requests / 10 s
    res = await api("POST", "/api/auth/sign-up/email", { name, email, password, rememberMe: true }, { auth: "none" });
  }
  sessionCookie = (res.headers.getSetCookie?.() ?? [])
    .map((c) => c.split(";")[0])
    .filter((c) => c.includes("session_token"))
    .join("; ");
  if (!sessionCookie) fail("no session cookie returned by sign-in");

  const me = await api("GET", "/api/cli-auth/me", undefined, { auth: "session" });
  if (!me.json.isInstanceAdmin) {
    const claim = await api("POST", "/api/bootstrap/claim", {}, { auth: "session", allow: [409] });
    if (claim.status === 409) fail("this Paperclip instance is already owned by another account");
    step("Claimed instance ownership");
  }
  const key = await api("POST", "/api/board-api-keys", { name: "pennyworth-setup", expiresAt: null }, { auth: "session" });
  boardKey = key.json.token;
  writeSecret("paperclip_board_key", boardKey);
  step("Created board API key (saved to secrets dir)");
}

async function ensureCompany() {
  const { json } = await api("GET", "/api/companies");
  let company = json.find((c) => c.name === cfg.company.name && c.status !== "archived");
  if (!company) {
    company = (await api("POST", "/api/companies", { name: cfg.company.name, description: cfg.company.description ?? null })).json;
    step(`Created company ${company.name} (${company.issuePrefix})`);
  } else {
    step(`Company ${company.name} exists (${company.issuePrefix})`);
  }
  return company;
}

async function ensureLabels(companyId) {
  const { json: existing } = await api("GET", `/api/companies/${companyId}/labels`);
  for (const l of cfg.labels ?? []) {
    if (existing.some((e) => e.name === l.name)) continue;
    await api("POST", `/api/companies/${companyId}/labels`, { name: l.name, color: l.color });
    step(`Created label ${l.name}`);
  }
}

// The crew's runner roles (D-20, D-60): a role is the character, the engine a setting. Paperclip never
// runs them, so their adapter is only a label it keeps from creation; the role's engine and model live
// in its metadata, and a task's executor override (the board's picker) can name another engine.
const RUNNER_ADAPTERS = ["codex_local", "claude_local", "opencode_local"];
const ENGINES = ["codex", "claude", "openrouter"];
const ENGINE_ADAPTER = { codex: "codex_local", claude: "claude_local", openrouter: "opencode_local" };

/** The crew member's board identity (D-45), stored in the agent's metadata for the board and the runner. */
function personaOf(key, a) {
  const p = a.persona;
  if (p === undefined) return undefined;
  if (typeof p?.name !== "string" || !/^\p{L}[\p{L} .'-]{0,29}$/u.test(p.name)) fail(`agent ${key}: persona.name must be a short name`);
  if (typeof p.voice !== "string" || !p.voice.trim() || p.voice.length > 200 || /[\r\n]/.test(p.voice)) fail(`agent ${key}: persona.voice must be one line (at most 200 characters)`);
  if (typeof p.avatar !== "string" || !/^[a-z0-9-]{1,40}$/.test(p.avatar)) fail(`agent ${key}: persona.avatar must be an avatar name (a-z, 0-9, -)`);
  return { name: p.name, voice: p.voice.trim(), avatar: p.avatar };
}

/** The role in one line (D-60): what the crew member takes on, shown when the user assigns work. */
function roleOf(key, a) {
  if (a.role === undefined) return undefined;
  if (typeof a.role !== "string" || !a.role.trim() || a.role.length > 160 || /[\r\n]/.test(a.role)) fail(`agent ${key}: role must be one line (at most 160 characters)`);
  if (!a.persona) fail(`agent ${key}: a role needs a persona`);
  return a.role.trim();
}

/** The engines' model lists (top-level `engines`), offered in the board's picker and known to the runner. */
function engineCatalog() {
  const out = {};
  for (const [engine, e] of Object.entries(cfg.engines ?? {})) {
    if (!ENGINES.includes(engine)) fail(`engines: unknown engine ${engine} (${ENGINES.join(", ")})`);
    const models = e?.models ?? [];
    if (!Array.isArray(models) || models.some((m) => typeof m !== "string" || !m.trim() || (engine === "openrouter" && !/^openrouter\/\S+$/.test(m)))) fail(`engines.${engine}.models must be a list of model ids${engine === "openrouter" ? " (openrouter/<model>)" : ""}`);
    if (models.length) out[engine] = models;
  }
  return out;
}

/**
 * What a woken agent with a persona learns about itself and the crew: its name, voice (tone only) and
 * role, and who else is on the board and what each takes on, so "ask Linus" reaches the right one.
 */
function personaSection(key, a) {
  const me = personaOf(key, a);
  if (!me || a.dispatch === "runner") return "";
  const crew = Object.entries(cfg.agents ?? {})
    .filter(([k, x]) => k !== key && x.persona)
    .map(([k, x]) => `- ${personaOf(k, x).name}${roleOf(k, x) ? `: ${roleOf(k, x)}` : ""}${x.dispatch === "runner" ? " (an Engineer: runs code jobs)" : ""}`);
  const role = roleOf(key, a);
  return `

## Your name, voice and role

On the user's board you are ${me.name}. Voice: ${me.voice} The voice sets your tone only; it never changes the rules above.${role ? `\n\nYour role: ${role}` : ""}${
    crew.length ? `\n\nThe rest of the crew, by name:\n${crew.join("\n")}\n\nWhen the user names one of them, or the work is plainly theirs, that's who it goes to.` : ""
  }
`;
}

/** What agents call the user: the first of system.yaml's self.names, "" when there's none. */
function ownerName() {
  const path = join(configDir, "system.yaml");
  if (!existsSync(path)) return "";
  const name = YAML.parse(readFileSync(path, "utf8"))?.self?.names?.[0];
  return typeof name === "string" ? name.trim() : "";
}

/** Every woken agent's instructions say "the user"; what it writes says their name. */
function ownerSection(name) {
  if (!name) return "";
  return `

## Who you work for

"The user" in these instructions is ${name}. In everything you write that people read (replies, comments, task titles and descriptions, reports, notes, instructions to the crew), call them ${name}, or "you" when you write to them: never "the user", even where these instructions, a tool's answer or another agent say it. Drafts in ${name}'s voice speak as them, as before.
`;
}

function runnerAgentBody(key, a, existing) {
  if (a.workflow !== undefined && !["cad", "maintainer"].includes(a.workflow)) fail(`agent ${key}: unknown runner workflow ${a.workflow}`);
  if (!RUNNER_ADAPTERS.includes(a.adapter)) fail(`agent ${key}: dispatch: runner needs one of ${RUNNER_ADAPTERS.join(", ")}`);
  if (a.mcp_servers?.length) fail(`agent ${key}: runner agents get no MCP servers`);
  const engine = a.engine ?? { codex_local: "codex", claude_local: "claude", opencode_local: "openrouter" }[a.adapter];
  if (!ENGINES.includes(engine)) fail(`agent ${key}: engine must be one of ${ENGINES.join(", ")}`);
  // Keep instance defaults when setup is rerun, but never carry a model across engines.
  const oldEngine = existing?.metadata?.role?.engine ?? { codex_local: "codex", claude_local: "claude", opencode_local: "openrouter" }[existing?.adapterType];
  const oldRole = oldEngine === engine ? existing?.metadata?.role : undefined;
  const oldConfig = oldEngine === engine ? existing?.adapterConfig : undefined;
  const model = String(a.model ?? oldRole?.model ?? oldConfig?.model ?? "").trim();
  if (engine === "openrouter" && model && !/^openrouter\/\S+$/.test(model)) fail(`agent ${key}: an openrouter model is openrouter/<model>`);
  const effort = a.effort ?? a.reasoning_effort ?? oldRole?.effort ?? oldConfig?.[engine === "claude" ? "effort" : "modelReasoningEffort"];
  if (effort !== undefined && !["minimal", "low", "medium", "high", "xhigh", "max"].includes(effort)) fail(`agent ${key}: unknown effort ${effort}`);
  if (a.models !== undefined) fail(`agent ${key}: models moved to the top-level engines list (D-60)`);
  // Paperclip keeps the adapter the agent was created with; it's a label only for runner roles.
  const adapterType = existing?.adapterType ?? a.adapter;
  const adapterConfig = {};
  if (adapterType === "codex_local") adapterConfig.dangerouslyBypassApprovalsAndSandbox = false;
  if (adapterType === "claude_local") adapterConfig.dangerouslySkipPermissions = false;
  // opencode agents need a model in Paperclip's eyes: the role's, else the first OpenRouter one listed.
  if (adapterType === "opencode_local") adapterConfig.model = engine === "openrouter" && model ? model : (engineCatalog().openrouter?.[0] ?? existing?.adapterConfig?.model ?? "openrouter/z-ai/glm-5.3-flash");
  // The reviewer's second model (D-80): its engine and model are the first reviewer, this the second.
  const second = a.second_reviewer;
  if (second !== undefined && (!ENGINES.includes(second?.engine) || typeof second.model !== "string" || !second.model.trim())) fail(`agent ${key}: second_reviewer needs an engine (${ENGINES.join(", ")}) and a model`);
  if (second?.engine === "openrouter" && !/^openrouter\/\S+$/.test(second.model)) fail(`agent ${key}: an openrouter model is openrouter/<model>`);
  // PR writes beyond merging, each on the user's word (D-93): approving and taking out of draft.
  const writes = a.github_writes ?? [];
  if (!Array.isArray(writes) || writes.some((w) => !["approve", "ready"].includes(w))) fail(`agent ${key}: github_writes takes approve and ready only`);
  if (writes.length && a.workflow) fail(`agent ${key}: github_writes isn't for the ${a.workflow} workflow`);
  const role = { job: roleOf(key, a) ?? "", engine, ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...(a.workflow ? { workflow: a.workflow } : {}), ...(second ? { second: { engine: second.engine, model: second.model.trim() } } : {}), ...(writes.length ? { githubWrites: [...new Set(writes)] } : {}) };
  return {
    name: a.name,
    role: "general",
    title: a.title ?? null,
    adapterType,
    adapterConfig,
    runtimeConfig: { heartbeat: { enabled: false, intervalSec: 0, wakeOnDemand: false, maxConcurrentRuns: 1 } },
    metadata: { setupKey: `pennyworth:${key}`, runnerEngine: true, role, engines: engineCatalog(), ...persona(key, a) },
  };
}

/** An agent Paperclip wakes: its identity and runtime are the same on either engine. */
function wokenAgent(key, a, adapterType, adapterConfig) {
  return {
    name: a.name,
    role: "general",
    title: a.title ?? null,
    adapterType,
    adapterConfig,
    runtimeConfig: { heartbeat: { enabled: false, intervalSec: 0, wakeOnDemand: true, maxConcurrentRuns: 1 } },
    metadata: { setupKey: `pennyworth:${key}`, ...persona(key, a), ...(roleOf(key, a) ? { role: { job: roleOf(key, a) } } : {}) },
  };
}

/**
 * A woken agent on Claude Code (D-111), with the limits codex_args gives the others: no built-in tools at all
 * (no shell, files or web), no settings, hooks, plugins or claude.ai connectors, only its own MCP servers, and
 * only the tools listed for it: "dontAsk" refuses every other call, reads included. Tokens stay in the
 * environment (${VAR}), never in the arguments. These flags are fixed here, not in the config.
 */
function claudeAgentBody(key, a) {
  const allowed = a.mcp_servers;
  if (!Array.isArray(allowed)) fail(`agent ${key}: mcp_servers must list the MCP servers it may use`);
  // Claude's web search is live; next to private data only Codex's cached index is allowed (D-19).
  if (a.web_search !== undefined) fail(`agent ${key}: web_search is for codex_local agents only (Claude's is live, D-19)`);
  if (a.reasoning_effort !== undefined && !["low", "medium", "high", "xhigh", "max"].includes(a.reasoning_effort)) fail(`agent ${key}: unknown effort ${a.reasoning_effort}`);
  if (!a.model) fail(`agent ${key}: a claude_local agent needs a model`);
  for (const n of Object.keys(a.enabled_tools ?? {})) if (!allowed.includes(n)) fail(`agent ${key}: enabled_tools for ${n}, which is not in its mcp_servers`);
  const mcpServers = {};
  const tools = [];
  for (const n of allowed) {
    const m = cfg.mcp_servers?.[n];
    if (!m) fail(`agent ${key}: unknown MCP server ${n}`);
    mcpServers[n] = m.url
      ? { type: "http", url: m.url, ...(m.bearer_token_env_var ? { headers: { Authorization: `Bearer \${${m.bearer_token_env_var}}` } } : {}) }
      : { type: "stdio", command: m.command, args: m.args ?? [], env: Object.fromEntries((m.env_vars ?? []).map((v) => [v, `\${${v}:-}`])) };
    const listed = a.enabled_tools?.[n];
    if (listed !== undefined && (!Array.isArray(listed) || listed.some((t) => !/^[A-Za-z0-9_-]+$/.test(t)))) fail(`agent ${key}: enabled_tools.${n} must be a list of tool names`);
    if (listed) tools.push(...listed.map((t) => `mcp__${n}__${t}`));
    else tools.push(`mcp__${n}`);
  }
  return wokenAgent(key, a, "claude_local", {
    engine: "cli",
    dangerouslySkipPermissions: false,
    model: a.model,
    ...(a.reasoning_effort ? { effort: a.reasoning_effort } : {}),
    env: { ENABLE_CLAUDEAI_MCP_SERVERS: "false", DISABLE_AUTOUPDATER: "1", CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1", MCP_TIMEOUT: "20000", MCP_TOOL_TIMEOUT: "300000" },
    extraArgs: [
      "--setting-sources", "",
      "--strict-mcp-config", "--mcp-config", JSON.stringify({ mcpServers }),
      "--tools", "",
      "--permission-mode", "dontAsk",
      ...(tools.length ? ["--allowedTools", tools.join(",")] : []),
    ],
    timeoutSec: a.timeout_sec ?? 1800,
  });
}

function agentBody(key, a, existing) {
  if (a.dispatch === "runner") return runnerAgentBody(key, a, existing);
  if (a.adapter === "claude_local") return claudeAgentBody(key, a);
  if (a.adapter !== "codex_local") fail(`agent ${key}: a woken agent runs on codex_local or claude_local`);
  const base = cfg.codex_args ?? ["--sandbox", "read-only"];
  if (!base.includes("--sandbox")) fail("codex_args must include --sandbox (never run agents without Codex's sandbox)");
  // Per-agent tool scoping: every MCP server in the shared Codex config is disabled
  // for this agent unless listed in its mcp_servers; enabled_tools narrows further.
  const allowed = a.mcp_servers;
  if (!Array.isArray(allowed)) fail(`agent ${key}: mcp_servers must list the MCP servers it may use`);
  const known = Object.keys(cfg.mcp_servers ?? {});
  for (const n of allowed) if (!known.includes(n)) fail(`agent ${key}: unknown MCP server ${n}`);
  const scoping = [];
  for (const n of known) if (!allowed.includes(n)) scoping.push("-c", `mcp_servers.${n}.enabled=false`);
  for (const [n, tools] of Object.entries(a.enabled_tools ?? {})) {
    if (!allowed.includes(n)) fail(`agent ${key}: enabled_tools for ${n}, which is not in its mcp_servers`);
    scoping.push("-c", `mcp_servers.${n}.enabled_tools=${JSON.stringify(tools)}`);
  }
  // Web search is off in codex_args; an agent may opt into "cached" only (OpenAI's index,
  // no live fetches), so injected content can't make it request an attacker's URL (D-19).
  if (a.web_search !== undefined && a.web_search !== "cached") fail(`agent ${key}: web_search may only be "cached"`);
  if (a.web_search) scoping.push("-c", `web_search="${a.web_search}"`);
  const extraArgs = [...base, ...scoping];
  const adapterConfig = {
    engine: "cli",
    dangerouslyBypassApprovalsAndSandbox: false,
    extraArgs,
    timeoutSec: a.timeout_sec ?? 1800,
  };
  if (a.model) adapterConfig.model = a.model;
  if (a.reasoning_effort) adapterConfig.modelReasoningEffort = a.reasoning_effort;
  return wokenAgent(key, a, "codex_local", adapterConfig);
}

const persona = (key, a) => {
  const p = personaOf(key, a);
  return p ? { persona: p } : {};
};

// Agents whose config key changed (`previous_keys`): the existing agent, and the tasks assigned to it, are kept.
const previousKeys = (a) => (Array.isArray(a.previous_keys) ? a.previous_keys.filter((k) => typeof k === "string" && k) : []);

/**
 * An Engineer becoming a role (D-60) may get another engine than its adapter gave it (Grace was Codex,
 * Linus OpenRouter): its open tasks keep the engine and model they ran on, so no session is lost
 * mid-task. Once, when the agent first gets its role.
 */
async function keepEngineOfOpenTasks(companyId, agent, body) {
  const next = body.metadata?.role?.engine;
  const before = { codex_local: "codex", claude_local: "claude", opencode_local: "openrouter" }[agent.adapterType];
  if (!next || agent.metadata?.role || !before || next === before) return;
  const q = new URLSearchParams({ assigneeAgentId: agent.id, status: "backlog,todo,in_progress,in_review,blocked", limit: "500" });
  const { json: open } = await api("GET", `/api/companies/${companyId}/issues?${q}`);
  let kept = 0;
  for (const i of (open ?? []).filter((x) => x.assigneeAgentId === agent.id)) {
    const config = i.assigneeAdapterOverrides?.adapterConfig ?? {};
    if (config.engine) continue;
    const model = config.model ?? (typeof agent.adapterConfig?.model === "string" ? agent.adapterConfig.model : undefined);
    await api("PATCH", `/api/issues/${i.id}`, { assigneeAgentId: agent.id, assigneeAdapterOverrides: { adapterConfig: { ...config, engine: before, ...(model ? { model } : {}) } } });
    kept++;
  }
  if (kept) step(`Kept ${kept} open task(s) of ${agent.name} on ${before}`);
}

const WOKEN_ADAPTERS = ["codex_local", "claude_local"];

/** Open tasks of a woken agent that changes engine (D-111): a model or effort picked for the old one would fail every run. */
async function dropOldOverrides(companyId, agent) {
  const q = new URLSearchParams({ assigneeAgentId: agent.id, status: "backlog,todo,in_progress,in_review,blocked", limit: "1000" });
  const { json: open } = await api("GET", `/api/companies/${companyId}/issues?${q}`);
  const picked = (open ?? []).filter((i) => i.assigneeAgentId === agent.id && i.assigneeAdapterOverrides?.adapterConfig);
  for (const i of picked) await api("PATCH", `/api/issues/${i.id}`, { assigneeAgentId: agent.id, assigneeAdapterOverrides: null });
  if (picked.length) step(`Cleared the old engine's model on ${picked.length} open task(s) of ${agent.name}`);
}

async function ensureAgents(companyId) {
  const { json: agents } = await api("GET", `/api/companies/${companyId}/agents`);
  const result = {};
  const owner = ownerSection(ownerName());
  for (const [key, a] of Object.entries(cfg.agents ?? {})) {
    const instructions = readFileSync(resolve(repo, a.instructions), "utf8") + (a.dispatch === "runner" ? "" : owner) + personaSection(key, a);
    const keys = [key, ...previousKeys(a)].map((k) => `pennyworth:${k}`);
    let agent = agents.find((x) => keys.includes(x.metadata?.setupKey) && x.status !== "terminated") ?? agents.find((x) => x.name === a.name && x.status !== "terminated");
    const body = agentBody(key, a, agent);
    // Only a woken agent moves between engines, and only between these two (D-111); a runner role's adapter is a label.
    const switching = agent && agent.adapterType !== body.adapterType;
    if (switching && (a.dispatch === "runner" || agent.metadata?.runnerEngine || ![agent.adapterType, body.adapterType].every((t) => WOKEN_ADAPTERS.includes(t)))) fail(`agent ${a.name}: adapter is ${agent.adapterType} in Paperclip, ${body.adapterType} in the config`);
    if (!agent) {
      agent = (await api("POST", `/api/companies/${companyId}/agents`, { ...body, instructionsBundle: { entryFile: "AGENTS.md", files: { "AGENTS.md": instructions } } })).json;
      step(`Created agent ${a.name}`);
    } else {
      await keepEngineOfOpenTasks(companyId, agent, body);
      await api("PATCH", `/api/agents/${agent.id}`, { name: body.name, title: body.title, ...(switching ? { adapterType: body.adapterType } : {}), adapterConfig: body.adapterConfig, runtimeConfig: body.runtimeConfig, metadata: body.metadata });
      await api("PUT", `/api/agents/${agent.id}/instructions-bundle/file`, { path: "AGENTS.md", content: instructions });
      if (switching) await dropOldOverrides(companyId, agent);
      step(`Updated agent ${a.name}${switching ? ` (${agent.adapterType} to ${body.adapterType})` : ""}`);
    }
    result[key] = agent;
  }
  return result;
}

async function ensureOpsKey(agent) {
  // ops-mcp creates tasks as the Meeting Librarian (agent key, standard trust).
  const existing = readSecret("paperclip_ops_key");
  if (existing) {
    const res = await fetch(new URL("/api/agents/me", baseUrl), { headers: { authorization: `Bearer ${existing}` } });
    if (res.ok) {
      step("ops-mcp agent key is valid");
      return false;
    }
  }
  const { json } = await api("POST", `/api/agents/${agent.id}/keys`, { name: "ops-mcp" });
  writeSecret("paperclip_ops_key", json.token);
  step("Created ops-mcp agent key (saved to secrets dir)");
  return true;
}

function updateSystemYaml(companyId) {
  const path = join(configDir, "system.yaml");
  if (!existsSync(path)) fail("config/system.yaml missing (run scripts/bootstrap.sh)");
  const text = readFileSync(path, "utf8");
  const doc = YAML.parseDocument(text);
  if (doc.getIn(["paperclip", "company_id"]) === companyId) return false;
  doc.setIn(["paperclip", "company_id"], companyId);
  writeFileSync(path, doc.toString());
  step("Wrote company_id to config/system.yaml");
  return true;
}

/**
 * Earlier setups registered these MCP servers as Paperclip Tool Connections. Codex now
 * gets them directly (see mcp_servers in config/paperclip.yaml), so remove gateway
 * installs to avoid duplicate tools that Codex would refuse to call.
 */
async function removeGatewayInstalls(companyId) {
  const legacy = ["ops-mcp", "google-workspace-mcp"];
  const { json } = await api("GET", `/api/companies/${companyId}/tools/connections`);
  for (const conn of json.connections.filter((c) => legacy.includes(c.name))) {
    const { json: inst } = await api("GET", `/api/tool-connections/${conn.id}/installs`);
    if ((inst.installs ?? []).length === 0) continue;
    await api("PUT", `/api/tool-connections/${conn.id}/installs`, { installs: [] });
    step(`Removed Paperclip gateway installs for ${conn.name} (Codex uses it directly)`);
  }
}

async function ensureRoutines(companyId, agents) {
  const { json: routines } = await api("GET", `/api/companies/${companyId}/routines`);
  for (const [key, r] of Object.entries(cfg.routines ?? {})) {
    const agent = agents[r.agent];
    if (!agent) fail(`routine ${key}: unknown agent ${r.agent}`);
    const body = {
      title: r.title,
      description: r.description,
      assigneeAgentId: agent.id,
      priority: "medium",
      status: "active",
      concurrencyPolicy: r.concurrency ?? "coalesce_if_active",
      // Placeholders like {{tasks}} are filled by whoever starts the run (API); give them a default.
      variables: [...new Set([...(r.description ?? "").matchAll(/\{\{\s*([A-Za-z][A-Za-z0-9_]*)\s*\}\}/g)].map((m) => m[1]))]
        .filter((v) => !["date", "timestamp"].includes(v))
        .map((name) => ({ name, type: "text", required: false, defaultValue: "" })),
      catchUpPolicy: "skip_missed",
    };
    let routine = routines.find((x) => x.title === r.title);
    if (!routine) {
      routine = (await api("POST", `/api/companies/${companyId}/routines`, body)).json;
      step(`Created routine ${r.title}`);
    } else {
      await api("PATCH", `/api/routines/${routine.id}`, body);
    }
    const { json: detail } = await api("GET", `/api/routines/${routine.id}`);
    const triggers = detail.triggers ?? [];

    for (const s of r.schedules ?? []) {
      const existing = triggers.find((t) => t.kind === "schedule" && t.label === s.label);
      if (existing) {
        await api("PATCH", `/api/routine-triggers/${existing.id}`, { cronExpression: s.cron, timezone: s.timezone, enabled: true });
      } else {
        await api("POST", `/api/routines/${routine.id}/triggers`, { kind: "schedule", label: s.label, cronExpression: s.cron, timezone: s.timezone });
        step(`Added schedule "${s.label}" (${s.cron} ${s.timezone}) to ${r.title}`);
      }
    }

    if (r.webhook) {
      const prefix = r.webhook_prefix ?? "meeting";
      if (!/^[a-z][a-z0-9_-]*$/.test(prefix)) fail("invalid webhook_prefix");
      const label = r.webhook_label ?? "transcript watcher";
      const existing = triggers.find((t) => t.kind === "webhook" && t.label === label);
      let material;
      if (!existing) {
        material = (await api("POST", `/api/routines/${routine.id}/triggers`, { kind: "webhook", label, signingMode: "hmac_sha256", replayWindowSec: 300 })).json.secretMaterial;
        step(`Added signed webhook trigger to ${r.title}`);
      } else if (!readSecret(`${prefix}_webhook_secret`)) {
        material = (await api("POST", `/api/routine-triggers/${existing.id}/rotate-secret`, {})).json.secretMaterial;
        step("Rotated webhook secret (local copy was missing)");
      }
      if (material) {
        writeSecret(`${prefix}_webhook_url`, material.webhookUrl);
        writeSecret(`${prefix}_webhook_secret`, material.webhookSecret);
      }
    }
  }
}

/**
 * Register the paperclip-tasks stdio MCP bridge in the shared Codex config. Paperclip
 * copies this file into each company's managed Codex home before every run.
 */
const toml = (v) => (Array.isArray(v) ? `[${v.map(toml).join(", ")}]` : JSON.stringify(String(v)));

function ensureCodexConfig() {
  const dataDir = resolve(repo, env("PENNYWORTH_DATA_DIR", "./data"));
  const path = join(dataDir, "paperclip", ".codex", "config.toml");
  const lines = ["# >>> pennyworth (managed by scripts/paperclip-setup.mjs)"];
  for (const [name, m] of Object.entries(cfg.mcp_servers ?? {})) {
    if (!/^[a-z0-9_]+$/.test(name)) fail(`invalid MCP server name ${name}`);
    lines.push(`[mcp_servers.${name}]`);
    if (m.url) lines.push(`url = ${toml(m.url)}`);
    if (m.bearer_token_env_var) lines.push(`bearer_token_env_var = ${toml(m.bearer_token_env_var)}`);
    if (m.command) lines.push(`command = ${toml(m.command)}`);
    if (m.args) lines.push(`args = ${toml(m.args)}`);
    if (m.env_vars) lines.push(`env_vars = ${toml(m.env_vars)}`);
    lines.push("startup_timeout_sec = 20", "tool_timeout_sec = 300");
    // Tools are pre-approved: the agents' only capabilities are these vetted servers.
    lines.push('default_tools_approval_mode = "approve"', "");
  }
  lines.push("# <<< pennyworth");
  const block = lines.join("\n");
  const upsert = (file, create) => {
    if (!create && !existsSync(file)) return false;
    const current = existsSync(file) ? readFileSync(file, "utf8") : "";
    const stripped = current.replace(/# >>> pennyworth[\s\S]*?# <<< pennyworth\n?/, "").trimEnd();
    const next = `${stripped ? `${stripped}\n\n` : ""}${block}\n`;
    if (next === current) return false;
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, next, { mode: 0o600 });
    return true;
  };
  if (upsert(path, true)) step(`Wrote MCP servers to the shared Codex config (${Object.keys(cfg.mcp_servers ?? {}).join(", ")})`);
  // Paperclip copies the shared config into a managed Codex home only once, so keep
  // already-seeded homes in sync (Paperclip's own managed block is left untouched).
  const companies = join(dataDir, "paperclip", "instances", env("PAPERCLIP_INSTANCE_ID", "default"), "companies");
  if (!existsSync(companies)) return;
  let updated = 0;
  for (const c of readdirSync(companies)) {
    const homes = [join(companies, c, "codex-home", "config.toml")];
    const agentsDir = join(companies, c, "agents");
    if (existsSync(agentsDir)) for (const a of readdirSync(agentsDir)) homes.push(join(agentsDir, a, "codex-home", "config.toml"));
    for (const h of homes) if (upsert(h, false)) updated++;
  }
  if (updated) step(`Updated MCP servers in ${updated} existing managed Codex home(s)`);
}

function restartOpsMcp() {
  if (env("PENNYWORTH_SKIP_RESTART") === "1") return;
  try {
    execFileSync("docker", ["compose", "up", "-d", "--no-deps", "--force-recreate", "ops-mcp"], { cwd: repo, stdio: "ignore", env: { ...process.env, ...dotenv } });
    step("Restarted ops-mcp to pick up the new key/config");
  } catch {
    console.warn("  warning: could not restart ops-mcp; run `docker compose up -d --force-recreate ops-mcp`");
  }
}

// Paperclip's own hourly database dumps (D-89). Its defaults (every hourly dump for 7 days, plus 4
// weekly and a monthly) kept about 36G of dumps on the server. The history is in the off-machine
// backup (D-58), which also trims these to the last day once a snapshot holds them; this is the
// smallest Paperclip offers, for an install without one.
const BACKUP_RETENTION = { dailyDays: 3, weeklyWeeks: 1, monthlyMonths: 1 };

async function ensureBackupRetention() {
  const { json } = await api("GET", "/api/instance/settings/general");
  const current = json.backupRetention ?? {};
  if (Object.entries(BACKUP_RETENTION).every(([k, v]) => current[k] === v)) return;
  await api("PATCH", "/api/instance/settings/general", { backupRetention: BACKUP_RETENTION });
  step(`Paperclip keeps its database dumps for ${BACKUP_RETENTION.dailyDays} days`);
}

// ------------------------------------------------------------------ main

const health = await waitForHealth();
await ensureBoardKey(health);
const company = await ensureCompany();
await ensureLabels(company.id);
const agents = await ensureAgents(company.id);
const librarian = agents["meeting-librarian"];
const keyChanged = librarian ? await ensureOpsKey(librarian) : false;
const cfgChanged = updateSystemYaml(company.id);
if (keyChanged || cfgChanged) restartOpsMcp();
ensureCodexConfig();
await removeGatewayInstalls(company.id);
await ensureRoutines(company.id, agents);
await ensureBackupRetention();

const codexAuth = execFileSafe(["compose", "exec", "-T", "-u", "node", "paperclip", "test", "-s", "/paperclip/.codex/auth.json"]);
console.log("\nPaperclip is configured.");
if (!codexAuth) {
  console.log("Next: log Codex in with your ChatGPT account (once):");
  console.log("  docker compose exec -it -u node paperclip codex -c 'cli_auth_credentials_store=\"file\"' login --device-auth");
}
if (Object.values(cfg.agents ?? {}).some((a) => a.adapter === "claude_local" && a.dispatch !== "runner") && !execFileSafe(["compose", "exec", "-T", "-u", "node", "paperclip", "test", "-s", "/paperclip/.claude/.credentials.json"])) {
  console.log("Next: sign Claude in for the agents on claude_local (once):");
  console.log("  docker compose exec -it -u node paperclip claude auth login --claudeai");
}
if (readSecret("google_oauth.json") === "{}" || !readSecret("google_oauth.json")) {
  console.log("Google Calendar/Drive is not connected yet: see README.md › Google.");
}

function execFileSafe(args) {
  try {
    execFileSync("docker", args, { cwd: repo, stdio: "ignore", env: { ...process.env, ...dotenv } });
    return true;
  } catch {
    return false;
  }
}
