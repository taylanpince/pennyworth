import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";

const SystemSchema = z.object({
  timezone: z.string().default("UTC"),
  paperclip: z.object({ company_id: z.string().uuid() }),
  /** Slack hosts → the ID the desktop app opens them with, so the board's Slack links open the app. */
  slack: z.object({ teams: z.record(z.string().regex(/^[a-z0-9.-]+\.slack\.com$/), z.string().regex(/^[TE][A-Z0-9]+$/)).default({}) }).default({ teams: {} }),
});

export interface Config {
  paperclipUrl: string;
  companyId: string;
  boardKey: string;
  timezone: string;
  /** Slack host → workspace or organization ID (E… on Enterprise Grid), for slack:// links. */
  slackTeams: Record<string, string>;
  dbPath: string;
  port: number;
  /** Host headers the board answers to (DNS-rebinding guard), e.g. localhost:3120. */
  allowedHosts: string[];
  staticDir: string;
  logLevel: string;
  /**
   * The second listener for phones on the home network (off unless BOARD_LAN_CLIENTS is set):
   * paired devices only, from these client networks, under these host names.
   */
  lan?: { port: number; hosts: string[]; clients: string[]; url: string };
  /**
   * The listener for the tasks bridge and the runner (D-25), with a bearer token: off unless the
   * token file exists.
   */
  internal?: { port: number; hosts: string[]; token: string };
  /** google-workspace-mcp's sign-in endpoints (D-36): off unless the token file exists. */
  google?: { url: string; token: string };
  /** telegram-mcp's sign-in endpoints (D-37): off unless the token file exists. */
  telegram?: { url: string; token: string };
  whatsapp?: { url: string; token: string };
  slackAuth?: { url: string; token: string };
  /** glean-mcp's sign-in endpoints (D-38): off unless the token file exists. */
  glean?: { url: string; token: string };
  /** grafana-mcp's sign-in endpoints: off unless the token file exists. */
  grafana?: { url: string; token: string };
  /** clickhouse-mcp's sign-in endpoints (D-57): off unless the token file exists. */
  clickhouse?: { url: string; token: string };
  /** cloudflare-mcp's sign-in endpoints (D-64): off unless the token file exists. */
  cloudflare?: { url: string; token: string };
  /** buildkite-mcp's sign-in endpoints (D-82): off unless the token file exists. */
  buildkite?: { url: string; token: string };
  /** ashby-mcp's sign-in endpoints (D-103): off unless the token file exists. */
  ashby?: { url: string; token: string };
  /** incidentio-mcp's sign-in endpoints (D-109): off unless the token file exists. */
  incidentio?: { url: string; token: string };
  /** jira-mcp's sign-in endpoints (D-69): off unless the token file exists. */
  jira?: { url: string; token: string };
  /** primer-mcp's sign-in endpoints (D-66): off unless the token file exists. */
  primer?: { url: string; token: string };
  /** calendar-mcp (D-90): its check on the internal API and its sign-in state; off unless the gate token file exists. */
  calendar?: { url: string; token: string };
  /** The off-machine backup's status file (D-58), written by scripts/backup.sh --offsite. */
  backupStatus: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const system = SystemSchema.parse(parseYaml(readFileSync(env.BOARD_SYSTEM_CONFIG ?? "/config/system.yaml", "utf8")));
  const port = Number(env.BOARD_PORT ?? 3120);
  const hosts = (env.BOARD_ALLOWED_HOSTS ?? `localhost:${port},127.0.0.1:${port}`).split(",").map((h) => h.trim().toLowerCase()).filter(Boolean);
  return {
    paperclipUrl: env.PAPERCLIP_URL ?? "http://paperclip:3100",
    companyId: system.paperclip.company_id,
    boardKey: readFileSync(env.BOARD_KEY_FILE ?? "/run/secrets/paperclip_board_key", "utf8").trim(),
    timezone: system.timezone,
    slackTeams: system.slack.teams,
    dbPath: env.BOARD_DB ?? "/data/board/board.sqlite",
    port,
    allowedHosts: hosts,
    staticDir: env.BOARD_STATIC_DIR ?? new URL("../web", import.meta.url).pathname,
    logLevel: env.LOG_LEVEL ?? "info",
    lan: lanConfig(env),
    internal: internalConfig(env),
    google: googleConfig(env),
    slackAuth: existsSync(env.SLACK_AUTH_TOKEN_FILE ?? "/run/secrets/slack_auth_token") ? { url: env.SLACK_URL ?? "http://slack-mcp:8082", token: readFileSync(env.SLACK_AUTH_TOKEN_FILE ?? "/run/secrets/slack_auth_token", "utf8").trim() } : undefined,
    telegram: telegramConfig(env),
    whatsapp: existsSync(env.WHATSAPP_AUTH_TOKEN_FILE ?? "/run/secrets/whatsapp_auth_token") ? { url: env.WHATSAPP_URL ?? "http://whatsapp-mcp:8089", token: readFileSync(env.WHATSAPP_AUTH_TOKEN_FILE ?? "/run/secrets/whatsapp_auth_token", "utf8").trim() } : undefined,
    glean: gleanConfig(env),
    grafana: grafanaConfig(env),
    clickhouse: clickhouseConfig(env),
    cloudflare: cloudflareConfig(env),
    buildkite: buildkiteConfig(env),
    ashby: ashbyConfig(env),
    incidentio: incidentioConfig(env),
    jira: jiraConfig(env),
    primer: primerConfig(env),
    calendar: calendarConfig(env),
    backupStatus: env.BOARD_BACKUP_STATUS ?? join(dirname(env.BOARD_DB ?? "/data/board/board.sqlite"), "backup.json"),
  };
}

function googleConfig(env: NodeJS.ProcessEnv): Config["google"] {
  const file = env.GOOGLE_AUTH_TOKEN_FILE ?? "/run/secrets/google_auth_token";
  if (!existsSync(file)) return undefined;
  return { url: (env.GOOGLE_WORKSPACE_URL ?? "http://google-workspace-mcp:8081").replace(/\/+$/, ""), token: readFileSync(file, "utf8").trim() };
}

function telegramConfig(env: NodeJS.ProcessEnv): Config["telegram"] {
  const file = env.TELEGRAM_AUTH_TOKEN_FILE ?? "/run/secrets/telegram_auth_token";
  if (!existsSync(file)) return undefined;
  return { url: (env.TELEGRAM_SERVICE_URL ?? "http://telegram-mcp:8083").replace(/\/+$/, ""), token: readFileSync(file, "utf8").trim() };
}

function gleanConfig(env: NodeJS.ProcessEnv): Config["glean"] {
  const file = env.GLEAN_AUTH_TOKEN_FILE ?? "/run/secrets/glean_auth_token";
  if (!existsSync(file)) return undefined;
  return { url: (env.GLEAN_SERVICE_URL ?? "http://glean-mcp:8085").replace(/\/+$/, ""), token: readFileSync(file, "utf8").trim() };
}

function grafanaConfig(env: NodeJS.ProcessEnv): Config["grafana"] {
  const file = env.GRAFANA_AUTH_TOKEN_FILE ?? "/run/secrets/grafana_auth_token";
  if (!existsSync(file)) return undefined;
  return { url: (env.GRAFANA_SERVICE_URL ?? "http://grafana-mcp:8087").replace(/\/+$/, ""), token: readFileSync(file, "utf8").trim() };
}

function clickhouseConfig(env: NodeJS.ProcessEnv): Config["clickhouse"] {
  const file = env.CLICKHOUSE_AUTH_TOKEN_FILE ?? "/run/secrets/clickhouse_auth_token";
  if (!existsSync(file)) return undefined;
  return { url: (env.CLICKHOUSE_SERVICE_URL ?? "http://clickhouse-mcp:8088").replace(/\/+$/, ""), token: readFileSync(file, "utf8").trim() };
}

function buildkiteConfig(env: NodeJS.ProcessEnv): Config["buildkite"] {
  const file = env.BUILDKITE_AUTH_TOKEN_FILE ?? "/run/secrets/buildkite_auth_token";
  if (!existsSync(file)) return undefined;
  return { url: (env.BUILDKITE_SERVICE_URL ?? "http://buildkite-mcp:8093").replace(/\/+$/, ""), token: readFileSync(file, "utf8").trim() };
}

function incidentioConfig(env: NodeJS.ProcessEnv): Config["incidentio"] {
  const file = env.INCIDENTIO_AUTH_TOKEN_FILE ?? "/run/secrets/incidentio_auth_token";
  if (!existsSync(file)) return undefined;
  return { url: (env.INCIDENTIO_SERVICE_URL ?? "http://incidentio-mcp:8096").replace(/\/+$/, ""), token: readFileSync(file, "utf8").trim() };
}

function ashbyConfig(env: NodeJS.ProcessEnv): Config["ashby"] {
  const file = env.ASHBY_AUTH_TOKEN_FILE ?? "/run/secrets/ashby_auth_token";
  if (!existsSync(file)) return undefined;
  return { url: (env.ASHBY_SERVICE_URL ?? "http://ashby-mcp:8095").replace(/\/+$/, ""), token: readFileSync(file, "utf8").trim() };
}

function cloudflareConfig(env: NodeJS.ProcessEnv): Config["cloudflare"] {
  const file = env.CLOUDFLARE_AUTH_TOKEN_FILE ?? "/run/secrets/cloudflare_auth_token";
  if (!existsSync(file)) return undefined;
  return { url: (env.CLOUDFLARE_SERVICE_URL ?? "http://cloudflare-mcp:8091").replace(/\/+$/, ""), token: readFileSync(file, "utf8").trim() };
}

function jiraConfig(env: NodeJS.ProcessEnv): Config["jira"] {
  const file = env.JIRA_AUTH_TOKEN_FILE ?? "/run/secrets/jira_auth_token";
  if (!existsSync(file)) return undefined;
  return { url: (env.JIRA_SERVICE_URL ?? "http://jira-mcp:8092").replace(/\/+$/, ""), token: readFileSync(file, "utf8").trim() };
}

function primerConfig(env: NodeJS.ProcessEnv): Config["primer"] {
  const file = env.PRIMER_AUTH_TOKEN_FILE ?? "/run/secrets/primer_auth_token";
  if (!existsSync(file)) return undefined;
  return { url: (env.PRIMER_SERVICE_URL ?? "http://primer-mcp:8084").replace(/\/+$/, ""), token: readFileSync(file, "utf8").trim() };
}

function calendarConfig(env: NodeJS.ProcessEnv): Config["calendar"] {
  const file = env.CALENDAR_GATE_TOKEN_FILE ?? "/run/secrets/calendar_gate_token";
  if (!existsSync(file)) return undefined;
  const token = readFileSync(file, "utf8").trim();
  if (token.length < 32) throw new Error(`${file}: token too short`);
  return { url: (env.CALENDAR_MCP_URL ?? "http://calendar-mcp:8094").replace(/\/+$/, ""), token };
}

function internalConfig(env: NodeJS.ProcessEnv): Config["internal"] {
  const file = env.BOARD_INTERNAL_TOKEN_FILE ?? "/run/secrets/board_internal_token";
  if (!existsSync(file)) return undefined;
  const token = readFileSync(file, "utf8").trim();
  if (token.length < 32) throw new Error(`${file}: token too short`);
  const port = Number(env.BOARD_INTERNAL_PORT ?? 3122);
  const hosts = (env.BOARD_INTERNAL_HOSTS ?? `board:${port},localhost:${port},127.0.0.1:${port}`).split(",").map((h) => h.trim().toLowerCase()).filter(Boolean);
  return { port, hosts, token };
}

export function lanConfig(env: NodeJS.ProcessEnv): Config["lan"] {
  const clients = (env.BOARD_LAN_CLIENTS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  if (!clients.length) return undefined;
  for (const c of clients) if (!parseCidr(c)) throw new Error(`BOARD_LAN_CLIENTS: not an IPv4 CIDR: ${c}`);
  const hosts = (env.BOARD_LAN_HOSTS ?? "pennyworth.local").split(",").map((h) => h.trim().toLowerCase()).filter(Boolean);
  return { port: Number(env.BOARD_LAN_PORT ?? 3121), hosts, clients, url: (env.BOARD_LAN_URL || `http://${hosts[0]}`).replace(/\/+$/, "") };
}

/** "192.168.7.0/24" → network and mask as 32-bit numbers. */
export function parseCidr(cidr: string): { net: number; mask: number } | undefined {
  const m = /^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/.exec(cidr.trim());
  const ip = m ? ipv4(m[1]!) : undefined;
  const bits = m ? Number(m[2]) : NaN;
  if (ip === undefined || !(bits >= 0 && bits <= 32)) return undefined;
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return { net: (ip & mask) >>> 0, mask };
}

export function ipv4(addr: string): number | undefined {
  const parts = addr.replace(/^::ffff:/, "").split(".");
  if (parts.length !== 4 || parts.some((p) => !/^\d{1,3}$/.test(p) || Number(p) > 255)) return undefined;
  return parts.reduce((n, p) => ((n << 8) | Number(p)) >>> 0, 0);
}

export function inNetworks(addr: string | undefined, cidrs: string[]): boolean {
  const ip = addr ? ipv4(addr) : undefined;
  if (ip === undefined) return false;
  return cidrs.some((c) => {
    const n = parseCidr(c);
    return !!n && ((ip & n.mask) >>> 0) === n.net;
  });
}
