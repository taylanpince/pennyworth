import { execFile, spawn } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { REPO_ROOT } from "./config.mjs";
import { bringCodexSession, outside, prepareHome, syncCodexAuth } from "./home.mjs";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { progressTracker } from "./progress.mjs";

const expand = (p) => (p.startsWith("~/") ? join(homedir(), p.slice(2)) : p);

// One sandbox for both credential read denial and workspace write confinement.
// Ubuntu's AppArmor policy prevents nesting Bubblewrap sandboxes.
function permissionProfile(cfg, worktree, stateRoots, network, native = false) {
  const filesystem = { ":root": "read", ":slash_tmp": "write", ":tmpdir": "write" };
  const roots = [worktree, ...stateRoots, ...(cfg.sandbox?.extra_writable_roots ?? []).map(expand)];
  const hidden = hiddenPaths(cfg);
  for (const root of roots) {
    if (hidden.some((d) => root === d || root.startsWith(`${d}/`))) throw new Error("A sandbox writable root overlaps a hidden credential directory");
    filesystem[root] = "write";
  }
  // A denied parent already hides its children. Codex's Linux sandbox cannot mount a
  // missing child after masking its parent (e.g. the secrets folder and its AWS home).
  for (const dir of hidden.filter((path) => !hidden.some((parent) => parent !== path && path.startsWith(parent.endsWith("/") ? parent : `${parent}/`)))) filesystem[dir] = "deny";
  const table = Object.entries(filesystem).map(([path, access]) => `${JSON.stringify(path)}=${JSON.stringify(access)}`).join(",");
  return [...(native ? ["-c", 'default_permissions="pennyworth-job"'] : ["-P", "pennyworth-job"]), "-c", `permissions.pennyworth-job={filesystem={${table}},network={enabled=${network}}}`];
}

// Codex exec selects profiles through default_permissions, unlike `sandbox -P`.
// Legacy user/project sandbox settings can override that selection. Prove read
// denial with the same config resolution before a model can run any tool.
export async function checkCodexPermissions({ cfg, worktree, stateRoots = [], shells = [], env = process.env, exec = promisify(execFile) }) {
  // `codex sandbox` and `exec` don't resolve conflicting legacy settings the
  // same way. Reject them explicitly rather than treating the probe as proof.
  const configs = ["/etc/codex/config.toml", "/etc/codex/managed_config.toml", join(env.CODEX_HOME ?? join(env.HOME ?? homedir(), ".codex"), "config.toml")];
  for (let dir = worktree; ; dir = dirname(dir)) {
    configs.push(join(dir, ".codex/config.toml"));
    if (dirname(dir) === dir) break;
  }
  if (configs.some((file) => existsSync(file) && /\bsandbox_mode\b/.test(readFileSync(file, "utf8")))) {
    throw new Error("Codex credential isolation preflight failed: remove legacy sandbox_mode settings before using permission profiles. No agent was started.");
  }
  const dir = mkdtempSync(join(worktree, ".pennyworth-sandbox-check-"));
  try {
    const hidden = join(dir, "hidden");
    mkdirSync(hidden);
    writeFileSync(join(hidden, "marker"), "sandbox fixture");
    const probeCfg = { ...cfg, aws: { ...cfg.aws, hidden: [...(cfg.aws?.hidden ?? []), hidden] } };
    const probe = `const fs=require('node:fs'); let denied=false; try {fs.readFileSync(${JSON.stringify(join(hidden, "marker"))})} catch {denied=true} if(!denied)process.exit(1); fs.writeFileSync(${JSON.stringify(join(dir, "allowed"))},'ok'); process.stdout.write('pennyworth-permissions-ok');`;
    const argv = inDevshells(cfg.devshells.flake, shells, ["codex", "sandbox", ...permissionProfile(probeCfg, worktree, stateRoots, cfg.sandbox?.network !== false, true), "--", "node", "-e", probe]);
    const { stdout } = await exec(argv[0], argv.slice(1), { cwd: worktree, env, timeout: 30_000 });
    if (stdout.trim() !== "pennyworth-permissions-ok") throw new Error("Missing sandbox probe result");
  } catch {
    throw new Error("Codex credential isolation preflight failed. Use a Codex version with permission profiles and remove legacy sandbox_mode settings that override default_permissions. No agent was started.");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Wrap a command in the requested devshells: nix develop A --command nix develop B --command … */
export function inDevshells(flake, shells, argv) {
  if (flake === "") return argv; // Explicit host-toolchain mode, including optional service shells.
  return shells.filter(Boolean).reduceRight((inner, shell) => ["nix", "develop", `${flake}#${shell}`, "--command", ...inner], argv);
}

function sandboxConfig(cfg, worktree, stateRoots = []) {
  if (cfg.sandbox?.credential_isolation === "permissions") return [...permissionProfile(cfg, worktree, stateRoots, cfg.sandbox?.network !== false, true), "-c", 'approval_policy="never"'];
  const roots = [worktree, ...stateRoots, ...(cfg.sandbox?.extra_writable_roots ?? []).map(expand)].filter((p) => existsSync(p) || p === worktree);
  return [
    "-c", 'sandbox_mode="workspace-write"',
    "-c", `sandbox_workspace_write.network_access=${cfg.sandbox?.network === false ? "false" : "true"}`,
    "-c", `sandbox_workspace_write.writable_roots=${JSON.stringify(roots)}`,
    "-c", 'approval_policy="never"',
  ];
}

/** `codex sandbox` around a whole process: writes only in the worktree, the given state dirs and the build caches. */
function codexSandbox(cfg, worktree, stateRoots, argv) {
  if (cfg.sandbox?.credential_isolation === "permissions") return ["codex", "sandbox", ...permissionProfile(cfg, worktree, stateRoots, true), "--", ...argv];
  return [
    "codex", "sandbox",
    "-c", 'sandbox_mode="workspace-write"',
    "-c", "sandbox_workspace_write.network_access=true", // the engine itself talks to its model API
    "-c", `sandbox_workspace_write.writable_roots=${JSON.stringify([worktree, ...stateRoots, ...(cfg.sandbox?.extra_writable_roots ?? []).map(expand)])}`,
    "--", ...argv,
  ];
}

// Claude Code's built-in tools for coding jobs. Everything else (scheduling, remote triggers,
// notifications, messaging, workflows) is left out; MCP servers, plugins and claude.ai connectors
// are off entirely.
// TaskCreate/TaskUpdate/TaskList: the agent's own task list, which the board shows while it works.
const CLAUDE_TOOLS = "Bash,Read,Edit,Write,NotebookEdit,Task,TaskStop,TaskCreate,TaskUpdate,TaskList,WebFetch,WebSearch";

/**
 * Primer, read-only, for every engine (D-40): primer-mcp's /mcp/read on loopback. The bearer token
 * goes in through the environment (PRIMER_MCP_TOKEN), never on the command line. Skipped until
 * Primer is set up.
 */
function primer(cfg) {
  if (cfg.localCad || cfg.primerEnabled === false) return undefined;
  if (!cfg.primerMcpUrl || !cfg.primerTokenFile || !existsSync(cfg.primerTokenFile)) return undefined;
  return { url: cfg.primerMcpUrl, token: readFileSync(cfg.primerTokenFile, "utf8").trim() };
}

/**
 * Grafana and Google Cloud reads (D-48) go to Claude Code and Codex only: production logs and
 * metrics never go to OpenRouter's third-party model providers.
 */
export const observes = (kind) => kind === "claude" || kind === "codex";

/**
 * The private reads for Claude Code and Codex (observes): Grafana (D-48), Slack and Glean (D-51),
 * the user's own messages and the company's documents, ClickHouse (D-57), production data, Cloudflare (D-64), its
 * accounts and zones, Jira and Confluence (D-69) on every Atlassian account the user added, Buildkite (D-82), its builds and logs, Ashby (D-103), job applicants and their resumes, and incident.io (D-109), incidents, alerts and on-call. Each is an MCP server on loopback that serves
 * reads only, with a token the job gets through the environment, never on the command line. Skipped
 * until set up. OpenRouter never gets them: its prompts go to third-party model providers.
 */
const PRIVATE_READS = [
  { name: "grafana", url: "grafanaMcpUrl", tokenFile: "grafanaTokenFile", env: "GRAFANA_MCP_TOKEN" },
  { name: "slack", url: "slackMcpUrl", tokenFile: "slackTokenFile", env: "SLACK_MCP_TOKEN" },
  { name: "glean", url: "gleanMcpUrl", tokenFile: "gleanTokenFile", env: "GLEAN_MCP_TOKEN" },
  // Queries run up to two minutes (clickhouse-mcp caps them), past Codex's 60-second tool timeout.
  { name: "clickhouse", url: "clickhouseMcpUrl", tokenFile: "clickhouseTokenFile", env: "CLICKHOUSE_MCP_TOKEN", toolTimeout: 180 },
  // execute may page through many API requests.
  { name: "cloudflare", url: "cloudflareMcpUrl", tokenFile: "cloudflareTokenFile", env: "CLOUDFLARE_MCP_TOKEN", toolTimeout: 180 },
  { name: "jira", url: "jiraMcpUrl", tokenFile: "jiraTokenFile", env: "JIRA_MCP_TOKEN" },
  { name: "buildkite", url: "buildkiteMcpUrl", tokenFile: "buildkiteTokenFile", env: "BUILDKITE_MCP_TOKEN" },
  // ashby-mcp holds calls past Ashby's per-minute budget (up to 45 seconds) before answering.
  { name: "ashby", url: "ashbyMcpUrl", tokenFile: "ashbyTokenFile", env: "ASHBY_MCP_TOKEN", toolTimeout: 180 },
  // Telemetry queries and dashboards run through incident.io can take a minute or two.
  { name: "incidentio", url: "incidentioMcpUrl", tokenFile: "incidentioTokenFile", env: "INCIDENTIO_MCP_TOKEN", toolTimeout: 180 },
];
export function privateReads(cfg) {
  if (cfg.localCad) return [];
  // A role limited to some of them (the attack monitor, D-107).
  return PRIVATE_READS.filter((s) => !cfg.onlyReads || cfg.onlyReads.includes(s.name)).filter((s) => cfg[s.url] && cfg[s.tokenFile] && existsSync(cfg[s.tokenFile])).map((s) => ({
    name: s.name,
    url: cfg[s.url],
    env: s.env,
    ...(s.toolTimeout ? { toolTimeout: s.toolTimeout } : {}),
    token: readFileSync(cfg[s.tokenFile], "utf8").trim(),
  }));
}

/** opencode's own folders: writable roots of the codex sandbox around it, so they must exist. */
const OPENCODE_STATE = ["~/.local/share/opencode", "~/.local/state/opencode", "~/.cache/opencode", "~/.config/opencode"];

/**
 * Where a path inside a job lives on the host: in a folder bound back in (the shared caches), the
 * real one; elsewhere under the user's home, the task's home (D-87). An engine folder made in the
 * wrong one doesn't exist for the job, and codex sandbox fails on a missing writable root.
 */
export function hostPath(path, taskHome, real = homedir()) {
  if (!taskHome || taskHome.binds.some((b) => path === b || path.startsWith(`${b}/`))) return path;
  return outside(taskHome.home, path, real);
}

/** What no job may read: the gcloud and AWS sign-ins (D-48, D-59), and the rest of cfg.jobHidden (D-86). */
export const hiddenPaths = (cfg) => [...(cfg.gcp?.hidden ?? []), ...(cfg.aws?.hidden ?? []), ...(cfg.jobHidden ?? [])];

/**
 * The whole run under bwrap with hiddenPaths(cfg) emptied: the sandbox limits writes, not reads. A
 * directory gets an empty tmpfs; a file or socket (Docker's, the runner's database) gets /dev/null
 * over it, since /run itself can't go (DNS lives there).
 */
export function hiding(cfg, argv, taskHome) {
  if (cfg.sandbox?.credential_isolation === "permissions") return argv;
  const real = homedir();
  // With the task's own home (D-87) the user's home is gone, so only what lies outside it is hidden.
  const paths = hiddenPaths(cfg).filter((d) => existsSync(d) && !(taskHome && (d === real || d.startsWith(`${real}/`))));
  const hide = paths.flatMap((d) => (statSync(d).isDirectory() ? ["--tmpfs", d] : ["--ro-bind", "/dev/null", d]));
  if (!taskHome) return paths.length ? ["bwrap", "--dev-bind", "/", "/", ...hide, "--die-with-parent", "--", ...argv] : argv;
  const rw = taskHome.binds.filter((d) => existsSync(d)).flatMap((d) => ["--bind", d, d]);
  const ro = taskHome.readOnly.filter((d) => existsSync(d)).flatMap((d) => ["--ro-bind", d, d]);
  // A /tmp of its own, but the devshell's TMPDIR (/tmp/nix-shell.…) is made before bwrap starts and
  // only known then: sh binds it back in place of the marker (unless it is /tmp itself).
  return ["sh", "-c", TMPDIR_BACK, "sh", "--dev-bind", "/", "/", ...hide, "--bind", taskHome.home, real, ...rw, ...ro, "--tmpfs", "/tmp", TMPDIR_MARK, "--die-with-parent", "--", ...argv];
}

const TMPDIR_MARK = "--pennyworth-tmpdir";
const TMPDIR_BACK = `t="\${TMPDIR:-/tmp}"; n=$#; while [ $n -gt 0 ]; do a="$1"; shift; n=$((n - 1)); if [ "$a" = "${TMPDIR_MARK}" ]; then [ "$t" != /tmp ] && set -- "$@" --bind "$t" "$t"; else set -- "$@" "$a"; fi; done; exec bwrap "$@"`;

/**
 * Command line for one engine run. Codex sandboxes its own tool calls; opencode and Claude Code run
 * inside `codex sandbox`. `gcp` and `aws` are the job's gcloud and AWS sessions (src/gcp.mjs, src/aws.mjs),
 * for engines that observe.
 */
export function buildCommand({ cfg, engine, worktree, sessionId, lastMessageFile, gcp, aws, taskHome }) {
  const built = engineCommand({ cfg, engine, worktree, sessionId, lastMessageFile, gcp: observes(engine.kind) && !cfg.localCad ? gcp : undefined, aws: observes(engine.kind) && !cfg.localCad ? aws : undefined });
  return { ...built, argv: hiding(cfg, built.argv, taskHome) };
}

function engineCommand({ cfg, engine, worktree, sessionId, lastMessageFile, gcp, aws }) {
  const p = primer(cfg);
  const reads = observes(engine.kind) ? privateReads(cfg) : [];
  const mcpEnv = { ...(p ? { PRIMER_MCP_TOKEN: p.token } : {}), ...Object.fromEntries(reads.map((r) => [r.env, r.token])), ...(gcp?.env ?? {}), ...(aws?.env ?? {}) };
  const gcpRoots = gcp ? [gcp.root] : [];
  if (engine.kind === "codex") {
    const base = sessionId ? ["codex", "exec", "resume", sessionId] : ["codex", "exec"];
    // The workspace holds several clones and isn't a git repository itself (D-41).
    const args = [...base, "--json", "--skip-git-repo-check", "-o", lastMessageFile, ...sandboxConfig(cfg, worktree, gcpRoots)];
    // A login shell (`bash -lc`) reruns NixOS's /etc/profile, which resets PATH: `pennyworth` and the
    // devshell's tools were "command not found" in every Codex job (PEN-4506).
    args.push("-c", "allow_login_shell=false");
    if (p) {
      args.push(
        "-c", `mcp_servers.primer.url=${JSON.stringify(p.url)}`,
        "-c", 'mcp_servers.primer.bearer_token_env_var="PRIMER_MCP_TOKEN"',
        "-c", 'mcp_servers.primer.default_tools_approval_mode="approve"',
      );
    }
    for (const r of reads) {
      args.push(
        "-c", `mcp_servers.${r.name}.url=${JSON.stringify(r.url)}`,
        "-c", `mcp_servers.${r.name}.bearer_token_env_var="${r.env}"`,
        "-c", `mcp_servers.${r.name}.default_tools_approval_mode="approve"`,
      );
      if (r.toolTimeout) args.push("-c", `mcp_servers.${r.name}.tool_timeout_sec=${r.toolTimeout}`);
    }
    if (engine.model) args.push("-m", engine.model);
    if (engine.effort) args.push("-c", `model_reasoning_effort="${engine.effort}"`);
    args.push("-");
    return { argv: args, env: mcpEnv };
  }
  if (engine.kind === "openrouter") {
    const key = readFileSync(cfg.openrouterKeyFile, "utf8").trim();
    const opencode = ["opencode", "run", "--format", "json", "--model", `openrouter/${engine.model}`];
    if (sessionId) opencode.push("--session", sessionId);
    // OS-level confinement for opencode's tools: Codex's sandbox around the whole process.
    const stateRoots = OPENCODE_STATE.map(expand);
    return {
      argv: codexSandbox(cfg, worktree, stateRoots, opencode),
      env: {
        ...mcpEnv,
        OPENROUTER_API_KEY: key,
        // Non-interactive: opencode must not stop to ask for permission, because an unanswered prompt
        // is auto-rejected and ends the run. Reading outside the worktree (reference repos) is
        // fine: the codex sandbox around opencode still limits writes to the worktree. Its default asks
        // before reading `.env` files, which repositories track too (PEN-2421).
        OPENCODE_CONFIG_CONTENT: JSON.stringify({
          permission: { read: "allow", edit: "allow", bash: "allow", webfetch: "allow", external_directory: "allow", doom_loop: "allow" },
          autoupdate: false,
          share: "disabled",
          ...(p ? { mcp: { primer: { type: "remote", url: p.url, headers: { Authorization: "Bearer {env:PRIMER_MCP_TOKEN}" }, oauth: false, enabled: true } } } : {}),
        }),
      },
      promptAsArg: true,
    };
  }
  if (engine.kind === "claude") {
    const auth = cfg.claudeAuth ?? "token";
    if (!["token", "login"].includes(auth)) throw new Error("Claude auth must be token or login");
    if (auth === "token" && !existsSync(cfg.claudeTokenFile)) throw new Error(`Claude Code isn't set up for the runner: run \`claude setup-token\` and save the token to \`${cfg.claudeTokenFile}\` (0600).`);
    if (auth === "login" && !existsSync(join(cfg.claudeConfigDir, ".credentials.json"))) throw new Error("Sign in to Claude in the runner-owned config directory before using login authentication.");
    const token = auth === "token" ? readFileSync(cfg.claudeTokenFile, "utf8").trim() : undefined;
    mkdirSync(cfg.claudeConfigHost ?? cfg.claudeConfigDir, { recursive: true, mode: 0o700 });
    // Headless, no prompts (the codex sandbox is the write boundary), and nothing from your own
    // Claude setup: a runner-owned config dir, no settings files (yours or the repo's: no hooks),
    // no MCP servers but the read-only endpoints (Primer; Grafana, Slack, Glean, ClickHouse, Cloudflare, Jira, Buildkite, Ashby), and no claude.ai connectors.
    const mcpServers = {
      ...(p ? { primer: { type: "http", url: p.url, headers: { Authorization: "Bearer ${PRIMER_MCP_TOKEN}" } } } : {}),
      ...Object.fromEntries(reads.map((r) => [r.name, { type: "http", url: r.url, headers: { Authorization: `Bearer \${${r.env}}` } }])),
    };
    const claude = [
      // Streamed input, so the user's comments can reach a run in progress; each one is echoed back
      // once taken in (--replay-user-messages), which tells runAgent when the conversation is done.
      "claude", "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--replay-user-messages",
      "--permission-mode", "bypassPermissions",
      "--setting-sources", "",
      "--strict-mcp-config", "--mcp-config", JSON.stringify({ mcpServers }),
      "--tools", CLAUDE_TOOLS,
    ];
    if (engine.model) claude.push("--model", engine.model);
    if (engine.effort) claude.push("--effort", engine.effort === "minimal" ? "low" : engine.effort);
    if (sessionId) claude.push("--resume", sessionId);
    return {
      argv: codexSandbox(cfg, worktree, [cfg.claudeConfigDir, ...gcpRoots], claude),
      env: {
        ...mcpEnv,
        ...(token ? { CLAUDE_CODE_OAUTH_TOKEN: token } : {}),
        CLAUDE_CONFIG_DIR: cfg.claudeConfigDir,
        ENABLE_CLAUDEAI_MCP_SERVERS: "false",
        DISABLE_AUTOUPDATER: "1",
      },
      streamInput: true,
    };
  }
  throw new Error(`unsupported engine ${engine.kind}`);
}

/** One message for Claude Code's streamed input. */
const userMessage = (text) => `${JSON.stringify({ type: "user", message: { role: "user", content: text } })}\n`;

/**
 * Run the agent; resolves with { code, sessionId, lastMessage, timedOut, cancelled }. For an engine with
 * streamed input (Claude Code), `channel.send(text)` gives the running session another message from the
 * user (docs/design/conversational-engineers.md, stage 4) and returns false once the run is over.
 * `onProgress({ said, saidAt, plan })` gets the agent's latest words and task list as they change.
 * The agent's environment: no SSH agent (fetch only via the runner), read-only gh first on PATH,
 * and a git ssh wrapper that refuses pushes.
 */
export async function runAgent({ cfg: given, engine, shells, worktree, prompt, sessionId, logPath, signal, env: jobEnv = {}, gcp, aws, channel, onProgress }) {
  // The task's own home (D-87), wherever bwrap is the sandbox: the job sees it in place of the user's.
  const own = given.stateDir && given.sandbox?.credential_isolation !== "permissions" ? prepareHome(given, worktree) : undefined;
  const login = given.claudeAuth === "login"; // a sign-in shared by every task stays in the runner's folder
  const cfg = own && !login ? { ...given, claudeConfigDir: own.claudeConfigDir, claudeConfigHost: outside(own.home, own.claudeConfigDir) } : given;
  let taskHome;
  if (own) {
    // Shared build caches hold what other tasks fetched, private Go modules among them: not for a job
    // that must read nothing private (the maintainer, D-88), whose caches start empty in its home.
    const caches = cfg.publicOnly ? [] : (cfg.sandbox?.extra_writable_roots ?? []).map(expand);
    for (const c of caches) mkdirSync(c, { recursive: true });
    taskHome = {
      home: own.home,
      binds: [worktree, ...caches, gcp?.root, aws?.root, ...(login ? [cfg.claudeConfigDir] : [])].filter(Boolean),
      readOnly: [cfg.ghWrapperDir, ...(cfg.localCad ? ["scripts/cad", "services/runner/cad", "data/cad"].map((d) => join(REPO_ROOT, d)) : []), ...(cfg.sandbox?.home_readonly ?? ["~/.config/pnpm"]).map(expand)].filter(Boolean),
    };
    if (engine.kind === "codex") bringCodexSession(own.home, sessionId);
  }
  // opencode's folders, where this job will see them (PEN-6890: ~/.cache/opencode was made in the
  // task's home while the job sees the real, bound-in ~/.cache, and opencode never started).
  if (engine.kind === "openrouter") for (const d of OPENCODE_STATE.map(expand)) mkdirSync(hostPath(d, taskHome), { recursive: true, mode: 0o700 });
  // In the workspace, which the job sees at the same path; a copy stays next to the log, as before.
  const lastMessageFile = own ? join(worktree, ".pennyworth", "last-message.md") : `${logPath}.last.md`;
  if (own) {
    mkdirSync(dirname(lastMessageFile), { recursive: true });
    rmSync(lastMessageFile, { force: true });
  }
  const stopCodexAuth = own && engine.kind === "codex" ? syncCodexAuth(own.home) : () => {};
  const { argv, env, promptAsArg, streamInput } = buildCommand({ cfg, engine, worktree, sessionId, lastMessageFile, gcp, aws, taskHome });
  const full = inDevshells(cfg.devshells.flake, shells, promptAsArg ? [...argv, prompt] : argv);
  const agentEnv = {
    ...process.env,
    ...env,
    PATH: `${cfg.ghWrapperDir}:${process.env.PATH}`,
    GIT_SSH_COMMAND: join(cfg.ghWrapperDir, "git-ssh-no-push"),
    GIT_TERMINAL_PROMPT: "0",
    PENNYWORTH_TASK_WORKTREE: worktree,
    // The agent commits unsigned (it has no SSH agent to sign with); the runner signs its commits
    // after the run (D-41).
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "commit.gpgsign",
    GIT_CONFIG_VALUE_0: "false",
    GIT_CONFIG_KEY_1: "tag.gpgsign",
    GIT_CONFIG_VALUE_1: "false",
    ...jobEnv,
  };
  delete agentEnv.SSH_AUTH_SOCK;
  if (cfg.primerEnabled === false) delete agentEnv.PRIMER_MCP_TOKEN;
  if (cfg.localCad) {
    for (const key of ["PRIMER_MCP_TOKEN", ...PRIVATE_READS.map((r) => r.env)]) delete agentEnv[key];
    for (const key of Object.keys(agentEnv)) if (/^(AWS_|CLOUDSDK_)/.test(key) || key === "GOOGLE_APPLICATION_CREDENTIALS") delete agentEnv[key];
  }
  // Never a prompt on the user's desktop: without credentials, git over https and ssh would fall back
  // to the session's askpass dialog (seahorse) and pop it up for every private Go module or repo.
  delete agentEnv.SSH_ASKPASS;
  agentEnv.SSH_ASKPASS_REQUIRE = "never";
  agentEnv.GIT_ASKPASS = "false";
  if (engine.kind === "claude" && cfg.claudeAuth === "login") delete agentEnv.CLAUDE_CODE_OAUTH_TOKEN;
  if (engine.kind === "claude") delete agentEnv.ANTHROPIC_API_KEY; // the subscription token, never an API key

  if (engine.kind === "codex" && cfg.sandbox?.credential_isolation === "permissions") {
    await checkCodexPermissions({ cfg, worktree, stateRoots: gcp ? [gcp.root] : [], shells, env: agentEnv });
  }
  if (signal?.aborted) return { code: null, sessionId, lastMessage: "", timedOut: false, cancelled: true };

  return new Promise((resolve) => {
    const log = createWriteStream(logPath, { flags: "a" });
    log.write(`# ${new Date().toISOString()} ${engine.kind}${engine.model ? ` (${engine.model})` : ""} in ${worktree}\n# shells: ${shells.join(", ")}\n`);
    const child = spawn(full[0], full.slice(1), { cwd: worktree, env: agentEnv, detached: true, stdio: ["pipe", "pipe", "pipe"] });
    let found = sessionId;
    let finalText = "";
    // How much context the session carries now (Claude Code: the last request's input), so a session
    // that has grown too long can start afresh next turn.
    let context = 0;
    // Streamed input: the session ends once every message sent has been taken in and answered. A
    // message that arrives as a turn ends gets a turn of its own; its answer joins the reply.
    let sent = 0;
    let taken = 0;
    const answers = [];
    let lingering;
    const finish = () => {
      clearTimeout(lingering);
      if (!child.stdin.writableEnded) child.stdin.end();
    };
    let buffer = "";
    const progress = progressTracker();
    const onLine = (line) => {
      try {
        const e = JSON.parse(line);
        if (progress.take(e)) onProgress?.(progress.current());
        if (e.type === "thread.started" && e.thread_id) found = e.thread_id; // codex
        if (e.sessionID && !found) found = e.sessionID; // opencode
        if (e.type === "text" && e.part?.text) finalText = e.part.text; // opencode: keep last text part
        if (e.type === "system" && e.subtype === "init" && e.session_id && !found) found = e.session_id; // claude
        if (streamInput && e.type === "user" && e.isReplay) taken++;
        if (e.type === "result" && e.usage) {
          const last = Array.isArray(e.usage.iterations) && e.usage.iterations.length ? e.usage.iterations.at(-1) : undefined;
          if (last) context = (last.input_tokens ?? 0) + (last.cache_read_input_tokens ?? 0) + (last.cache_creation_input_tokens ?? 0);
        }
        if (e.type === "result" && typeof e.result === "string") {
          // claude: the answer of a turn
          answers.push(e.result);
          finalText = answers.filter((a) => a.trim() && a.trim() !== "NO_REPLY").join("\n\n") || e.result;
          if (streamInput) {
            clearTimeout(lingering);
            if (taken >= sent) finish();
            else lingering = setTimeout(finish, 120_000); // a message it never took in: don't wait forever
          }
        }
      } catch {
        /* non-JSON output */
      }
    };
    child.stdout.on("data", (d) => {
      log.write(d);
      buffer += d.toString();
      let i;
      while ((i = buffer.indexOf("\n")) >= 0) {
        onLine(buffer.slice(0, i));
        buffer = buffer.slice(i + 1);
      }
    });
    child.stderr.on("data", (d) => log.write(d));
    child.on("error", (err) => log.write(`Engine could not start: ${err.message}\n`));
    child.stdin.on("error", () => {}); // a message sent as the process exits
    if (streamInput) {
      child.stdin.write(userMessage(prompt));
      sent = 1;
      if (channel) {
        channel.send = (text) => {
          if (child.stdin.writableEnded || child.exitCode !== null) return false;
          child.stdin.write(userMessage(text));
          sent++;
          return true;
        };
      }
    } else if (!promptAsArg) child.stdin.end(prompt);
    else child.stdin.end();

    let timedOut = false;
    let cancelled = false;
    const kill = () => {
      try {
        process.kill(-child.pid, "SIGTERM");
        setTimeout(() => {
          try {
            process.kill(-child.pid, "SIGKILL");
          } catch {}
        }, 10_000).unref();
      } catch {}
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, (cfg.timeout_minutes ?? 60) * 60_000);
    signal?.addEventListener("abort", () => {
      cancelled = true;
      kill();
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      clearTimeout(lingering);
      if (channel) channel.send = () => false;
      log.end();
      stopCodexAuth();
      let lastMessage = existsSync(lastMessageFile) ? readFileSync(lastMessageFile, "utf8").trim() : finalText.trim();
      if (!lastMessage && engine.kind !== "codex") lastMessage = finalText.trim();
      if (lastMessage) writeFileSync(`${logPath}.last.md`, lastMessage);
      resolve({ code, sessionId: found, lastMessage, timedOut, cancelled, context });
    });
  });
}
