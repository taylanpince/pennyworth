import { SlackAuth } from "./slack.js";
import pino from "pino";
import { WhatsAppAuth } from "./whatsapp.js";
import { createApp } from "./app.js";
import { loadConfig } from "./config.js";
import { BuildkiteAuth, ClickHouseAuth, CloudflareAuth, GleanAuth, GrafanaAuth, JiraAuth, PrimerAuth } from "./mcpauth.js";
import { GoogleAuth } from "./google.js";
import { Paperclip } from "./paperclip.js";
import { startStatsSync } from "./statssync.js";
import { TelegramAuth } from "./telegram.js";
import { weekdayOf } from "./recurrence.js";
import { Store, localDate } from "./store.js";

const cfg = loadConfig();
const log = pino({ level: cfg.logLevel, redact: { paths: ["authorization", "*.authorization", "key", "*.key"], censor: "[redacted]" }, base: { svc: "board" } });
const store = new Store(cfg.dbPath);
const paperclip = new Paperclip(cfg.paperclipUrl, cfg.companyId, cfg.boardKey);

/** Every minute: Tomorrow → Today at the start of a workday (D-28), then any scheduled moves that are due (D-25), on top. */
function rollover() {
  try {
    const today = localDate(cfg.timezone);
    const moved = store.rollover(today, cfg.workdays.includes(weekdayOf(today)));
    if (moved) log.info({ moved }, "rollover: Tomorrow → Today");
    const scheduled = store.applySchedules(today);
    if (scheduled.length) log.info({ moved: scheduled.length }, "scheduled moves applied");
  } catch (err) {
    log.error({ err: String(err) }, "rollover failed");
  }
}
rollover();
setInterval(rollover, 60_000).unref();

// Stats (D-62): Paperclip's agent runs every 5 minutes and task facts hourly, into board.sqlite.
const stopStats = process.env.BOARD_STATS_SYNC === "off" ? () => {} : startStatsSync({ pc: paperclip, stats: store.stats, log });

const google = cfg.google && new GoogleAuth(cfg.google.url, cfg.google.token, log);
const slackAuth = cfg.slackAuth && new SlackAuth(cfg.slackAuth.url, cfg.slackAuth.token);
const whatsapp = cfg.whatsapp && new WhatsAppAuth(cfg.whatsapp.url, cfg.whatsapp.token);
const telegram = cfg.telegram && new TelegramAuth(cfg.telegram.url, cfg.telegram.token, log);
const glean = cfg.glean && new GleanAuth(cfg.glean.url, cfg.glean.token, log);
const grafana = cfg.grafana && new GrafanaAuth(cfg.grafana.url, cfg.grafana.token, log);
const clickhouse = cfg.clickhouse && new ClickHouseAuth(cfg.clickhouse.url, cfg.clickhouse.token, log);
const cloudflare = cfg.cloudflare && new CloudflareAuth(cfg.cloudflare.url, cfg.cloudflare.token, log);
const buildkite = cfg.buildkite && new BuildkiteAuth(cfg.buildkite.url, cfg.buildkite.token, log);
const jira = cfg.jira && new JiraAuth(cfg.jira.url, cfg.jira.token, log);
const primer = cfg.primer && new PrimerAuth(cfg.primer.url, cfg.primer.token, log);
const common = { paperclip, store, log, staticDir: cfg.staticDir, timezone: cfg.timezone, workdays: cfg.workdays, slackTeams: cfg.slackTeams, lan: cfg.lan, activity: {}, google, slackAuth, whatsapp, telegram, glean, grafana, clickhouse, cloudflare, buildkite, jira, primer, calendar: cfg.calendar, backupStatus: cfg.backupStatus };
const server = createApp({ ...common, allowedHosts: cfg.allowedHosts, mode: "local" });
server.listen(cfg.port, "0.0.0.0", () => log.info({ port: cfg.port, hosts: cfg.allowedHosts }, "board listening"));
// Phones on the home network (D-23): a separate port, paired devices only.
const lan = cfg.lan && createApp({ ...common, allowedHosts: cfg.lan.hosts, mode: "lan" });
if (lan && cfg.lan) lan.listen(cfg.lan.port, "0.0.0.0", () => log.info({ port: cfg.lan!.port, hosts: cfg.lan!.hosts, clients: cfg.lan!.clients }, "LAN board listening"));

// The tasks bridge and the runner (D-25): bearer token, /internal/ only. Not published beyond loopback.
const internal = cfg.internal && createApp({ ...common, allowedHosts: cfg.internal.hosts, mode: "internal", internalToken: cfg.internal.token });
if (internal && cfg.internal) internal.listen(cfg.internal.port, "0.0.0.0", () => log.info({ port: cfg.internal!.port }, "internal API listening"));

for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.on(sig, () => {
    stopStats();
    server.close();
    lan?.close();
    internal?.close();
    store.close();
    process.exit(0);
  });
}
