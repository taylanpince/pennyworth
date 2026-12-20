import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type CallResult, LIST_ACCOUNTS, Logins, parseAccounts, RouteError, type Upstream } from "../src/logins.js";
import { CloudflareAuthError, type StoredToken, type TokenStore } from "../src/tokens.js";

const SEQ = "a".repeat(32);
const SEQ_DEMOS = "b".repeat(32);
const POLYGON = "c".repeat(32);
const text = (v: unknown): CallResult => ({ content: [{ type: "text", text: typeof v === "string" ? v : JSON.stringify(v, null, 2) }] });

// Two Cloudflare users, shaped like mcp.cloudflare.com's answers on 2026-12-20.
const USERS: Record<string, { id: string; email: string; accounts: { id: string; name: string }[] }> = {
  seq: { id: "user:1111", email: "me@sequence.example", accounts: [{ id: SEQ, name: "Sequence" }, { id: SEQ_DEMOS, name: "Sequence Demos" }] },
  seq2: { id: "user:1111", email: "me@sequence.example", accounts: [{ id: SEQ, name: "Sequence" }] },
  poly: { id: "user:2222", email: "me@polygon.example", accounts: [{ id: POLYGON, name: "Polygon" }] },
};

function fake() {
  const calls: { user: string; name: string; args: Record<string, unknown> }[] = [];
  const connector = async (token: string): Promise<Upstream> => {
    const user = token.replace(/^at-/, "");
    const u = USERS[user]!;
    return {
      tools: ["search", "execute", "docs", "whoami"].map((name) => ({ name, inputSchema: { type: "object" as const } })),
      call: async (name, args) => {
        calls.push({ user, name, args });
        if (name === "whoami") return text({ id: u.id, email: u.email });
        if (name === "execute" && args.code === LIST_ACCOUNTS) return text(u.accounts);
        if (args.code === "boom") throw new Error("Cloudflare API 500");
        return text(`${name} as ${user}`);
      },
      close: async () => undefined,
    };
  };
  return { calls, connector };
}
const token = (user: string): StoredToken => ({ access_token: `at-${user}`, refresh_token: "rt", client_id: "c", token_endpoint: "https://mcp.cloudflare.com/token" });
const tmp = () => mkdtempSync(join(tmpdir(), "cloudflare-logins-"));
const work = (calls: ReturnType<typeof fake>["calls"]) => calls.filter((c) => c.name !== "whoami" && c.args.code !== LIST_ACCOUNTS);

describe("several Cloudflare logins", () => {
  it("keeps the single sign-in from before as the first login, and learns who it is on first use", async () => {
    const dir = tmp();
    writeFileSync(join(dir, "token.json"), JSON.stringify(token("seq")));
    const { connector } = fake();
    const logins = new Logins(join(dir, "logins"), connector);
    logins.adopt(join(dir, "token.json"));
    expect(existsSync(join(dir, "token.json"))).toBe(false);
    expect(logins.list()).toHaveLength(1);
    await logins.probe();
    expect(logins.statuses()).toEqual([expect.objectContaining({ state: "ok", label: "me@sequence.example · Sequence, Sequence Demos" })]);
    // Adopting again does nothing: there's no old file, and a login already exists.
    writeFileSync(join(dir, "token.json"), JSON.stringify(token("poly")));
    logins.adopt(join(dir, "token.json"));
    expect(logins.list()).toHaveLength(1);
    // A restart reads the logins back.
    expect(new Logins(join(dir, "logins"), connector).list()).toEqual(logins.list());
  });

  it("sends execute to the login that reaches its account, and everything else where it belongs", async () => {
    const { calls, connector } = fake();
    const logins = new Logins(join(tmp(), "logins"), connector);
    await logins.add(token("seq"));
    const poly = await logins.add(token("poly"));
    expect(poly).toMatchObject({ email: "me@polygon.example", userId: "user:2222", accounts: [{ id: POLYGON, name: "Polygon" }] });
    calls.length = 0;

    await logins.call("execute", { code: "x", account_id: POLYGON });
    await logins.call("execute", { code: "x", account_id: SEQ_DEMOS });
    expect(work(calls).map((c) => c.user)).toEqual(["poly", "seq"]);

    calls.length = 0;
    await logins.call("search", { code: "x" });
    await logins.call("docs", { query: "x" });
    expect(work(calls)).toHaveLength(2);

    // Without an account, every login answers, each under its own name.
    calls.length = 0;
    const all = await logins.call("execute", { code: "x" });
    expect(work(calls).map((c) => c.user).sort()).toEqual(["poly", "seq"]);
    expect(all.content!.map((c) => c.text)).toEqual(["Login: me@sequence.example · Sequence, Sequence Demos", "execute as seq", "Login: me@polygon.example · Polygon", "execute as poly"]);
    const who = await logins.call("whoami", {});
    expect(who.content!.filter((c) => c.text!.startsWith("Login: "))).toHaveLength(2);

    expect(() => logins.route("execute", { code: "x", account_id: "d".repeat(32) })).toThrow(RouteError);
    expect(() => logins.route("execute", { code: "x", account_id: "d".repeat(32) })).toThrow(/Polygon \(c{32}\)/);
  });

  it("replaces a login when the same user signs in again, and removes one on request", async () => {
    const dir = join(tmp(), "logins");
    const { connector } = fake();
    const logins = new Logins(dir, connector);
    const first = await logins.add(token("seq"));
    const again = await logins.add(token("seq2"));
    expect(again.id).toBe(first.id);
    expect(logins.list()).toHaveLength(1);
    expect(again.accounts).toEqual([{ id: SEQ, name: "Sequence" }]);
    const poly = await logins.add(token("poly"));
    expect(logins.list()).toHaveLength(2);

    expect(await logins.remove(poly.id)).toBe(true);
    expect(await logins.remove(poly.id)).toBe(false);
    expect(readdirSync(dir).sort()).toEqual([`${first.id}.info.json`, `${first.id}.json`]);
    // One login left: everything goes there, whatever account it names.
    expect(logins.route("execute", { code: "x", account_id: POLYGON })).toHaveLength(1);
  });

  it("calls an API error an API error, even while another login is expired", async () => {
    const logins = new Logins(join(tmp(), "logins"), fake().connector);
    const seq = await logins.add(token("seq"));
    const poly = await logins.add(token("poly"));
    const store = (id: string) => (logins as unknown as { logins: Map<string, { tokens: TokenStore }> }).logins.get(id)!.tokens;
    store(poly.id).mark("expired", "invalid_grant");
    const err = await logins.call("execute", { code: "boom", account_id: SEQ }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(CloudflareAuthError);
    // The same failure on the expired login itself is a sign-in problem.
    store(seq.id).mark("expired", "invalid_grant");
    await expect(logins.call("execute", { code: "boom", account_id: SEQ })).rejects.toBeInstanceOf(CloudflareAuthError);
  });

  it("adopts crash-safely: an info file left without its token is skipped, and the old sign-in adopted again", () => {
    const dir = tmp();
    writeFileSync(join(dir, "token.json"), JSON.stringify(token("seq")));
    mkdirSync(join(dir, "logins"));
    writeFileSync(join(dir, "logins", "deadbeef.info.json"), JSON.stringify({ id: "deadbeef", accounts: [], addedAt: "2026-12-20T00:00:00Z" }));
    const logins = new Logins(join(dir, "logins"), fake().connector);
    expect(logins.list()).toHaveLength(0);
    logins.adopt(join(dir, "token.json"));
    expect(logins.list()).toHaveLength(1);
    expect(existsSync(join(dir, "token.json"))).toBe(false);
  });

  it("refuses to route with no login at all", () => {
    const logins = new Logins(join(tmp(), "logins"), fake().connector);
    expect(() => logins.route("execute", { code: "x" })).toThrow(/not connected/);
  });

  it("reads only well-formed account ids from Cloudflare's answer", () => {
    expect(parseAccounts(text([{ id: SEQ, name: "Sequence" }, { id: "../etc", name: "x" }, { id: POLYGON }]))).toEqual([
      { id: SEQ, name: "Sequence" },
      { id: POLYGON, name: POLYGON },
    ]);
    expect(parseAccounts({ isError: true, content: [{ type: "text", text: "[]" }] })).toEqual([]);
  });
});
