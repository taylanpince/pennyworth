import { existsSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { allowedTools, accessLevel, accountOf, DEFAULT_ALLOWLIST, isAllowed, READ_OPERATIONS, READ_TOOLS, readOnlyAccess, refusal, truncateResult } from "../src/policy.js";
import { SignIn, SignInError } from "../src/signin.js";
import { TokenStore } from "../src/tokens.js";

const tool = (name: string) => ({ name, inputSchema: { type: "object" as const }, annotations: { readOnlyHint: false, openWorldHint: true } });
const tmp = () => mkdtempSync(join(tmpdir(), "incidentio-mcp-"));
// incident.io's write tools on 2026-12-18 (the hosted server's list), and the reads left out on purpose.
const WRITES = [
  "action_convert", "action_create", "action_delete", "action_update", "alert_attach", "alert_attachment_manage", "alert_create_incident", "alert_detach",
  "alert_note_manage", "alert_resolve", "alert_tag_apply", "api_operation_write", "custom_dashboard_create", "debrief_delete", "debrief_schedule", "debrief_update",
  "escalation_cancel", "escalation_create", "escalation_reassign", "escalation_respond", "escalation_snooze", "follow_up_create", "follow_up_update",
  "glossary_create", "glossary_delete", "glossary_update", "incident_attachment_create", "incident_create", "incident_merge", "incident_message",
  "incident_relationship_create", "incident_timeline_item_create", "incident_timeline_item_delete", "incident_timeline_item_update", "incident_unmerge",
  "incident_update", "insights_dashboard_add_chart", "insights_dashboard_duplicate", "insights_dashboard_remove_panel", "insights_dashboard_update_chart",
  "insights_dashboard_update_section", "insights_dashboard_update_visibility", "maintenance_window_create", "maintenance_window_delete", "maintenance_window_update",
  "manual_workflow_run", "notification_pause_create", "notification_pause_delete", "notification_pause_resume", "notification_pause_update", "notification_test_send",
  "post_incident_task_update", "postmortem_create", "postmortem_edit", "postmortem_image_upload_url", "schedule_create", "schedule_delete", "schedule_override_create",
  "schedule_override_delete", "schedule_override_update", "schedule_update", "cover_request_create", "cover_request_manage", "cover_request_respond",
  "status_page_component_impacts_set", "status_page_draft_create", "status_page_draft_edit", "status_page_draft_publish", "status_page_notice_draft_create",
  "status_page_notice_end", "workflow_create", "workflow_update", "workflow_test_run", "extension_plugin_create", "extension_plugin_sync", "extension_plugin_update",
  "extension_upload_url", "extension_verify", "extension_skill_feedback_update", "investigation_start", "investigation_steer", "investigation_sync",
  "investigation_feedback", "analysis_start", "feedback", "ask",
];
const LEFT_OUT = ["chat_thread_list", "chat_thread_show", "audit_log_list", "extension_connector_list", "nexus_health_show", "read_images"];
const identity = (level: string) => JSON.stringify({ access_level: level, connection_type: "oauth", user: { email: "someone@example.com", name: "Someone" } });

describe("incidentio-mcp policy", () => {
  it("keeps read-only connections only", () => {
    expect(readOnlyAccess(identity("read_only"))).toBe(true);
    for (const l of ["read_write", "none"]) expect(readOnlyAccess(identity(l)), l).toBe(false);
    expect(readOnlyAccess("not json")).toBe(false);
    expect(accessLevel('prefix {"access_level": "read_only"')).toBe("read_only");
    expect(accountOf(identity("read_only"))).toBe("someone@example.com");
  });

  it("exposes the read tools only, annotated read-only and closed-world", () => {
    const out = allowedTools([...READ_TOOLS, ...WRITES, ...LEFT_OUT].map(tool), new Set(DEFAULT_ALLOWLIST));
    expect(out.map((t) => t.name)).toEqual(READ_TOOLS);
    for (const t of out) expect(t.annotations).toMatchObject({ readOnlyHint: true, openWorldHint: false, destructiveHint: false });
    const [schemaless] = allowedTools([{ ...tool("incident_show"), outputSchema: { type: "object" as const } }], new Set(DEFAULT_ALLOWLIST));
    expect(schemaless).not.toHaveProperty("outputSchema");
  });

  it("never exposes a write, even when allowlisted", () => {
    for (const name of WRITES) expect(isAllowed(name, new Set([name])), name).toBe(false);
    for (const name of READ_TOOLS) expect(isAllowed(name, new Set(DEFAULT_ALLOWLIST)), name).toBe(true);
  });

  it("lets the API read through for the listed operations only", () => {
    const all = new Set(DEFAULT_ALLOWLIST);
    for (const op of READ_OPERATIONS) expect(refusal("api_operation_read", { operation_id: op }, all), op).toBeUndefined();
    for (const op of ["API Keys V1#List", "IPAllowlists V1#ShowIPAllowlist", "Alert Sources V2#Show", "", undefined])
      expect(refusal("api_operation_read", { operation_id: op }, all), String(op)).toMatch(/only for/);
    expect(refusal("api_operation_write", { operation_id: "Alert Routes V2#List" }, all)).toMatch(/not available/);
    expect(refusal("incident_show", { id: "INC-1" }, all)).toBeUndefined();
  });

  it("cuts long answers with a note, and drops their structured copy and inline images", () => {
    const long = { content: [{ type: "text", text: "x".repeat(50) }], structuredContent: { rows: [] } };
    const out = truncateResult(long, 20) as { content: { text: string }[]; structuredContent?: unknown };
    expect(out.content[0]!.text).toBe("x".repeat(20));
    expect(out.content.at(-1)!.text).toMatch(/cut this answer at 20/);
    expect(out.structuredContent).toBeUndefined();
    const img = truncateResult({ content: [{ type: "text", text: `see data:image/png;base64,${"A".repeat(400)}` }] }) as { content: { text: string }[] };
    expect(img.content[0]!.text).toBe("see [an embedded file, left out by Pennyworth]");
  });

  it("answers in text only: no structured copy, no image blocks, and a structured-only answer capped as text", () => {
    const small = truncateResult({ content: [{ type: "text", text: "ok" }], structuredContent: { big: "A".repeat(500) } }) as Record<string, unknown>;
    expect(small).not.toHaveProperty("structuredContent");
    expect(small.content).toEqual([{ type: "text", text: "ok" }]);
    const shot = truncateResult({ content: [{ type: "text", text: "rows" }, { type: "image", data: "A".repeat(1000), mimeType: "image/png" }] }) as { content: { type: string; text: string }[] };
    expect(shot.content).toEqual([{ type: "text", text: "rows" }, { type: "text", text: "[a image block, left out by Pennyworth]" }]);
    const only = truncateResult({ content: [], structuredContent: { rows: "x".repeat(100) } }, 30) as { content: { text: string }[]; structuredContent?: unknown };
    expect(only.structuredContent).toBeUndefined();
    expect(only.content[0]!.text).toBe(JSON.stringify({ rows: "x".repeat(100) }).slice(0, 30));
    expect(only.content.at(-1)!.text).toMatch(/cut this answer at 30/);
  });
});

describe("sign-in", () => {
  // Shaped like mcp.incident.io on 2026-12-18: no scopes_supported, the issuer is the MCP URL itself.
  const MCP = "https://mcp.incident.io/mcp";
  function fakeIncident(opts: { register?: boolean } = {}) {
    const calls: { url: string; body?: string }[] = [];
    const fetchImpl = (async (url: string, init?: { body?: unknown }) => {
      calls.push({ url, body: init?.body === undefined ? undefined : String(init.body) });
      if (url === MCP) return new Response("", { status: 401, headers: { "www-authenticate": 'Bearer resource_metadata="https://mcp.incident.io/mcp/.well-known/oauth-protected-resource"' } });
      if (url === "https://mcp.incident.io/mcp/.well-known/oauth-protected-resource") return Response.json({ resource: MCP, authorization_servers: [MCP] });
      if (url === "https://mcp.incident.io/.well-known/oauth-authorization-server/mcp")
        return Response.json({
          issuer: MCP,
          authorization_endpoint: "https://app.incident.io/auth/plugin/authorize",
          token_endpoint: "https://app.incident.io/auth/plugin/token",
          code_challenge_methods_supported: ["S256"],
          ...(opts.register === false ? {} : { registration_endpoint: "https://mcp.incident.io/mcp/oauth/register" }),
        });
      if (url === "https://mcp.incident.io/mcp/oauth/register") return Response.json({ client_id: "pw-client", token_endpoint_auth_method: "none" });
      if (url === "https://app.incident.io/auth/plugin/token") return Response.json({ access_token: "at", refresh_token: "rt", expires_in: 3600 });
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;
    return { calls, fetchImpl };
  }

  it("finds the sign-in server, asks for no scope, checks the connection is read-only, and stores the token", async () => {
    const dir = tmp();
    const { calls, fetchImpl } = fakeIncident();
    const tokens = new TokenStore(join(dir, "token.json"));
    const checked: string[] = [];
    const signIn = new SignIn(MCP, join(dir, "client.json"), tokens, async (t) => (checked.push(t), true), fetchImpl);
    const { url } = await signIn.start("http://127.0.0.1:3120/incidentio/callback");
    const u = new URL(url);
    expect(u.origin + u.pathname).toBe("https://app.incident.io/auth/plugin/authorize");
    expect(Object.fromEntries(u.searchParams)).toMatchObject({ client_id: "pw-client", redirect_uri: "http://127.0.0.1:3120/incidentio/callback", code_challenge_method: "S256", resource: MCP });
    expect(u.searchParams.has("scope")).toBe(false);
    expect(statSync(join(dir, "client.json")).mode & 0o777).toBe(0o600);

    await signIn.finish(u.searchParams.get("state")!, "the-code");
    expect(checked).toEqual(["at"]);
    const token = calls.find((c) => c.url.endsWith("/auth/plugin/token"))!;
    expect(Object.fromEntries(new URLSearchParams(token.body))).toMatchObject({ grant_type: "authorization_code", code: "the-code", client_id: "pw-client", resource: MCP });
    expect(JSON.parse(readFileSync(join(dir, "token.json"), "utf8"))).toMatchObject({ access_token: "at", refresh_token: "rt", client_id: "pw-client", token_endpoint: "https://app.incident.io/auth/plugin/token", resource: MCP });
    expect(tokens.status().state).toBe("ok");
    await expect(signIn.finish(u.searchParams.get("state")!, "again")).rejects.toThrow(SignInError);
  });

  it("refuses a connection that can make changes, or one it can't check, and keeps no token", async () => {
    for (const verify of [async () => false, async () => Promise.reject(new Error("upstream down"))]) {
      const dir = tmp();
      const signIn = new SignIn(MCP, join(dir, "client.json"), new TokenStore(join(dir, "token.json")), verify, fakeIncident().fetchImpl);
      const { url } = await signIn.start("http://127.0.0.1:3120/incidentio/callback");
      await expect(signIn.finish(new URL(url).searchParams.get("state")!, "c")).rejects.toThrow(/Read only|wasn't kept/);
      expect(existsSync(join(dir, "token.json"))).toBe(false);
    }
  });

  it("refuses non-loopback redirects and servers without registration", async () => {
    const dir = tmp();
    const signIn = new SignIn(MCP, join(dir, "client.json"), new TokenStore(join(dir, "token.json")), async () => true, fakeIncident({ register: false }).fetchImpl);
    await expect(signIn.start("https://evil.example/cb")).rejects.toThrow(/loopback/);
    await expect(signIn.start("http://127.0.0.1:3120/incidentio/callback")).rejects.toThrow(/registration/);
    expect(existsSync(join(dir, "client.json"))).toBe(false);
  });
});

describe("token refresh", () => {
  it("treats OAuth's try-again-later answers as a passing failure, not a lost sign-in", async () => {
    const { writeFileSync } = await import("node:fs");
    const dir = tmp();
    const path = join(dir, "token.json");
    writeFileSync(path, JSON.stringify({ access_token: "old", refresh_token: "rt", expires_at: 1, client_id: "c", token_endpoint: "https://mcp.incident.io/oauth/token" }));
    let answer: { status: number; body: Record<string, unknown> } = { status: 400, body: { error: "temporarily_unavailable" } };
    const store = new TokenStore(path, (async () => Response.json(answer.body, { status: answer.status })) as unknown as typeof fetch);
    await expect(store.refresh()).rejects.toThrow(/temporarily_unavailable/);
    expect(store.status().state).not.toBe("expired");
    answer = { status: 400, body: { error: "invalid_grant" } };
    await expect(store.refresh()).rejects.toThrow(/invalid_grant/);
    expect(store.status().state).toBe("expired");
  });
});
