import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { extraScopes, signInScopes } from "./policy.js";
import type { TokenStore } from "./tokens.js";

interface Metadata {
  authorization_endpoint: string;
  token_endpoint: string;
  registration_endpoint?: string;
  scopes_supported?: string[];
}

interface RegisteredClient {
  client_id: string;
  client_secret?: string;
  redirect_uri: string;
  issuer: string;
}

export class SignInError extends Error {}

/**
 * Signing Pennyworth in to Ashby's MCP server, started from the board (like Buildkite, D-82): OAuth 2.1
 * with PKCE, the client registered dynamically once per redirect address and kept in /state. Ashby has one
 * scope for its server, reads and writes together (src/policy.ts), so a sign-in that comes back with any
 * other scope is refused and the proxy's tool lists do the rest. The browser comes back to the board's
 * loopback address, which hands the code to finish(). Only this service sees the tokens.
 */
export class SignIn {
  private readonly pending = new Map<string, { verifier: string; redirectUri: string; meta: Metadata; client: RegisteredClient; expires: number }>();

  constructor(
    private readonly mcpUrl: string,
    private readonly clientPath: string,
    private readonly tokens: TokenStore,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly ttlMs = 10 * 60_000,
  ) {}

  private async json(url: string, init?: RequestInit): Promise<{ ok: boolean; status: number; body: Record<string, unknown> }> {
    const res = await this.fetchImpl(url, { ...init, signal: AbortSignal.timeout(15_000) });
    return { ok: res.ok, status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
  }

  /**
   * The authorization server: the MCP server's 401 names its resource metadata (RFC 9728), whose
   * issuer's metadata (RFC 8414) has the endpoints and the registration endpoint.
   */
  async discover(): Promise<{ issuer: string; meta: Metadata; scopes: string[] }> {
    const probe = await this.fetchImpl(this.mcpUrl, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      signal: AbortSignal.timeout(15_000),
    });
    const resourceMetadata = /resource_metadata="([^"]+)"/.exec(probe.headers.get("www-authenticate") ?? "")?.[1];
    if (!resourceMetadata) throw new SignInError(`Ashby's MCP server didn't name its sign-in server (answered ${probe.status})`);
    const r = await this.json(resourceMetadata);
    const servers = r.ok ? r.body.authorization_servers : undefined;
    if (!Array.isArray(servers) || typeof servers[0] !== "string") throw new SignInError("Ashby's resource metadata has no authorization server");
    const issuer = servers[0].replace(/\/$/, "");
    const is = new URL(issuer);
    // Ashby's issuer is an OpenID provider under a path (mcp-auth.ashbyhq.com/oidc): its RFC 8414 address answers
    // with an HTML error page (2026-12-16), so OpenID's address, issuer first, comes after it.
    const path = is.pathname.replace(/\/$/, "");
    let meta: Metadata | undefined;
    for (const url of [`${is.origin}/.well-known/oauth-authorization-server${path}`, `${issuer}/.well-known/openid-configuration`, `${is.origin}/.well-known/openid-configuration${path}`]) {
      const m = await this.json(url).catch(() => undefined);
      if (m?.ok && typeof m.body.authorization_endpoint === "string" && typeof m.body.token_endpoint === "string") {
        meta = m.body as unknown as Metadata;
        break;
      }
    }
    if (!meta) throw new SignInError(`couldn't find Ashby's sign-in server at ${issuer}`);
    const scopes = signInScopes(Array.isArray(meta.scopes_supported) ? meta.scopes_supported : []);
    if (!scopes.length) throw new SignInError("Ashby's sign-in server doesn't offer the mcp scope");
    return { issuer, meta, scopes };
  }

  private async client(issuer: string, meta: Metadata, redirectUri: string): Promise<RegisteredClient> {
    const saved = existsSync(this.clientPath) ? (JSON.parse(readFileSync(this.clientPath, "utf8")) as RegisteredClient) : undefined;
    if (saved?.client_id && saved.redirect_uri === redirectUri && saved.issuer === issuer) return saved;
    if (!meta.registration_endpoint) throw new SignInError("Ashby doesn't offer client registration");
    const r = await this.json(meta.registration_endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: "Pennyworth", redirect_uris: [redirectUri], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" }),
    });
    if (!r.ok || typeof r.body.client_id !== "string") throw new SignInError(`Ashby refused to register Pennyworth (${String(r.body.error_description ?? r.body.error ?? r.status).slice(0, 200)})`);
    const client: RegisteredClient = { client_id: r.body.client_id, ...(typeof r.body.client_secret === "string" ? { client_secret: r.body.client_secret } : {}), redirect_uri: redirectUri, issuer };
    writeFileSync(this.clientPath, JSON.stringify(client, null, 2), { mode: 0o600 });
    chmodSync(this.clientPath, 0o600);
    return client;
  }

  /** Ashby's sign-in URL; it sends the browser back to `redirectUri` (the board's loopback address). */
  async start(redirectUri: string): Promise<{ url: string }> {
    if (!/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/[\w/-]*$/.test(redirectUri)) throw new SignInError("redirect must be a loopback address");
    const { issuer, meta, scopes } = await this.discover();
    const client = await this.client(issuer, meta, redirectUri);
    const now = Date.now();
    for (const [k, p] of this.pending) if (p.expires < now) this.pending.delete(k);
    const verifier = randomBytes(48).toString("base64url");
    const state = randomBytes(24).toString("base64url");
    this.pending.set(state, { verifier, redirectUri, meta, client, expires: now + this.ttlMs });
    // Add to the endpoint's query, don't replace it.
    const url = new URL(meta.authorization_endpoint);
    const params = {
      response_type: "code",
      client_id: client.client_id,
      redirect_uri: redirectUri,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
      state,
      resource: this.mcpUrl,
      scope: scopes.join(" "),
      // OpenID providers (Ashby's is node-oidc-provider) drop offline_access, and with it the refresh token, unless
      // the user is asked to consent.
      ...(scopes.includes("offline_access") ? { prompt: "consent" } : {}),
    };
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    return { url: url.toString() };
  }

  async finish(state: string, code: string): Promise<void> {
    const p = this.pending.get(state);
    this.pending.delete(state);
    if (!p || p.expires < Date.now()) throw new SignInError("this sign-in link expired or was already used; start again from the board");
    const body = new URLSearchParams({ grant_type: "authorization_code", code, client_id: p.client.client_id, code_verifier: p.verifier, redirect_uri: p.redirectUri, resource: this.mcpUrl });
    if (p.client.client_secret) body.set("client_secret", p.client.client_secret);
    const r = await this.json(p.meta.token_endpoint, { method: "POST", body });
    const access = r.body.access_token;
    if (!r.ok || typeof access !== "string") throw new SignInError(`Ashby refused the sign-in: ${String(r.body.error ?? r.status)}`);
    const granted = typeof r.body.scope === "string" ? r.body.scope : undefined;
    const extra = granted ? extraScopes(granted) : [];
    if (extra.length) throw new SignInError(`Ashby granted more than Pennyworth asked for (${extra.slice(0, 5).join(", ")}); sign-in refused`);
    const account = typeof r.body.id_token === "string" ? whoSignedIn(r.body.id_token) : undefined;
    const expiresIn = Number(r.body.expires_in);
    this.tokens.replace({
      access_token: access,
      ...(typeof r.body.refresh_token === "string" ? { refresh_token: r.body.refresh_token } : {}),
      ...(Number.isFinite(expiresIn) && expiresIn > 0 ? { expires_at: Date.now() + expiresIn * 1000 } : {}),
      ...(granted ? { scope: granted } : {}),
      client_id: p.client.client_id,
      ...(p.client.client_secret ? { client_secret: p.client.client_secret } : {}),
      token_endpoint: p.meta.token_endpoint,
      resource: this.mcpUrl,
      ...(account ? { account } : {}),
    });
  }
}

/**
 * The email (or name) in a sign-in's id_token, only to show who is connected in Settings. It came straight
 * from Ashby's token endpoint over TLS, so it isn't verified again; nothing is decided on it.
 */
export function whoSignedIn(idToken: string): string | undefined {
  try {
    const claims = JSON.parse(Buffer.from(idToken.split(".")[1] ?? "", "base64url").toString("utf8")) as Record<string, unknown>;
    const who = typeof claims.email === "string" ? claims.email : typeof claims.name === "string" ? claims.name : undefined;
    return who && who.length <= 200 ? who : undefined;
  } catch {
    return undefined;
  }
}
