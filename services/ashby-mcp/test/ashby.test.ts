import { existsSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { allowedTools, Budget, costOf, DEFAULT_ALLOWLIST, extraScopes, isAllowed, READ_TOOLS, readOnly, signInScopes, truncateResult, WRITE_TOOLS } from "../src/policy.js";
import { SignIn, SignInError, whoSignedIn } from "../src/signin.js";
import { TokenStore } from "../src/tokens.js";

const tool = (name: string) => ({ name, inputSchema: { type: "object" as const }, annotations: { readOnlyHint: false, openWorldHint: true } });
const tmp = () => mkdtempSync(join(tmpdir(), "ashby-mcp-"));
// The writes Ashby documented on 2026-12-16 besides the note, the feedback tool, and names a new write could take.
const WRITES = ["create_candidate", "change_application_stage", "consider_candidate_for_job", "submit_mcp_feedback", "archive_application", "move_application", "send_email", "schedule_interview", "create_offer", "update_candidate", "add_tag_to_candidate", "delete_note", "edit_note", "reject_candidate", "hire_candidate", "merge_candidates"];

describe("ashby-mcp policy", () => {
  it("asks for Ashby's own scopes, and needs mcp", () => {
    expect(signInScopes(["openid", "mcp", "offline_access"])).toEqual(["openid", "mcp", "offline_access"]);
    expect(signInScopes(["openid", "mcp"])).toEqual(["openid", "mcp"]);
    expect(signInScopes(["openid", "offline_access"])).toEqual([]);
  });

  it("finds scopes beyond what was asked for", () => {
    expect(extraScopes("openid mcp offline_access")).toEqual([]);
    expect(extraScopes("mcp admin")).toEqual(["admin"]);
  });

  it("serves the reads and the note on /mcp, annotated so Codex runs them unattended", () => {
    const out = allowedTools([...READ_TOOLS, ...WRITE_TOOLS, ...WRITES].map(tool), new Set(DEFAULT_ALLOWLIST));
    expect(out.map((t) => t.name)).toEqual([...READ_TOOLS, ...WRITE_TOOLS]);
    for (const t of out) expect(t.annotations).toMatchObject({ readOnlyHint: !WRITE_TOOLS.includes(t.name), openWorldHint: false, destructiveHint: false });
  });

  it("serves the reads only on /mcp/read", () => {
    const out = allowedTools([...READ_TOOLS, ...WRITE_TOOLS].map(tool), readOnly(new Set(DEFAULT_ALLOWLIST)));
    expect(out.map((t) => t.name)).toEqual(READ_TOOLS);
  });

  it("never exposes another write, even when allowlisted", () => {
    for (const name of WRITES) expect(isAllowed(name, new Set([name])), name).toBe(false);
    for (const name of [...READ_TOOLS, ...WRITE_TOOLS]) expect(isAllowed(name, new Set(DEFAULT_ALLOWLIST)), name).toBe(true);
  });

  it("cuts long answers with a note, and drops their structured copy", () => {
    const long = { content: [{ type: "text", text: "x".repeat(50) }], structuredContent: { rows: [] } };
    const out = truncateResult(long, 20) as { content: { text: string }[]; structuredContent?: unknown };
    expect(out.content[0]!.text).toBe("x".repeat(20));
    expect(out.content.at(-1)!.text).toMatch(/cut this answer at 20/);
    expect(out.structuredContent).toBeUndefined();
  });

  it("leaves out files inlined as base64", () => {
    const pdf = `data:application/pdf;base64,${"QUJD".repeat(100)}`;
    const out = truncateResult({ content: [{ type: "text", text: `{"resume":"${pdf}","name":"Ada"}` }] }) as { content: { text: string }[] };
    expect(out.content).toHaveLength(1);
    expect(out.content[0]!.text).toBe('{"resume":"[an embedded file, left out by Pennyworth]","name":"Ada"}');
    const short = { content: [{ type: "text", text: "data:image/png;base64,QUJD" }] };
    expect(truncateResult(short)).toBe(short);
  });
});

describe("budget", () => {
  function clock() {
    let t = 0;
    return { now: () => t, sleep: async (ms: number) => void (t += ms), at: () => t };
  }

  it("counts filter_records twice", () => {
    expect(costOf("filter_records")).toBe(2);
    expect(costOf("get_candidate")).toBe(1);
  });

  it("waits for room under the minute's limit instead of failing", async () => {
    const c = clock();
    const b = new Budget(3, 90_000, c.now, c.sleep);
    for (let i = 0; i < 3; i++) expect(await b.take(1)).toBe(true);
    expect(c.at()).toBe(0);
    expect(await b.take(1)).toBe(true);
    expect(c.at()).toBe(60_000);
  });

  it("refuses a call that would wait longer than its limit", async () => {
    const c = clock();
    const b = new Budget(2, 30_000, c.now, c.sleep);
    expect(await b.take(2)).toBe(true);
    expect(await b.take(1)).toBe(false);
    expect(c.at()).toBe(0);
  });
});

describe("sign-in", () => {
  // Shaped like mcp.ashbyhq.com on 2026-12-16: RFC 8414's address answers an HTML error page, OpenID's works.
  const MCP = "https://mcp.ashbyhq.com/mcp/v1";
  const AS = "https://mcp-auth.ashbyhq.com/oidc";
  const idToken = (claims: Record<string, unknown>) => `e30.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`;
  function fakeAshby(opts: { register?: boolean; granted?: string } = {}) {
    const calls: { url: string; body?: string }[] = [];
    const fetchImpl = (async (url: string, init?: { body?: unknown }) => {
      calls.push({ url, body: init?.body === undefined ? undefined : String(init.body) });
      if (url === MCP) return new Response("", { status: 401, headers: { "www-authenticate": 'Bearer resource_metadata="https://mcp.ashbyhq.com/.well-known/oauth-protected-resource"' } });
      if (url === "https://mcp.ashbyhq.com/.well-known/oauth-protected-resource") return Response.json({ resource: MCP, authorization_servers: [AS], scopes_supported: ["openid", "mcp", "offline_access"] });
      if (url === "https://mcp-auth.ashbyhq.com/.well-known/oauth-authorization-server/oidc") return new Response("<html>We had trouble loading the page</html>", { headers: { "content-type": "text/html" } });
      if (url === `${AS}/.well-known/openid-configuration`)
        return Response.json({
          issuer: AS,
          authorization_endpoint: `${AS}/auth`,
          token_endpoint: `${AS}/token`,
          scopes_supported: ["openid", "mcp", "offline_access"],
          ...(opts.register === false ? {} : { registration_endpoint: `${AS}/reg` }),
        });
      if (url === `${AS}/reg`) return Response.json({ client_id: "pw-client", token_endpoint_auth_method: "none" });
      if (url === `${AS}/token`) return Response.json({ access_token: "at", refresh_token: "rt", expires_in: 3600, scope: opts.granted ?? "openid mcp offline_access", id_token: idToken({ email: "taylan@example.com" }) });
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;
    return { calls, fetchImpl };
  }

  it("finds the OpenID sign-in server, asks for Ashby's scopes, and stores the token and who signed in", async () => {
    const dir = tmp();
    const { calls, fetchImpl } = fakeAshby();
    const tokens = new TokenStore(join(dir, "token.json"));
    const signIn = new SignIn(MCP, join(dir, "client.json"), tokens, fetchImpl);
    const { url } = await signIn.start("http://127.0.0.1:3120/ashby/callback");
    const u = new URL(url);
    expect(u.origin + u.pathname).toBe(`${AS}/auth`);
    expect(Object.fromEntries(u.searchParams)).toMatchObject({ client_id: "pw-client", redirect_uri: "http://127.0.0.1:3120/ashby/callback", code_challenge_method: "S256", resource: MCP, scope: "openid mcp offline_access", prompt: "consent" });
    expect(statSync(join(dir, "client.json")).mode & 0o777).toBe(0o600);

    await signIn.finish(u.searchParams.get("state")!, "the-code");
    const token = calls.find((c) => c.url === `${AS}/token`)!;
    expect(Object.fromEntries(new URLSearchParams(token.body))).toMatchObject({ grant_type: "authorization_code", code: "the-code", client_id: "pw-client", resource: MCP });
    expect(JSON.parse(readFileSync(join(dir, "token.json"), "utf8"))).toMatchObject({ access_token: "at", refresh_token: "rt", client_id: "pw-client", token_endpoint: `${AS}/token`, resource: MCP, account: "taylan@example.com" });
    expect(tokens.status().state).toBe("ok");
    expect(tokens.account()).toBe("taylan@example.com");
    await expect(signIn.finish(u.searchParams.get("state")!, "again")).rejects.toThrow(SignInError);
  });

  it("refuses a sign-in that comes back with more than was asked for, and keeps no token", async () => {
    const dir = tmp();
    const signIn = new SignIn(MCP, join(dir, "client.json"), new TokenStore(join(dir, "token.json")), fakeAshby({ granted: "openid mcp admin" }).fetchImpl);
    const { url } = await signIn.start("http://127.0.0.1:3120/ashby/callback");
    await expect(signIn.finish(new URL(url).searchParams.get("state")!, "c")).rejects.toThrow(/admin/);
    expect(existsSync(join(dir, "token.json"))).toBe(false);
  });

  it("refuses non-loopback redirects and servers without registration", async () => {
    const dir = tmp();
    const signIn = new SignIn(MCP, join(dir, "client.json"), new TokenStore(join(dir, "token.json")), fakeAshby({ register: false }).fetchImpl);
    await expect(signIn.start("https://evil.example/cb")).rejects.toThrow(/loopback/);
    await expect(signIn.start("http://127.0.0.1:3120/ashby/callback")).rejects.toThrow(/registration/);
    expect(existsSync(join(dir, "client.json"))).toBe(false);
  });

  it("reads who signed in from the id_token, and nothing from a broken one", () => {
    expect(whoSignedIn(idToken({ email: "a@b.co", name: "A" }))).toBe("a@b.co");
    expect(whoSignedIn(idToken({ name: "A" }))).toBe("A");
    expect(whoSignedIn("not-a-jwt")).toBeUndefined();
  });
});

describe("token refresh", () => {
  it("treats OAuth's try-again-later answers as a passing failure, not a lost sign-in", async () => {
    const { writeFileSync } = await import("node:fs");
    const dir = tmp();
    const path = join(dir, "token.json");
    writeFileSync(path, JSON.stringify({ access_token: "old", refresh_token: "rt", expires_at: 1, client_id: "c", token_endpoint: "https://mcp-auth.ashbyhq.com/oidc/token" }));
    let answer: { status: number; body: Record<string, unknown> } = { status: 400, body: { error: "temporarily_unavailable" } };
    const store = new TokenStore(path, (async () => Response.json(answer.body, { status: answer.status })) as unknown as typeof fetch);
    await expect(store.refresh()).rejects.toThrow(/temporarily_unavailable/);
    expect(store.status().state).not.toBe("expired");
    answer = { status: 400, body: { error: "invalid_grant" } };
    await expect(store.refresh()).rejects.toThrow(/invalid_grant/);
    expect(store.status().state).toBe("expired");
  });
});
