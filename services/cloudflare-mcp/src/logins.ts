import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { type AuthStatus, CloudflareAuthError, type StoredToken, TokenStore } from "./tokens.js";

/** A Cloudflare account a login reaches (GET /accounts). */
export interface CfAccount {
  id: string;
  name: string;
}

/** Who a login is and which accounts it reaches, kept next to its token (never the token itself). */
export interface LoginInfo {
  id: string;
  /** whoami's id ("user:<id>"), stable across refreshes: the same user signing in again replaces the login. */
  userId?: string;
  email?: string;
  accounts: CfAccount[];
  addedAt: string;
}

export interface CallResult {
  content?: { type?: string; text?: string }[];
  isError?: boolean;
  [k: string]: unknown;
}

/** An open connection to Cloudflare's MCP server as one login. */
export interface Upstream {
  tools: Tool[];
  call(name: string, args: Record<string, unknown>, timeoutMs?: number): Promise<CallResult>;
  close(): Promise<void>;
}

export type Connector = (token: string) => Promise<Upstream>;

/** Tools whose answer is the same for every login (the API spec, the docs): asked of one. */
const ANY_LOGIN = new Set(["search", "docs"]);
/** Tools about the logins themselves: asked of every login, answers joined. */
const EVERY_LOGIN = new Set(["whoami"]);

export class RouteError extends Error {}

const isAuthFailure = (err: unknown) => /401|unauthori[sz]ed|unauthenticated|invalid_token|not_authenticated/i.test(String(err));
const ACCOUNT_ID = /^[a-f0-9]{32}$/;

/** Every account the login reaches, paged; run through execute, so it reads with the login's own token. */
export const LIST_ACCOUNTS = `async () => {
  const out = [];
  for (let page = 1; page <= 20; page++) {
    const r = await cloudflare.request({ method: "GET", path: "/accounts", query: { page, per_page: 50 } });
    for (const a of r.result ?? []) out.push({ id: a.id, name: a.name });
    if (!r.result_info || page >= r.result_info.total_pages) break;
  }
  return out;
}`;

/** The JSON in a tool's text answer, if there is any. */
function jsonOf(r: CallResult): unknown {
  const text = (r.content ?? []).map((c) => c.text ?? "").join("");
  try {
    return JSON.parse(text);
  } catch {
    const m = /[[{][\s\S]*[\]}]/.exec(text);
    try {
      return m ? JSON.parse(m[0]) : undefined;
    } catch {
      return undefined;
    }
  }
}

export function parseAccounts(r: CallResult): CfAccount[] {
  if (r.isError) return [];
  const j = jsonOf(r);
  if (!Array.isArray(j)) return [];
  return j.flatMap((a) => {
    const o = (a ?? {}) as Record<string, unknown>;
    if (typeof o.id !== "string" || !ACCOUNT_ID.test(o.id)) return [];
    return [{ id: o.id, name: typeof o.name === "string" && o.name ? o.name.slice(0, 200) : o.id }];
  });
}

export function parseWhoami(r: CallResult): Pick<LoginInfo, "userId" | "email"> {
  if (r.isError) return {};
  const j = (jsonOf(r) ?? {}) as Record<string, unknown>;
  const str = (k: string) => (typeof j[k] === "string" && j[k] && (j[k] as string).length < 300 ? (j[k] as string) : undefined);
  const userId = str("id");
  const email = str("email");
  return { ...(userId ? { userId } : {}), ...(email ? { email } : {}) };
}

/** "you@x.com · Sequence, Sequence Demos", for Settings and for joined answers. */
export function label(info: LoginInfo): string {
  const names = info.accounts.map((a) => a.name);
  const shown = names.length > 3 ? `${names.slice(0, 3).join(", ")} and ${names.length - 3} more` : names.join(", ");
  const who = info.email ?? `Cloudflare login ${info.id}`;
  return shown ? `${who} · ${shown}` : who;
}

class Login {
  upstream?: { conn: Upstream; at: number };
  constructor(
    public info: LoginInfo,
    public readonly tokens: TokenStore,
  ) {}
}

/**
 * Every Cloudflare login signed in: the user's Sequence one, Polygon's through its Okta SSO, as many as
 * they add. A login reaches every account its user belongs to, so a second login is needed only for an
 * identity of its own. Each has its own token pair in /state/logins/<id>.json, granted read scopes only
 * (src/signin.ts), and its own connection to Cloudflare's MCP server. execute goes to the login that
 * reaches its account_id; without one, to every login, answers joined (all of them are reads).
 */
export class Logins {
  private readonly logins = new Map<string, Login>();

  constructor(
    private readonly dir: string,
    private readonly connector: Connector,
    private readonly log?: { info: (o: object, m: string) => void; warn: (o: object, m: string) => void },
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    for (const f of readdirSync(dir).filter((f) => f.endsWith(".info.json"))) {
      try {
        const info = JSON.parse(readFileSync(join(dir, f), "utf8")) as LoginInfo;
        if (/^[a-z0-9]{1,32}$/.test(info.id) && existsSync(this.tokenPath(info.id))) this.logins.set(info.id, new Login({ ...info, accounts: info.accounts ?? [] }, new TokenStore(this.tokenPath(info.id), fetchImpl)));
      } catch {
        this.log?.warn({ file: f }, "unreadable Cloudflare login file skipped");
      }
    }
  }

  /**
   * The single sign-in from before several logins (/state/token.json) becomes the first login, kept as it
   * is: the same token, so nobody signs in again. Who it is and its accounts are filled in on first use.
   */
  adopt(legacyPath: string): void {
    if (!existsSync(legacyPath) || this.logins.size) return;
    const id = randomBytes(4).toString("hex");
    // Info first: a crash before the rename leaves an info file without a token, skipped on load, and token.json
    // still there to adopt again. The other order would strand the token where nothing loads it.
    const info: LoginInfo = { id, accounts: [], addedAt: new Date().toISOString() };
    this.saveInfo(info);
    renameSync(legacyPath, this.tokenPath(id));
    this.logins.set(id, new Login(info, new TokenStore(this.tokenPath(id), this.fetchImpl)));
    this.log?.info({ login: id }, "Cloudflare sign-in kept as the first login");
  }

  private tokenPath(id: string) {
    return join(this.dir, `${id}.json`);
  }

  private saveInfo(info: LoginInfo): void {
    const path = join(this.dir, `${info.id}.info.json`);
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(info, null, 2), { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, path);
  }

  list(): LoginInfo[] {
    return [...this.logins.values()].map((l) => l.info);
  }

  /** Each login's sign-in state, for Settings and the healthcheck. */
  statuses(): (AuthStatus & { id: string; label: string })[] {
    return [...this.logins.values()].map((l) => ({ id: l.info.id, label: label(l.info), ...l.tokens.status() }));
  }

  /** Who the login is and which accounts it reaches; nothing changes when Cloudflare can't say. */
  private async describe(conn: Upstream): Promise<Pick<LoginInfo, "userId" | "email" | "accounts">> {
    const who = parseWhoami(await conn.call("whoami", {}, 20_000));
    const accounts = parseAccounts(await conn.call("execute", { code: LIST_ACCOUNTS }, 60_000));
    return { ...who, accounts };
  }

  private async connect(l: Login): Promise<Upstream> {
    const conn = await this.connector(await l.tokens.accessToken());
    l.upstream = { conn, at: Date.now() };
    l.tokens.mark("ok");
    // Accounts come and go (an invitation accepted, access removed): keep the routing current.
    try {
      const d = await this.describe(conn);
      const next = { ...l.info, ...(d.userId ? { userId: d.userId } : {}), ...(d.email ? { email: d.email } : {}), ...(d.accounts.length ? { accounts: d.accounts } : {}) };
      if (JSON.stringify(next) !== JSON.stringify(l.info)) {
        l.info = next;
        this.saveInfo(next);
      }
    } catch (err) {
      this.log?.warn({ login: l.info.id, err: String(err).slice(0, 200) }, "couldn't list the login's Cloudflare accounts");
    }
    return conn;
  }

  private async reset(l: Login, forceRefresh: boolean): Promise<Upstream> {
    const old = l.upstream;
    l.upstream = undefined;
    await old?.conn.close().catch(() => undefined);
    if (forceRefresh) await l.tokens.refresh();
    return this.connect(l);
  }

  /** Run fn on the login's connection: reconnect every 30 minutes, and refresh once after an auth failure. */
  async with<T>(l: Login, fn: (u: Upstream) => Promise<T>): Promise<T> {
    try {
      const u = !l.upstream || Date.now() - l.upstream.at > 30 * 60_000 ? await this.reset(l, false) : l.upstream.conn;
      return await fn(u);
    } catch (err) {
      if (err instanceof CloudflareAuthError || !isAuthFailure(err)) throw err;
      this.log?.warn({ login: l.info.id }, "Cloudflare rejected the token; refreshing and retrying once");
      try {
        return await fn(await this.reset(l, true));
      } catch (again) {
        if (isAuthFailure(again)) l.tokens.mark("expired", "Cloudflare rejected a freshly refreshed token");
        throw again;
      }
    }
  }

  /** Connect every login whose state isn't known yet (after a restart), so Settings shows the truth. */
  async probe(): Promise<void> {
    await Promise.all([...this.logins.values()].filter((l) => l.tokens.status().state === "unknown").map((l) => this.with(l, async () => undefined).catch(() => undefined)));
  }

  /** Cloudflare's tools, from the first login that answers (they're the same for every login). */
  async tools(): Promise<Tool[]> {
    let last: unknown = new CloudflareAuthError("Cloudflare is not connected yet (Connect in Settings)");
    for (const l of this.logins.values()) {
      if (l.tokens.status().state === "expired") continue;
      try {
        return await this.with(l, async (u) => u.tools);
      } catch (err) {
        last = err;
      }
    }
    throw last;
  }

  /** The logins a call goes to: the one reaching its account, any or every login, or a refusal saying why. */
  route(name: string, args: Record<string, unknown>): Login[] {
    const all = [...this.logins.values()];
    if (!all.length) throw new CloudflareAuthError("Cloudflare is not connected yet (Connect in Settings)");
    const working = all.filter((l) => l.tokens.status().state !== "expired");
    if (ANY_LOGIN.has(name)) return [working[0] ?? all[0]!];
    if (EVERY_LOGIN.has(name) || all.length === 1) return all;
    const account = typeof args.account_id === "string" ? args.account_id.trim() : "";
    if (!account) return all;
    const reach = all.filter((l) => l.info.accounts.some((a) => a.id === account));
    if (reach.length) return [reach.find((l) => l.tokens.status().state !== "expired") ?? reach[0]!];
    const known = all.flatMap((l) => l.info.accounts.map((a) => `${a.name} (${a.id})`));
    throw new RouteError(`No connected Cloudflare login reaches account ${account.slice(0, 64)}. Connected accounts: ${known.join(", ") || "none listed yet"}. The user can add a login in Settings.`);
  }

  /** Call a tool as the right login, or every login with the answers joined under each login's name. */
  async call(name: string, args: Record<string, unknown>, timeoutMs?: number): Promise<CallResult> {
    const targets = this.route(name, args);
    if (targets.length === 1) {
      const l = targets[0]!;
      return this.with(l, (u) => u.call(name, args, timeoutMs)).catch((err) => {
        // Name the failure by this login's own state: an expired login elsewhere must not turn an API error into "reconnect".
        if (!(err instanceof CloudflareAuthError) && l.tokens.status().state === "expired") throw new CloudflareAuthError(String((err as Error)?.message ?? err));
        throw err;
      });
    }
    const results = await Promise.all(
      targets.map((l) =>
        this.with(l, (u) => u.call(name, args, timeoutMs)).catch(
          (err): CallResult => ({ isError: true, content: [{ type: "text", text: JSON.stringify({ error: err instanceof CloudflareAuthError || l.tokens.status().state === "expired" ? "cloudflare_auth_unavailable" : "cloudflare_error", detail: String((err as Error).message).slice(0, 300) }) }] }),
        ),
      ),
    );
    return {
      content: results.flatMap((r, i) => [{ type: "text", text: `Login: ${label(targets[i]!.info)}` }, ...(r.content ?? [])]),
      ...(results.every((r) => r.isError) ? { isError: true } : {}),
    };
  }

  /**
   * Keep a new sign-in: find out whose it is and which accounts it reaches. The same Cloudflare user
   * signing in again replaces that login (a Reconnect); anyone else, or anyone Cloudflare can't name, is
   * added: a spare login can be removed in Settings, a replaced one would lose its accounts without a word.
   */
  async add(token: StoredToken): Promise<LoginInfo> {
    const conn = await this.connector(token.access_token);
    let d: Awaited<ReturnType<Logins["describe"]>> = { accounts: [] };
    try {
      d = await this.describe(conn);
    } catch (err) {
      this.log?.warn({ err: String(err).slice(0, 200) }, "couldn't tell who the new Cloudflare login is");
    } finally {
      await conn.close().catch(() => undefined);
    }
    const same = d.userId ? [...this.logins.values()].find((l) => l.info.userId === d.userId) : undefined;
    const id = same?.info.id ?? randomBytes(4).toString("hex");
    const info: LoginInfo = { id, ...(d.userId ? { userId: d.userId } : {}), ...(d.email ? { email: d.email } : {}), accounts: d.accounts.length ? d.accounts : (same?.info.accounts ?? []), addedAt: same?.info.addedAt ?? new Date().toISOString() };
    const tokens = new TokenStore(this.tokenPath(id), this.fetchImpl);
    tokens.replace(token);
    this.saveInfo(info);
    await same?.upstream?.conn.close().catch(() => undefined);
    this.logins.set(id, new Login(info, tokens));
    this.log?.info({ login: id, accounts: d.accounts.map((a) => a.name), replaced: Boolean(same) }, "Cloudflare login signed in");
    return info;
  }

  /** Forget a login: its token and info files go, and its calls stop. */
  async remove(id: string): Promise<boolean> {
    const l = this.logins.get(id);
    if (!l) return false;
    this.logins.delete(id);
    await l.upstream?.conn.close().catch(() => undefined);
    rmSync(this.tokenPath(id), { force: true });
    rmSync(join(this.dir, `${id}.info.json`), { force: true });
    return true;
  }
}
