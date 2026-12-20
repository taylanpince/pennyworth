import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "./api";
import { TelegramSignIn } from "./components";
import { CliTokens } from "./Cli";
import { ConnectionPanel } from "./Connections";
import type { Automation, AutomationView, Connection, Connections, ConnectionState, MonitorStatus, SignInSession } from "./types";
import { QuietHoursControl } from "./Watch";
import { WhatsAppPanel } from "./WhatsApp";

const STATE_LABEL: Record<ConnectionState, string> = { ok: "Connected", attention: "Needs attention", off: "Not connected", unset: "Not set up", unknown: "Unknown" };

function ago(iso: string | undefined | null): string {
  if (!iso) return "";
  const min = Math.round((Date.now() - Date.parse(iso)) / 60_000);
  return min < 1 ? "just now" : min < 60 ? `${min} min ago` : min < 48 * 60 ? `${Math.round(min / 60)} h ago` : new Date(iso).toLocaleDateString();
}

/**
 * Settings: what the crew does on its own, the attack monitor, and every connection Pennyworth has
 * (D-36…D-108), by what it's for, with what needs you first. Board sign-ins happen right here; the
 * runner makes the server's own (D-66), with the terminal command as a fallback.
 */
export function SettingsPage({ canConnect }: { canConnect: boolean }) {
  const [data, setData] = useState<Connections>();
  const [error, setError] = useState("");
  const [checking, setChecking] = useState(false);
  const live = useRef(true);
  const load = useCallback(async () => {
    try {
      const d = await api.connections();
      if (live.current) (setData(d), setError(""));
      return d;
    } catch (err) {
      if (live.current) setError((err as Error).message);
    }
  }, []);
  useEffect(() => {
    live.current = true;
    void load();
    const t = setInterval(() => void load(), 30_000);
    return () => ((live.current = false), clearInterval(t));
  }, [load]);

  async function checkNow() {
    setChecking(true);
    try {
      const before = serverCheckedAt(await api.checkConnections());
      // The runner picks the request up within 30 seconds and checks in about one; wait for its answer.
      for (let i = 0; i < 24 && live.current; i++) {
        await new Promise((r) => setTimeout(r, 5_000));
        const d = await load();
        if (d && serverCheckedAt(d) !== before) break;
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      if (live.current) setChecking(false);
    }
  }

  const list = data?.connections ?? [];
  const count = (st: ConnectionState) => list.filter((c) => c.state === st).length;
  const serverAt = data && serverCheckedAt(data);
  // What's broken first, open; everything else by purpose, one line each.
  const attention = list.filter((c) => c.state === "attention" || c.state === "off");
  // A card is in one place: needing you, or with the others of its kind.
  const settled = (c: Connection) => !attention.includes(c);
  const card = (c: Connection, open = false) => <ConnectionCard key={c.id} c={c} canConnect={canConnect} bannerHidden={Boolean(data?.hiddenBanners?.[c.id])} onChange={() => void load()} defaultOpen={open} />;
  const nav = [
    ...(attention.length ? [{ id: "attention", title: `Needs attention (${attention.length})` }] : []),
    { id: "automation", title: "Automation" },
    { id: "monitor", title: "Attack monitor" },
    ...CONNECTION_SECTIONS.map((x) => ({ id: x.id, title: x.title })),
    { id: "devices", title: "Devices and CLI" },
  ];
  return (
    <main className="settings-page" aria-labelledby="settings-title">
      <header className="settings-page-heading">
        <div>
          <h1 id="settings-title">Settings</h1>
          {data && (
            <p className="settings-summary" role="status">
              <span>
                <b>{count("ok")}</b> connected
              </span>
              {attention.length > 0 && (
                <span className="warn">
                  <b>{attention.length}</b> {attention.length === 1 ? "needs" : "need"} you
                </span>
              )}
              {count("unset") > 0 && (
                <span>
                  <b>{count("unset")}</b> not set up
                </span>
              )}
              <span>{serverAt ? `server checked ${ago(serverAt)}` : data.runnerSeenAt ? "" : "the runner hasn't reported yet"}</span>
            </p>
          )}
        </div>
        <div className="settings-actions">
          <button className="btn" onClick={() => void checkNow()} disabled={checking || !data} title="Ask the runner to check the server's sign-ins now (it does every 15 minutes)">
            {checking ? "Checking…" : "Check now"}
          </button>
          <a className="btn" href="#/">
            Back to board
          </a>
        </div>
      </header>
      {error && <p role="alert">{error}</p>}
      <div className="settings-layout">
        <nav className="settings-nav" aria-label="Settings sections">
          {nav.map((n) => (
            <a key={n.id} href={`#/settings`} className={n.id === "attention" ? "warn" : undefined} onClick={(e) => (e.preventDefault(), document.getElementById(`settings-${n.id}`)?.scrollIntoView({ behavior: "smooth", block: "start" }))}>
              {n.title}
            </a>
          ))}
        </nav>
        <div className="settings-content">
          {!data && !error && <p role="status">Loading connections…</p>}
          {attention.length > 0 && (
            <section id="settings-attention" className="settings-section attention" aria-labelledby="settings-attention-title">
              <h2 id="settings-attention-title">Needs attention</h2>
              <div className="conn-list">{attention.map((c) => card(c, true))}</div>
            </section>
          )}
          <section id="settings-automation" className="settings-section">
            <AutomationSettings />
          </section>
          <section id="settings-monitor" className="settings-section" aria-labelledby="settings-monitor-title">
            <h2 id="settings-monitor-title">Attack monitor</h2>
            <p className="settings-note">Cliff checks Cloudflare, AWS, Google Cloud and Grafana every 30 minutes once it's on under Automation. An attack opens an Urgent task and wakes your phone. Every check, with its report, is in the board's <a href="#/watch" onClick={() => setTimeout(() => location.reload())}>Watch view</a>.</p>
            <MonitorSettings pushover={list.find((c) => c.id === "pushover" && settled(c))} card={card} />
          </section>
          {data &&
            CONNECTION_SECTIONS.map((x) => {
              const cards = list.filter((c) => c.section === x.id && settled(c));
              return cards.length ? (
                <section key={x.id} id={`settings-${x.id}`} className="settings-section" aria-labelledby={`settings-${x.id}-title`}>
                  <h2 id={`settings-${x.id}-title`}>{x.title}</h2>
                  <p className="settings-note">{x.note}</p>
                  <div className="conn-list">{cards.map((c) => card(c))}</div>
                </section>
              ) : null;
            })}
          <section id="settings-devices" className="settings-section">
            <CliTokens />
          </section>
        </div>
      </div>
    </main>
  );
}

/** The connections by what they're for. Pushover lives with the attack monitor. */
const CONNECTION_SECTIONS: { id: Connection["section"]; title: string; note: string }[] = [
  { id: "infrastructure", title: "Infrastructure", note: "Read-only access to the clouds, for the Engineers and the attack monitor." },
  { id: "work", title: "Work tools", note: "Code, tickets, CI and data." },
  { id: "messages", title: "Messages and documents", note: "Where tasks come from, and what Alfred and Ursula read." },
  { id: "engines", title: "AI engines", note: "The sign-ins the crew runs on." },
];

/** Pause the phone, see open incidents, and Pushover's card with a test. */
function MonitorSettings({ pushover, card }: { pushover?: Connection; card: (c: Connection, open?: boolean) => React.ReactNode }) {
  const [status, setStatus] = useState<MonitorStatus>();
  const [busy, setBusy] = useState(false);
  const [test, setTest] = useState("");
  const live = useRef(true);
  const load = useCallback(() => api.monitorStatus().then((s) => live.current && setStatus(s), () => undefined), []);
  useEffect(() => {
    live.current = true;
    void load();
    return () => void (live.current = false);
  }, [load]);
  const paused = status?.pausedUntil && Date.parse(status.pausedUntil) > Date.now();
  const forever = paused && status!.pausedUntil!.startsWith("9999");
  async function pause(hours: number | "untilResumed") {
    setBusy(true);
    try {
      await api.pauseAlerts(hours);
      await load();
    } finally {
      setBusy(false);
    }
  }
  async function sendTest() {
    setTest("Sending…");
    try {
      await api.startSignIn("pushover-test");
      for (let i = 0; i < 20 && live.current; i++) {
        await new Promise((r) => setTimeout(r, 1_500));
        if (!live.current) return;
        const { session } = await api.signIn("pushover-test");
        if (session && (session.status === "done" || session.status === "failed")) return setTest(session.message ?? (session.status === "done" ? "Sent." : "It didn't go."));
      }
      setTest("The runner didn't answer; is it running?");
    } catch (err) {
      setTest((err as Error).message);
    }
  }
  return (
    <div className="monitor-settings">
      <div className="monitor-row">
        <span>
          <b>Phone alerts</b> {forever ? <span className="warn">off until you resume them</span> : paused ? <span className="warn">paused until {new Date(status!.pausedUntil!).toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" })}</span> : <span className="muted">on</span>}
        </span>
        <span className="monitor-actions">
          {paused ? (
            <button className="btn" disabled={busy} onClick={() => void pause(0)}>
              Resume
            </button>
          ) : (
            <>
              {[1, 12].map((h) => (
                <button key={h} className="btn" disabled={busy} onClick={() => void pause(h)} title="Checks and tasks go on; only the phone is quiet">
                  Pause {h}h
                </button>
              ))}
              <button className="btn" disabled={busy} onClick={() => void pause("untilResumed")} title="Checks and tasks go on; the phone stays quiet until you resume">
                Pause until I resume
              </button>
            </>
          )}
          {pushover?.state === "ok" && (
            <button className="btn" onClick={() => void sendTest()}>
              Send test
            </button>
          )}
        </span>
      </div>
      <div className="monitor-row">
        <QuietHoursControl value={status?.quietHours} onSaved={() => void load()} />
      </div>
      {test && <p className="settings-note" role="status">{test}</p>}
      {status && status.incidents.length > 0 && (
        <ul className="monitor-incidents">
          {status.incidents.map((i) => (
            <li key={i.fingerprint}>
              <a href={`#/t/${i.identifier}`}>{i.identifier}</a> <span className={i.severity === "critical" ? "warn" : undefined}>{i.severity}</span> · {i.vectors.join(", ")} on <code>{i.target}</code>
              <span className="muted"> · {i.quietNoted ? `quiet since ${ago(i.lastFindingAt)}` : `last seen ${ago(i.lastFindingAt)}`}</span>
            </li>
          ))}
        </ul>
      )}
      {pushover && <div className="conn-list">{card(pushover, pushover.state !== "ok")}</div>}
    </div>
  );
}

/** What stops when an account goes, per proxy that holds several. */
const REMOVE_WARNING: Record<string, string> = {
  jira: "Alfred, Ursula and the Engineers stop reaching its sites until you add it again.",
  cloudflare: "Alfred, the Engineers and the attack monitor stop reaching its Cloudflare accounts until you add it again.",
};

/** Sign one Jira account (D-69) or Cloudflare login out, after asking: what it reached stops working for every agent. */
async function removeAccount(c: Connection, id: string, label: string, onChange: () => void) {
  if ((c.id !== "jira" && c.id !== "cloudflare") || !confirm(`Remove ${label}? ${REMOVE_WARNING[c.id]}`)) return;
  try {
    await api.removeAccount(c.id, id);
  } catch (err) {
    alert(`Couldn't remove it: ${(err as Error).message}`);
  }
  onChange();
}

const serverCheckedAt = (d: Connections) => d.connections.find((c) => c.group === "server" && c.checkedAt)?.checkedAt;

function ConnectionCard({ c, canConnect, bannerHidden, onChange, defaultOpen = false }: { c: Connection; canConnect: boolean; bannerHidden: boolean; onChange: () => void; defaultOpen?: boolean }) {
  const [open, setOpen] = useState(false);
  // One line until opened: the name, its state and who it's signed in as; the rest on demand.
  const [details, setDetails] = useState(defaultOpen);
  const a = c.action;
  const verb = c.state === "ok" || c.state === "attention" ? "Reconnect" : c.state === "unset" ? "Set up" : "Connect";
  let side: React.ReactNode = null;
  if (a.kind === "connect") {
    side = canConnect ? (
      <a className={`btn${c.state === "attention" || c.state === "off" ? " primary" : ""}`} href={a.href}>
        {a.multiple && c.accounts.length ? "Add account" : verb}
      </a>
    ) : (
      // Away from the laptop's loopback address, the sign-in finishes by pasting its last address (D-92).
      <button className={`btn${!open && (c.state === "attention" || c.state === "off") ? " primary" : ""}`} aria-expanded={open} onClick={() => setOpen(!open)}>
        {open ? "Close" : a.multiple && c.accounts.length ? "Add account" : verb}
      </button>
    );
  } else {
    const label = a.kind === "signin" ? verb : a.kind === "panel" ? (c.state === "ok" ? (c.id === "google" ? "Manage" : verb) : verb) : a.kind === "setup" || c.state === "unset" ? "How to set up" : c.state === "ok" || c.state === "attention" ? "How to reconnect" : "How to connect";
    side = (
      <button className={`btn${!open && (c.state === "attention" || c.state === "off") ? " primary" : ""}`} aria-expanded={open} onClick={() => setOpen(!open)}>
        {open ? "Close" : label}
      </button>
    );
  }
  const accountsAttention = c.accounts.some((x) => x.state === "attention");
  return (
    <section className="conn" aria-labelledby={`conn-${c.id}`}>
      <div className="conn-head">
        <span className={`conn-dot ${c.state}`} aria-hidden="true" />
        <div className="conn-main">
          <div className="conn-title">
            <h3 id={`conn-${c.id}`}>
              <button className="conn-toggle" aria-expanded={details} onClick={() => setDetails(!details)}>
                {c.name}
              </button>
            </h3>
            <span className={`conn-state ${c.state}`}>
              {STATE_LABEL[c.state]}
              {c.state !== "ok" && c.since ? ` since ${ago(c.since)}` : ""}
            </span>
            {!details && c.accounts.length > 0 && <span className="conn-summary">{c.accounts.length === 1 ? c.accounts[0]!.label : `${c.accounts.length} accounts`}</span>}
          </div>
          {details && c.accounts.length > 0 && (
            <ul className="conn-accounts">
              {c.accounts.map((x) => (
                <li key={x.label} className={x.state === "attention" ? "attention" : undefined}>
                  <span>{x.label}</span>
                  {x.primary && <span className="muted">· primary</span>}
                  {(x.state !== "ok" || accountsAttention) && x.state !== c.state && <span>· {STATE_LABEL[x.state].toLowerCase()}</span>}
                  {x.detail && x.state !== "ok" && <span className="muted">· {x.detail}</span>}
                  {a.kind === "connect" && a.multiple && x.id && canConnect && (
                    <>
                      {x.state === "attention" && (
                        <a className="link-btn" href={a.href} title="Sign in as this account again">
                          Reconnect
                        </a>
                      )}
                      <button className="link-btn" onClick={() => void removeAccount(c, x.id!, x.label, onChange)}>
                        Remove
                      </button>
                    </>
                  )}
                </li>
              ))}
            </ul>
          )}
          {details && bannerHidden && c.state !== "ok" && (
            <p className="conn-note">
              Its banner on the board is hidden until this changes.{" "}
              <button className="link-btn" onClick={() => void api.showBanner(c.id).then(onChange, () => undefined)}>
                Show it again
              </button>
            </p>
          )}
          {details && c.detail && c.state !== "ok" && <p className={`conn-detail${c.state === "unset" || c.state === "off" || c.state === "unknown" ? " muted" : ""}`}>{c.detail}</p>}
          {details && (
            <p className="conn-purpose">
              {c.purpose} For {c.usedBy}.
            </p>
          )}
        </div>
        {/* A working connection's action waits until it's opened: one line each, and no row of buttons on the phone. */}
        {(c.state !== "ok" || details || open) && <div className="conn-side">{side}</div>}
      </div>
      {open && (
        <div className="conn-body">
          {a.kind === "panel" && a.panel === "google" && <ConnectionPanel provider="google" bare onChange={onChange} />}
          {a.kind === "panel" && a.panel === "slack" && <ConnectionPanel provider="slack" bare onChange={onChange} />}
          {a.kind === "panel" && a.panel === "whatsapp" && <WhatsAppPanel />}
          {a.kind === "panel" &&
            a.panel === "telegram" &&
            (canConnect ? (
              <TelegramSignIn className="conn-telegram" fieldClassName="connection-field" onDone={() => (setOpen(false), onChange())} onCancel={() => setOpen(false)} />
            ) : (
              <p className="conn-note">Telegram's sign-in only works on the server's own address: run <code>ssh -N -L 3120:127.0.0.1:3120 taylan@pennyworth</code> on your laptop, then open http://127.0.0.1:3120/#/settings.</p>
            ))}
          {a.kind === "connect" && !canConnect && <PasteSignIn provider={c.id} name={c.name} onDone={() => (setOpen(false), onChange())} />}
          {a.kind === "signin" && <SignInFlow provider={a.provider} name={c.name} command={a.command} note={a.note} onDone={onChange} onClose={() => setOpen(false)} />}
          {a.kind === "command" && <Command command={a.command} note={a.note} />}
          {a.kind === "setup" && <p className="conn-note">{a.note}</p>}
        </div>
      )}
    </section>
  );
}

/**
 * Sign in from any of your devices (D-92): the provider's page opens in a new tab and, once you approve, sends
 * that tab to the board's loopback address, which doesn't load here. Its address carries the sign-in, so you paste it back.
 */
function PasteSignIn({ provider, name, onDone }: { provider: string; name: string; onDone: () => void }) {
  const [url, setUrl] = useState("");
  const [callback, setCallback] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  async function start() {
    setBusy(true);
    setError("");
    try {
      const r = await api.startPasteSignIn(provider);
      setUrl(r.url);
      setCallback("");
      window.open(r.url, "_blank", "noopener");
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function finish(e: React.FormEvent) {
    e.preventDefault();
    if (!callback.trim()) return;
    setBusy(true);
    setError("");
    try {
      await api.finishPasteSignIn(provider, callback.trim());
      onDone();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="signin">
      {!url ? (
        <>
          <p className="conn-note">{name}'s sign-in opens in a new tab. When you've approved it, that tab ends on a 127.0.0.1 page that doesn't load: copy its whole address and paste it here.</p>
          <button className="btn primary" disabled={busy} onClick={() => void start()}>
            {busy ? "Starting…" : `Sign in to ${name}`}
          </button>
        </>
      ) : (
        <form onSubmit={(e) => void finish(e)}>
          <p className="conn-note">
            Approve access in the tab that opened (or <a href={url} target="_blank" rel="noreferrer">open it again</a>). Then copy the address of the page it ends on, starting http://127.0.0.1:3120, and paste it below within ten minutes.
          </p>
          <label className="connection-field">
            Address of the last page
            <input type="text" value={callback} onChange={(e) => setCallback(e.target.value)} autoComplete="off" spellCheck={false} placeholder="http://127.0.0.1:3120/…?code=…&state=…" />
          </label>
          <button className="btn primary" type="submit" disabled={busy || !callback.trim()}>
            {busy ? "Connecting…" : "Finish"}
          </button>{" "}
          <button className="btn" type="button" disabled={busy} onClick={() => void start()}>
            Start again
          </button>
        </form>
      )}
      {error && <p role="alert">{error}</p>}
    </div>
  );
}

function Command({ command, note }: { command: string; note?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <>
      <div className="conn-cmd">
        <code>{command}</code>
        <button
          className="btn"
          onClick={() =>
            void navigator.clipboard?.writeText(command).then(
              () => (setCopied(true), setTimeout(() => setCopied(false), 1500)),
              () => undefined,
            )
          }
        >
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
      <p className="conn-note">{note ?? "Or run it in a terminal in the Pennyworth folder on the server (ssh taylan@pennyworth)."}</p>
    </>
  );
}

/**
 * A sign-in the runner makes on the server (D-66): it starts the tool's own login, and this shows
 * what to do: open the link, enter the code there, or paste back what the page shows.
 */
function SignInFlow({ provider, name, command, note, onDone, onClose }: { provider: string; name: string; command: string; note?: string; onDone: () => void; onClose: () => void }) {
  const [session, setSession] = useState<SignInSession | null>(null);
  const [error, setError] = useState("");
  const [answer, setAnswer] = useState("");
  const [busy, setBusy] = useState(false);
  const [terminal, setTerminal] = useState(false);
  const live = useRef(true);
  const finished = (s: SignInSession | null) => !s || s.status === "done" || s.status === "failed" || s.status === "cancelled";

  async function start() {
    setError("");
    setSession(null);
    try {
      setSession((await api.startSignIn(provider)).session);
    } catch (err) {
      setError((err as Error).message);
    }
  }
  useEffect(() => {
    live.current = true;
    void start();
    return () => {
      live.current = false;
    };
  }, [provider]);
  // Follow the runner's progress while the sign-in is open.
  useEffect(() => {
    if (finished(session)) return;
    const t = setInterval(async () => {
      try {
        const r = await api.signIn(provider);
        if (!live.current) return;
        setSession(r.session);
        if (r.session?.status === "done") onDone();
      } catch {}
    }, 1_500);
    return () => clearInterval(t);
  }, [provider, session?.status]);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!answer.trim()) return;
    setBusy(true);
    try {
      setSession((await api.answerSignIn(provider, answer.trim())).session);
      setAnswer("");
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function cancel() {
    await api.cancelSignIn(provider).catch(() => undefined);
    onClose();
  }

  const s = session;
  return (
    <div className="signin">
      {error && <p role="alert">{error}</p>}
      {!s && !error && <p className="conn-note" role="status">Starting…</p>}
      {s && s.status !== "done" && s.status !== "failed" && s.status !== "cancelled" && (
        <>
          {s.url && (
            <p className="signin-step">
              <span className="signin-n">1</span>
              <a className="btn primary" href={s.url} target="_blank" rel="noreferrer">
                Open {name} sign-in
              </a>
            </p>
          )}
          {s.code && (
            <p className="signin-step">
              <span className="signin-n">2</span>
              <span>
                Enter this code there: <CopyCode code={s.code} />
              </span>
            </p>
          )}
          {s.prompt && (
            <form className="signin-step" onSubmit={submit}>
              <span className="signin-n">{s.url ? 2 : 1}</span>
              <label className="connection-field signin-field">
                <span>{s.prompt.label}</span>
                <input autoFocus type={s.prompt.secret ? "password" : "text"} autoComplete="off" spellCheck={false} value={answer} onChange={(e) => setAnswer(e.target.value)} disabled={busy} />
              </label>
              <button className="btn primary" type="submit" disabled={busy || !answer.trim()}>
                {busy ? "…" : "Continue"}
              </button>
            </form>
          )}
          <p className="conn-note" role="status">
            {s.message ?? (s.code && !s.prompt ? "Waiting for you to approve it there. This page updates by itself." : s.url && !s.prompt ? "Waiting for the sign-in to finish…" : "")}
          </p>
          <p>
            <button className="btn" onClick={() => void cancel()}>
              Cancel
            </button>
          </p>
        </>
      )}
      {s?.status === "done" && (
        <p className="signin-ok" role="status">
          {s.message ?? "Connected."}
        </p>
      )}
      {(s?.status === "failed" || s?.status === "cancelled") && (
        <>
          <p role="alert">{s.message}</p>
          <p>
            <button className="btn" onClick={() => void start()}>
              Try again
            </button>
          </p>
        </>
      )}
      <p className="conn-note">
        <button className="link-btn" onClick={() => setTerminal(!terminal)} aria-expanded={terminal}>
          {terminal ? "Hide" : "Or sign in from a terminal"}
        </button>
      </p>
      {terminal && <Command command={command} note={note} />}
    </div>
  );
}

function CopyCode({ code }: { code: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <>
      <code className="signin-code">{code}</code>{" "}
      <button className="btn" onClick={() => void navigator.clipboard?.writeText(code).then(() => (setCopied(true), setTimeout(() => setCopied(false), 1500)), () => undefined)}>
        {copied ? "Copied" : "Copy"}
      </button>
    </>
  );
}

/** The parts of the automation (D-75), each with what it does in a line. */
const AUTOMATION_PARTS: { key: Exclude<keyof Automation, "enabled">; name: string; what: string }[] = [
  { key: "prWatches", name: "Act on reviews", what: "New reviews, comments and failed checks on the crew's own PRs start the author's next turn." },
  { key: "crossReview", name: "Cross-model review", what: "Linus reviews each of the crew's PRs on a model from another family; blocking findings go back to the author." },
  { key: "followUps", name: "Follow-ups, Slack and Primer", what: "Agents come back when they said they would, and when the task's Slack thread or Primer document gets new replies." },
  { key: "supervisor", name: "Supervisor", what: "Margaret reviews the whole board every two hours and puts the crew on what's likely to come to something. On tasks from other people's words, PRs and Primer documents wait for you." },
  { key: "monitor", name: "Attack monitor", what: "Cliff reads Cloudflare, AWS, Google Cloud and Grafana every 30 minutes for attacks, and learns from each check. Off until you turn it on here." },
];

/** The automation switch: off unless turned on; what the user sets here wins over the runner's config. */
function AutomationSettings() {
  const [view, setView] = useState<AutomationView>();
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    api.automation().then(setView, (err) => setError((err as Error).message));
  }, []);
  async function save(next: Automation) {
    setSaving(true);
    try {
      setView(await api.setAutomation(next));
      setError("");
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  }
  const a = view?.automation;
  return (
    <section className="automation" aria-labelledby="automation-title">
      <h2 className="conn-group" id="automation-title">
        Automation
      </h2>
      <p className="conn-group-note">
        The crew acting without being asked. The write gates stay as they are: nothing goes to GitHub, Slack or anywhere else on its own beyond draft PRs of the crew's own work, and questions wait for you.
        {view?.source === "config" && " Set by the runner's config until you change it here."}
      </p>
      {error && <p role="alert">{error}</p>}
      {!a ? (
        !error && <p role="status">Loading…</p>
      ) : (
        <div className="automation-card">
          <label className="automation-master">
            <input type="checkbox" checked={a.enabled} disabled={saving} onChange={(e) => void save({ ...a, enabled: e.target.checked })} />
            <span>
              <b>{a.enabled ? "On" : "Off"}</b> {a.enabled ? "the crew keeps going on its own, as set below" : "the crew only works when you ask"}
            </span>
          </label>
          <ul className="automation-parts">
            {AUTOMATION_PARTS.map((p) => (
              <li key={p.key}>
                <label>
                  <input type="checkbox" checked={a[p.key]} disabled={saving || !a.enabled} onChange={(e) => void save({ ...a, [p.key]: e.target.checked })} />
                  <span>
                    <b>{p.name}</b>
                    <span className="muted small">{p.what}</span>
                  </span>
                </label>
              </li>
            ))}
          </ul>
          {!view.runnerSeenAt && <p className="muted small">The runner hasn't reported since the board started; it picks this up within a minute of its next poll.</p>}
        </div>
      )}
    </section>
  );
}
