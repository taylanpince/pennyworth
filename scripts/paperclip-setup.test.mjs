import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

// Exercise provisioning without connecting to or modifying a running instance.
const source = readFileSync(new URL("./paperclip-setup.mjs", import.meta.url), "utf8");
const body = source.slice(source.indexOf("function runnerAgentBody("), source.indexOf("function agentBody("));
const provision = runInNewContext(`${body}\nrunnerAgentBody`, {
  RUNNER_ADAPTERS: ["codex_local", "claude_local", "opencode_local"],
  ENGINES: ["codex", "claude", "openrouter"],
  fail: (message) => { throw new Error(message); },
  roleOf: () => "Build features", persona: () => ({}), engineCatalog: () => ({}),
});

test("role migration preserves instance model and effort defaults for the same engine", () => {
  const existing = { adapterType: "claude_local", adapterConfig: { model: "sonnet", effort: "high" } };
  const agent = { name: "Engineer", adapter: "claude_local" };
  const migrated = provision("engineer", agent, existing);
  assert.equal(migrated.metadata.role.model, "sonnet");
  assert.equal(migrated.metadata.role.effort, "high");
  const rerun = provision("engineer", agent, migrated);
  assert.equal(rerun.metadata.role.model, "sonnet");
  assert.equal(rerun.metadata.role.effort, "high");
  const configured = provision("engineer", { ...agent, model: "opus", reasoning_effort: "medium" }, migrated);
  assert.equal(configured.metadata.role.model, "opus");
  assert.equal(configured.metadata.role.effort, "medium");
  assert.equal(provision("engineer", { ...agent, effort: "low", reasoning_effort: "high" }, migrated).metadata.role.effort, "low");
  const changed = provision("engineer", { ...agent, engine: "codex" }, migrated);
  assert.equal(changed.metadata.role.model, undefined);
  assert.equal(changed.metadata.role.effort, undefined);
  assert.throws(() => provision("engineer", { ...agent, effort: "invalid" }, migrated), /unknown effort/);
});

test("github_writes gives a runner role approve and ready only (D-93)", () => {
  const agent = { name: "Engineer", adapter: "claude_local" };
  assert.deepEqual([...provision("engineer", { ...agent, github_writes: ["approve", "ready", "approve"] }).metadata.role.githubWrites], ["approve", "ready"]);
  assert.equal(provision("engineer", agent).metadata.role.githubWrites, undefined);
  assert.throws(() => provision("engineer", { ...agent, github_writes: ["merge_admin"] }), /approve and ready only/);
  assert.throws(() => provision("engineer", { ...agent, github_writes: "approve" }), /approve and ready only/);
  assert.throws(() => provision("maintainer", { ...agent, workflow: "maintainer", github_writes: ["ready"] }), /isn't for the maintainer workflow/);
});

test("woken agents are told the user's name and never to write \"the user\"", () => {
  const owner = source.slice(source.indexOf("function ownerSection("), source.indexOf("function runnerAgentBody("));
  const section = runInNewContext(`${owner}\nownerSection`, {});
  assert.equal(section(""), "");
  assert.match(section("Taylan"), /"The user" in these instructions is Taylan\.[\s\S]*call them Taylan, or "you"[\s\S]*never "the user"/);
  assert.match(source, /\+ \(a\.dispatch === "runner" \? "" : owner\) \+ personaSection\(key, a\)/);
});

// Everything from the woken agents' body on, with a small config.
const woken = (cfg) => runInNewContext(`${source.slice(source.indexOf("function wokenAgent("), source.indexOf("const persona = (key, a)"))}\nagentBody`, {
  cfg, persona: () => ({}), roleOf: () => undefined, runnerAgentBody: () => "runner", fail: (message) => { throw new Error(message); },
});
const servers = {
  slack: { url: "http://slack-mcp:8082/mcp", bearer_token_env_var: "SLACK_TOKEN" },
  tasks: { command: "node", args: ["/opt/tasks.mjs"], env_vars: ["PAPERCLIP_API_KEY"] },
  mail: { url: "http://mail:1/mcp" },
};
const plain = (v) => JSON.parse(JSON.stringify(v));

test("a woken agent on Claude gets no built-in tools and only its own listed MCP tools (D-111)", () => {
  const body = plain(woken({ mcp_servers: servers })("slack-scout", { name: "Slack Scout", adapter: "claude_local", model: "claude-haiku-5-5", reasoning_effort: "low", mcp_servers: ["slack", "tasks"], enabled_tools: { slack: ["slack_read_thread"] } }));
  assert.equal(body.adapterType, "claude_local");
  assert.equal(body.adapterConfig.engine, "cli");
  assert.equal(body.adapterConfig.dangerouslySkipPermissions, false);
  assert.equal(body.adapterConfig.effort, "low");
  assert.equal(body.adapterConfig.env.ENABLE_CLAUDEAI_MCP_SERVERS, "false");
  assert.equal(body.runtimeConfig.heartbeat.wakeOnDemand, true);
  const args = body.adapterConfig.extraArgs;
  const after = (flag) => args[args.indexOf(flag) + 1];
  assert.equal(after("--tools"), "");
  assert.equal(after("--setting-sources"), "");
  assert.equal(after("--permission-mode"), "dontAsk");
  assert.ok(args.includes("--strict-mcp-config"));
  assert.equal(after("--allowedTools"), "mcp__slack__slack_read_thread,mcp__tasks");
  assert.deepEqual(JSON.parse(after("--mcp-config")).mcpServers, {
    slack: { type: "http", url: "http://slack-mcp:8082/mcp", headers: { Authorization: "Bearer ${SLACK_TOKEN}" } },
    tasks: { type: "stdio", command: "node", args: ["/opt/tasks.mjs"], env: { PAPERCLIP_API_KEY: "${PAPERCLIP_API_KEY:-}" } },
  });
});

test("a woken agent on Claude refuses web search, unknown servers, odd tool names and no model (D-111)", () => {
  const make = woken({ mcp_servers: servers });
  const agent = { name: "A", adapter: "claude_local", model: "claude-sonnet-5-6", mcp_servers: ["slack"] };
  assert.throws(() => make("a", { ...agent, web_search: "cached" }), /codex_local agents only/);
  assert.throws(() => make("a", { ...agent, mcp_servers: ["nope"] }), /unknown MCP server/);
  assert.throws(() => make("a", { ...agent, enabled_tools: { mail: ["x"] } }), /not in its mcp_servers/);
  assert.throws(() => make("a", { ...agent, enabled_tools: { slack: ["x,Bash"] } }), /list of tool names/);
  assert.throws(() => make("a", { ...agent, model: "" }), /needs a model/);
  assert.throws(() => make("a", { ...agent, adapter: "opencode_local" }), /codex_local or claude_local/);
});

test("woken agents on Codex are provisioned as before", () => {
  const body = plain(woken({ mcp_servers: servers, codex_args: ["--sandbox", "read-only"] })("a", { name: "A", adapter: "codex_local", mcp_servers: ["slack", "tasks"], web_search: "cached", reasoning_effort: "medium" }));
  assert.deepEqual(body, {
    name: "A", role: "general", title: null, adapterType: "codex_local",
    adapterConfig: { engine: "cli", dangerouslyBypassApprovalsAndSandbox: false, extraArgs: ["--sandbox", "read-only", "-c", "mcp_servers.mail.enabled=false", "-c", 'web_search="cached"'], timeoutSec: 1800, modelReasoningEffort: "medium" },
    runtimeConfig: { heartbeat: { enabled: false, intervalSec: 0, wakeOnDemand: true, maxConcurrentRuns: 1 } },
    metadata: { setupKey: "pennyworth:a" },
  });
});
