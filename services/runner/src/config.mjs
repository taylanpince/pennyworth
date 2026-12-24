import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

const expand = (p) => (typeof p === "string" && p.startsWith("~/") ? join(homedir(), p.slice(2)) : p);

function loadEnv(path) {
  if (!existsSync(path)) return {};
  return Object.fromEntries(
    readFileSync(path, "utf8")
      .split("\n")
      .map((l) => /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(l))
      .filter(Boolean)
      .map((m) => [m[1], m[2].replace(/^["']|["']$/g, "")]),
  );
}

/** bwrap doesn't exist on macOS, so a Mac runs the single Codex permissions sandbox unless told otherwise. */
export function credentialIsolation(sandbox, platform = process.platform) {
  const mode = sandbox?.credential_isolation ?? (platform === "darwin" ? "permissions" : "bwrap");
  if (!["bwrap", "permissions"].includes(mode)) throw new Error("sandbox.credential_isolation must be bwrap or permissions");
  if (mode === "bwrap" && platform === "darwin") throw new Error("sandbox.credential_isolation: bwrap is not available on macOS; use permissions");
  return mode;
}

/** The TPM's device files: hidden from jobs when Roles Anywhere signs with a key inside it (D-104). */
export const TPM_DEVICES = ["/dev/tpmrm0", "/dev/tpm0"];

const ARN = {
  trust_anchor_arn: /^arn:aws[\w-]*:rolesanywhere:[a-z0-9-]+:\d{12}:trust-anchor\/[\w-]+$/,
  profile_arn: /^arn:aws[\w-]*:rolesanywhere:[a-z0-9-]+:\d{12}:profile\/[\w-]+$/,
  role_arn: /^arn:aws[\w-]*:iam::\d{12}:role\/[\w+=,.@/-]+$/,
};

/** aws.roles_anywhere (D-104): the hub's trust anchor, profile and role, and atlas's certificate and TPM key. */
function rolesAnywhere(aws, awsHome) {
  const r = aws.roles_anywhere ?? {};
  for (const [key, pattern] of Object.entries(ARN)) if (!pattern.test(r[key] ?? "")) throw new Error(`aws.roles_anywhere.${key} must be an ARN like ${pattern.source.replace(/\\/g, "")}`);
  const region = r.region ?? r.trust_anchor_arn.split(":")[3];
  if (r.trust_anchor_arn.split(":")[3] !== region || r.profile_arn.split(":")[3] !== region) throw new Error("aws.roles_anywhere: the trust anchor and profile must be in its region");
  const dir = join(awsHome, "roles-anywhere");
  return {
    region,
    trustAnchorArn: r.trust_anchor_arn,
    profileArn: r.profile_arn,
    roleArn: r.role_arn,
    certificate: expand(r.certificate ?? join(dir, "certificate.pem")),
    privateKey: expand(r.private_key ?? join(dir, "key.tss2.pem")),
  };
}

/**
 * gcp.federation (D-105): Pennyworth's read-only service account, reached through Workload Identity
 * Federation from the AWS hub role (D-104), so it needs aws.auth roles-anywhere.
 */
function gcpFederation(gcp, anywhere) {
  if (!anywhere) throw new Error("gcp.auth federation needs aws.auth roles-anywhere: Google trusts the AWS hub role");
  const f = gcp.federation ?? {};
  if (!/^\/\/iam\.googleapis\.com\/projects\/\d+\/locations\/global\/workloadIdentityPools\/[a-z0-9-]+\/providers\/[a-z0-9-]+$/.test(f.audience ?? ""))
    throw new Error("gcp.federation.audience must be the provider's name, //iam.googleapis.com/projects/<number>/locations/global/workloadIdentityPools/<pool>/providers/<provider>");
  if (!/^[a-z][a-z0-9-]{4,28}[a-z0-9]@[a-z][a-z0-9-]{4,28}[a-z0-9]\.iam\.gserviceaccount\.com$/.test(f.service_account ?? ""))
    throw new Error("gcp.federation.service_account must be a service account's email, <name>@<project>.iam.gserviceaccount.com");
  return { audience: f.audience, serviceAccount: f.service_account, rolesAnywhere: anywhere };
}

/** Runner configuration: config/runner.yaml (or the example) plus .env and system.yaml. */
export function loadConfig() {
  const env = { ...loadEnv(process.env.PENNYWORTH_ENV_FILE ?? join(REPO_ROOT, ".env")), ...process.env };
  const configDir = resolve(REPO_ROOT, env.PENNYWORTH_CONFIG_DIR ?? "config");
  const file = existsSync(join(configDir, "runner.yaml")) ? join(configDir, "runner.yaml") : join(REPO_ROOT, "config/runner.example.yaml");
  const cfg = parseYaml(readFileSync(file, "utf8"));
  const system = readFileSync(join(configDir, "system.yaml"), "utf8");
  const companyId = /^\s*company_id:\s*"?([0-9a-f-]{36})"?/m.exec(system)?.[1];
  // self.names in any YAML form (a block list, unquoted or single-quoted names too).
  const selfName = String(parseYaml(system)?.self?.names?.[0] ?? "").trim() || "the user";
  if (!companyId) throw new Error("paperclip.company_id missing in config/system.yaml (run scripts/paperclip-setup.mjs)");
  const secrets = expand(env.PENNYWORTH_SECRETS_DIR ?? "~/.config/pennyworth");
  const gcpCredentials = expand(cfg.gcp?.credentials ?? join(secrets, "gcloud/application_default_credentials.json"));
  const awsHome = expand(cfg.aws?.home ?? join(secrets, "aws"));
  const isolation = credentialIsolation(cfg.sandbox);
  const awsAuth = cfg.aws?.auth ?? "sso";
  if (!["sso", "iam", "roles-anywhere"].includes(awsAuth)) throw new Error("aws.auth must be sso, iam or roles-anywhere");
  if (awsAuth === "iam" && cfg.aws?.accounts?.some((a) => a.write_role)) throw new Error("AWS IAM authentication is read-only; remove write_role");
  // Roles Anywhere (D-104): reads with atlas's TPM-held certificate; write roles, if any, still need Identity Center.
  const anywhere = awsAuth === "roles-anywhere" ? rolesAnywhere(cfg.aws, awsHome) : undefined;
  const gcpAuth = cfg.gcp?.auth ?? "user";
  if (!["user", "federation"].includes(gcpAuth)) throw new Error("gcp.auth must be user or federation");
  const federation = gcpAuth === "federation" ? gcpFederation(cfg.gcp, anywhere) : undefined;
  if (awsAuth !== "sso" && cfg.aws?.accounts?.some((a) => !/^[\w-]+$/.test(a?.name ?? "") || !/^\d{12}$/.test(a?.id ?? "") || !/^[\w+=,.@-]+$/.test(a?.read_role ?? "") || !/^[a-z0-9-]+$/.test(a?.region ?? cfg.aws.region ?? anywhere?.region ?? ""))) {
    throw new Error(`AWS ${awsAuth} accounts require name, a quoted 12-digit id, region and read_role`);
  }
  if (anywhere && cfg.aws?.accounts?.some((a) => a.write_role) && !cfg.aws?.sso_start_url) throw new Error("aws write_role needs sso_start_url: Roles Anywhere gives read roles only");
  if (!["codex", "claude"].includes(cfg.intake?.engine ?? "codex")) throw new Error("intake.engine must be codex or claude");
  return {
    ...cfg,
    sandbox: { ...cfg.sandbox, credential_isolation: isolation },
    file,
    companyId,
    selfName,
    cad: { python: resolve(REPO_ROOT, expand(cfg.cad?.python ?? "scripts/cad/python")) },
    primerEnabled: cfg.primer?.enabled !== false,
    paperclipUrl: env.PAPERCLIP_URL ?? cfg.paperclip_url ?? "http://localhost:3100",
    // For the connection checks on the board's Settings page: the secrets directory, and the ChatGPT
    // sign-in Paperclip's agents run on (in Paperclip's data directory, which the container mounts).
    secretsDir: secrets,
    paperclipCodexAuthFile: join(resolve(REPO_ROOT, expand(env.PENNYWORTH_DATA_DIR ?? "data")), "paperclip/.codex/auth.json"),
    boardKeyFile: join(secrets, "paperclip_board_key"),
    boardTokenFile: join(secrets, "board_internal_token"),
    boardInternalUrl: env.BOARD_INTERNAL_URL ?? cfg.recurring?.board_url ?? "http://127.0.0.1:3122",
    openrouterKeyFile: expand(cfg.engines?.openrouter?.key_file ?? join(secrets, "openrouter_key")),
    claudeAuth: cfg.engines?.claude?.auth ?? "token",
    claudeTokenFile: expand(cfg.engines?.claude?.token_file ?? join(secrets, "claude_oauth_token")),
    // A Claude Code session past this much context starts afresh on the next turn, with the
    // conversation and the workspace (resuming it again re-reads all of it on every call).
    freshSessionTokens: Number(cfg.engines?.claude?.fresh_session_tokens ?? 300_000),
    claudeConfigDir: expand(cfg.engines?.claude?.config_dir ?? join(cfg.state_dir ?? "~/.local/state/pennyworth-runner", "claude")),
    // Primer for every Engineer job, read-only (D-40): primer-mcp's loopback port.
    primerMcpUrl: env.PRIMER_RUNNER_URL ?? cfg.primer?.url ?? "http://127.0.0.1:3123/mcp/read",
    // The runner itself publishes a task's document there (D-44); jobs never get this endpoint.
    primerPublishUrl: env.PRIMER_RUNNER_PUBLISH_URL ?? cfg.primer?.publish_url ?? "http://127.0.0.1:3123/mcp",
    primerPublishTokenFile: join(secrets, "primer_mcp_token"),
    // Jobs hold their own token, which /mcp (publishing) refuses (D-51).
    primerTokenFile: join(secrets, "primer_mcp_read_token"),
    // Grafana and Google Cloud reads for Claude Code and Codex jobs (D-48).
    grafanaMcpUrl: env.GRAFANA_RUNNER_URL ?? cfg.grafana?.url ?? "http://127.0.0.1:3124/mcp",
    grafanaTokenFile: join(secrets, "grafana_mcp_token"),
    // Slack and Glean reads for Claude Code and Codex jobs (D-51): /mcp/read with tokens of their own.
    slackMcpUrl: env.SLACK_RUNNER_URL ?? cfg.slack?.url ?? "http://127.0.0.1:3125/mcp/read",
    slackTokenFile: join(secrets, "slack_mcp_read_token"),
    gleanMcpUrl: env.GLEAN_RUNNER_URL ?? cfg.glean?.url ?? "http://127.0.0.1:3126/mcp/read",
    gleanTokenFile: join(secrets, "glean_mcp_read_token"),
    // ClickHouse reads for Claude Code and Codex jobs (D-57): clickhouse-mcp's loopback port.
    clickhouseMcpUrl: env.CLICKHOUSE_RUNNER_URL ?? cfg.clickhouse?.url ?? "http://127.0.0.1:3127/mcp",
    clickhouseTokenFile: join(secrets, "clickhouse_mcp_token"),
    // Cloudflare reads for Claude Code and Codex jobs (D-64): cloudflare-mcp's loopback port.
    cloudflareMcpUrl: env.CLOUDFLARE_RUNNER_URL ?? cfg.cloudflare?.url ?? "http://127.0.0.1:3128/mcp",
    cloudflareTokenFile: join(secrets, "cloudflare_mcp_token"),
    // Jira and Confluence reads for Claude Code and Codex jobs (D-69): jira-mcp's /mcp/read, with a token of its own.
    jiraMcpUrl: env.JIRA_RUNNER_URL ?? cfg.jira?.url ?? "http://127.0.0.1:3129/mcp/read",
    jiraTokenFile: join(secrets, "jira_mcp_read_token"),
    // Buildkite reads for Claude Code and Codex jobs (D-82): buildkite-mcp's loopback port.
    buildkiteMcpUrl: env.BUILDKITE_RUNNER_URL ?? cfg.buildkite?.url ?? "http://127.0.0.1:3130/mcp",
    buildkiteTokenFile: join(secrets, "buildkite_mcp_token"),
    // Ashby reads for Claude Code and Codex jobs (D-103): ashby-mcp's /mcp/read, with a token of its own.
    ashbyMcpUrl: env.ASHBY_RUNNER_URL ?? cfg.ashby?.url ?? "http://127.0.0.1:3131/mcp/read",
    ashbyTokenFile: join(secrets, "ashby_mcp_read_token"),
    // incident.io reads for Claude Code and Codex jobs and the attack monitor (D-109): incidentio-mcp's loopback port,
    // a read-only connection.
    incidentioMcpUrl: env.INCIDENTIO_RUNNER_URL ?? cfg.incidentio?.url ?? "http://127.0.0.1:3132/mcp",
    incidentioTokenFile: join(secrets, "incidentio_mcp_token"),
    gcp: {
      auth: gcpAuth,
      ...(federation ? { federation } : {}),
      credentialsFile: gcpCredentials,
      projects: (cfg.gcp?.projects ?? []).filter(Boolean),
      shell: cfg.gcp?.shell ?? "pulumi",
      // Hidden from every job (D-48): the user's own gcloud sign-in, and Pennyworth's, whose refresh
      // token can be widened back to cloud-platform.
      hidden: [join(homedir(), ".config/gcloud"), dirname(gcpCredentials)],
    },
    // AWS for Claude Code and Codex jobs (D-59): Pennyworth's own Identity Center sign-in, in a home of
    // its own; read roles for jobs, write roles only for the `pennyworth aws` commands the user asks for.
    aws: {
      auth: awsAuth,
      home: awsHome,
      sso: { startUrl: cfg.aws?.sso_start_url, region: cfg.aws?.sso_region },
      ...(anywhere ? { rolesAnywhere: anywhere } : {}),
      accounts: (awsAuth !== "sso" || cfg.aws?.sso_start_url ? cfg.aws?.accounts ?? [] : [])
        .filter((a) => a?.name && a?.id)
        .map((a) => ({ name: String(a.name), id: String(a.id), region: a.region ?? cfg.aws.region ?? anywhere?.region ?? cfg.aws.sso_region, readRole: a.read_role, writeRole: a.write_role })),
      // Hidden from every job, like the gcloud sign-ins: the user's own AWS sign-in, and Pennyworth's.
      // With Roles Anywhere also the certificate and key (if kept elsewhere) and the TPM itself: the key
      // can't leave the chip, but a job that reached both could still sign with it.
      hidden: [join(homedir(), ".aws"), awsHome, ...(anywhere ? [anywhere.certificate, anywhere.privateKey, ...TPM_DEVICES] : [])],
    },
    // Hidden from every job too (D-86): the sandbox limits writes, not reads, so every credential the
    // runner uses for the agent (GitHub's key and gh login, Pennyworth's secrets) would be the agent's
    // too. Also Pennyworth's private data, and the sockets that lead out of the sandbox: Docker's is
    // root on this machine, and the user's systemd bus starts processes outside it. Plus `sandbox.hidden`.
    jobHidden: [
      join(homedir(), ".ssh"),
      join(homedir(), ".config/gh"),
      join(homedir(), ".gnupg"),
      secrets,
      ...["paperclip", "board", "ops-mcp", "whatsapp"].map((d) => join(REPO_ROOT, "data", d)),
      ...["state.sqlite", "state.sqlite-wal", "state.sqlite-shm", "logs"].map((f) => join(expand(cfg.state_dir ?? "~/.local/state/pennyworth-runner"), f)),
      join(homedir(), ".local/state/pennyworth-deploy"),
      join(homedir(), ".local/state/syncthing"),
      join(homedir(), ".config/syncthing"),
      `/run/user/${process.getuid?.() ?? 0}`,
      "/run/docker.sock",
      ...(cfg.sandbox?.hidden ?? []).map(expand),
    ],
    // The maintainer's one repository (D-88): Pennyworth itself. Unset, the role can't work.
    maintainer: { repo: String(cfg.maintainer?.repo ?? "").trim() },
    workDir: expand(cfg.work_dir ?? "~/pennyworth"),
    stateDir: expand(cfg.state_dir ?? "~/.local/state/pennyworth-runner"),
    devshells: { ...cfg.devshells, flake: expand(cfg.devshells.flake) },
    ghWrapperDir: join(REPO_ROOT, "services/runner/bin"),
  };
}
