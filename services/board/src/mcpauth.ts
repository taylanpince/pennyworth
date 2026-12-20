import type { Logger } from "pino";

export interface McpAuthStatus {
  state: "missing" | "ok" | "expired" | "unknown";
  /** Whether the service's server is set (GLEAN_MCP_URL, GRAFANA_URL, CLICKHOUSE_MCP_URL, CLOUDFLARE_MCP_URL): without it there's no banner. */
  configured: boolean;
  since: string;
  detail?: string;
  /** Who the sign-in is for, when the proxy knows (Cloudflare's email, Grafana's stack). */
  account?: string;
  /** A proxy with several sign-ins (jira-mcp, D-69; cloudflare-mcp's logins): each one, by the proxy's id for it; `state` is the worst. */
  accounts?: { id: string; label: string; state: "ok" | "expired" | "unknown"; since: string; detail?: string }[];
}

/**
 * Sign-in state from an MCP proxy that signs in with OAuth (glean-mcp, D-38; grafana-mcp; clickhouse-mcp, D-57; cloudflare-mcp, D-64; buildkite-mcp, D-82;
 * jira-mcp, one sign-in per Atlassian account, D-69), and
 * signing in through it, like Google's Reconnect (D-36): the board sends the browser to the
 * service's sign-in, which sends it back to the board's callback, and the proxy exchanges the code
 * and keeps the token. The board holds only the proxy's auth token; it never sees a service token.
 */
export class McpAuth {
  private cached: { at: number; status: McpAuthStatus } | undefined;

  constructor(
    /** The service's name in logs and messages ("Glean"). */
    private readonly name: string,
    /** The proxy's name in errors ("glean-mcp"). */
    private readonly service: string,
    private readonly baseUrl: string,
    private readonly token: string,
    private readonly log?: Logger,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method,
      headers: { authorization: `Bearer ${this.token}`, ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(20_000),
    });
    const data = (await res.json().catch(() => ({}))) as T & { error?: string };
    if (!res.ok) throw new McpAuthFailed(data.error ?? `${this.service} answered ${res.status}`);
    return data;
  }

  /** Sign-in state, at most a minute old. Undefined when the proxy can't be asked. */
  async status(maxAgeMs = 60_000): Promise<McpAuthStatus | undefined> {
    if (!this.cached || Date.now() - this.cached.at >= maxAgeMs) {
      try {
        this.cached = { at: Date.now(), status: await this.call<McpAuthStatus>("GET", "/auth/status") };
      } catch (err) {
        this.log?.warn({ err: String((err as Error).message).slice(0, 300) }, `${this.name} sign-in state unavailable`);
        this.cached = undefined;
      }
    }
    return this.cached?.status;
  }

  start(redirectUri: string) {
    return this.call<{ url: string }>("POST", "/auth/start", { redirect_uri: redirectUri });
  }

  async finish(state: string, code: string): Promise<void> {
    await this.call<{ ok: true }>("POST", "/auth/finish", { state, code });
    this.cached = undefined;
  }

  /** Sign one account out, on a proxy with several (D-69). */
  async remove(account: string): Promise<void> {
    await this.call<{ ok: true }>("POST", "/auth/remove", { account });
    this.cached = undefined;
  }
}

export class McpAuthFailed extends Error {}

/** Glean (D-38). */
export class GleanAuth extends McpAuth {
  constructor(baseUrl: string, token: string, log?: Logger, fetchImpl?: typeof fetch) {
    super("Glean", "glean-mcp", baseUrl, token, log, fetchImpl);
  }
}

/** Grafana Cloud, for the runner's Engineer jobs (read and query scopes only). */
export class GrafanaAuth extends McpAuth {
  constructor(baseUrl: string, token: string, log?: Logger, fetchImpl?: typeof fetch) {
    super("Grafana", "grafana-mcp", baseUrl, token, log, fetchImpl);
  }
}

/** ClickHouse Cloud, for the runner's Engineer jobs (D-57). */
export class ClickHouseAuth extends McpAuth {
  constructor(baseUrl: string, token: string, log?: Logger, fetchImpl?: typeof fetch) {
    super("ClickHouse", "clickhouse-mcp", baseUrl, token, log, fetchImpl);
  }
}

/** Cloudflare on every login the user adds, for the runner's Engineer jobs, the attack monitor and the Assistant (D-64, read scopes only). */
export class CloudflareAuth extends McpAuth {
  constructor(baseUrl: string, token: string, log?: Logger, fetchImpl?: typeof fetch) {
    super("Cloudflare", "cloudflare-mcp", baseUrl, token, log, fetchImpl);
  }
}

/** Buildkite, for the runner's Engineer jobs and the Assistant (D-82, read scope only). */
export class BuildkiteAuth extends McpAuth {
  constructor(baseUrl: string, token: string, log?: Logger, fetchImpl?: typeof fetch) {
    super("Buildkite", "buildkite-mcp", baseUrl, token, log, fetchImpl);
  }
}

/** incident.io (D-109): a read-only connection, for the Engineers, the attack monitor and Alfred. */
export class IncidentAuth extends McpAuth {
  constructor(baseUrl: string, token: string, log?: Logger, fetchImpl?: typeof fetch) {
    super("incident.io", "incidentio-mcp", baseUrl, token, log, fetchImpl);
  }
}

/** Ashby, the user's recruiting system (D-103): reads for Alfred, Ursula and the jobs, notes on candidates for Alfred. */
export class AshbyAuth extends McpAuth {
  constructor(baseUrl: string, token: string, log?: Logger, fetchImpl?: typeof fetch) {
    super("Ashby", "ashby-mcp", baseUrl, token, log, fetchImpl);
  }
}

/** Jira and Confluence on every Atlassian account the user adds (D-69): reads for everyone, Jira writes for Alfred. */
export class JiraAuth extends McpAuth {
  constructor(baseUrl: string, token: string, log?: Logger, fetchImpl?: typeof fetch) {
    super("Jira", "jira-mcp", baseUrl, token, log, fetchImpl);
  }
}

/** Primer, for Alfred, Ursula and the Engineers (D-66): signed in from Settings, like the others. */
export class PrimerAuth extends McpAuth {
  constructor(baseUrl: string, token: string, log?: Logger, fetchImpl?: typeof fetch) {
    super("Primer", "primer-mcp", baseUrl, token, log, fetchImpl);
  }
}
