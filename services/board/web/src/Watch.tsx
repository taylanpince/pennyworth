import { useCallback, useEffect, useState } from "react";
import { PairRequired, api } from "./api";
import { Markdown } from "./markdown";
import type { MonitorCheck, MonitorKnowledge, MonitorStatus } from "./types";
import { ago } from "./util";

// The Watch view (D-107, D-108): the attack monitor's every check, quiet ones too, with its report; open
// incidents; the phone's pause; and what Cliff has learned, with the proposals that wait for the user.

const UNTIL_RESUMED_YEAR = "9999";
type Filter = "all" | "attack" | "notable" | "failed";

/** The check's last word: the second look's when it ran and answered. A failed check has one only when a probe breached. */
const verdictOf = (c: MonitorCheck) => (c.status !== "done" ? (c.second?.status === "done" && c.second.verdict) || c.verdict || c.status : (c.second?.status === "done" && c.second.verdict) || c.verdict || "invalid");

function Verdict({ c }: { c: MonitorCheck }) {
  const v = verdictOf(c);
  const downgraded = c.verdict === "attack" && c.second?.verdict && c.second.verdict !== "attack";
  return (
    <span className={`watch-verdict ${v}`} title={downgraded ? `First look said attack; the second look (${c.second!.engine}) said ${c.second!.verdict}` : undefined}>
      {v}
      {downgraded ? "*" : ""}
    </span>
  );
}

export function WatchView({ onPairing }: { onPairing: () => void }) {
  const [checks, setChecks] = useState<MonitorCheck[]>();
  const [status, setStatus] = useState<MonitorStatus>();
  const [knowledge, setKnowledge] = useState<MonitorKnowledge[]>([]);
  const [monitorOn, setMonitorOn] = useState<boolean>();
  const [error, setError] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [open, setOpen] = useState<string>();
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const [c, s, k, a] = await Promise.all([api.monitorChecks(200), api.monitorStatus(), api.monitorKnowledge(), api.automation()]);
      setChecks(c.checks);
      setStatus(s);
      setKnowledge(k.knowledge);
      setMonitorOn(a.automation.enabled && a.automation.monitor);
      setError("");
    } catch (e) {
      if (e instanceof PairRequired) onPairing();
      else setError((e as Error).message);
    }
  }, [onPairing]);

  useEffect(() => {
    void load();
    const poll = setInterval(() => document.visibilityState === "visible" && void load(), 30_000);
    return () => clearInterval(poll);
  }, [load]);

  /** Whether it worked: a failed edit stays open, with the board's reason above. */
  async function act(fn: () => Promise<unknown>): Promise<boolean> {
    setBusy(true);
    try {
      await fn();
      await load();
      return true;
    } catch (e) {
      setError((e as Error).message);
      return false;
    } finally {
      setBusy(false);
    }
  }

  const paused = status?.pausedUntil && Date.parse(status.pausedUntil) > Date.now();
  const forever = paused && status!.pausedUntil!.startsWith(UNTIL_RESUMED_YEAR);
  const last = checks?.[0];
  const shown = (checks ?? []).filter((c) => filter === "all" || (filter === "failed" ? c.status !== "done" : verdictOf(c) === filter));
  const proposals = knowledge.filter((k) => k.status === "proposed");
  const active = knowledge.filter((k) => k.status === "active");

  return (
    <main className="agents watch">
      {error && <p role="alert">{error}</p>}

      <section className="watch-head" aria-label="The monitor">
        <div>
          <h2>Attack monitor</h2>
          <p className="muted small">
            {monitorOn === undefined ? "…" : monitorOn ? "Watching: Cliff checks Cloudflare, AWS, Google Cloud and Grafana every 30 minutes." : "Off. Turn it on in Settings → Automation."}
            {last && ` Last check ${ago(last.startedAt)} ago.`}
          </p>
        </div>
        <div className="watch-phone">
          <span>
            <b>Phone alerts</b>{" "}
            {forever ? <span className="warn">off until you resume them</span> : paused ? <span className="warn">paused until {new Date(status!.pausedUntil!).toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" })}</span> : <span className="muted">on</span>}
          </span>
          <span className="watch-actions">
            {paused ? (
              <button className="btn primary" disabled={busy} onClick={() => void act(() => api.pauseAlerts(0))}>
                Resume alerts
              </button>
            ) : (
              <>
                {[1, 12].map((h) => (
                  <button key={h} className="btn" disabled={busy} onClick={() => void act(() => api.pauseAlerts(h))} title="Checks and tasks go on; only the phone is quiet">
                    Pause {h}h
                  </button>
                ))}
                <button className="btn" disabled={busy} onClick={() => void act(() => api.pauseAlerts("untilResumed"))} title="Checks and tasks go on; the phone stays quiet until you resume">
                  Pause until I resume
                </button>
              </>
            )}
          </span>
          <QuietHoursControl value={status?.quietHours} onSaved={() => void load()} />
        </div>
      </section>

      {checks && checks.length > 0 && (
        <div className="watch-strip" aria-label="Recent checks, oldest first">
          {[...checks.slice(0, 48)].reverse().map((c) => (
            <button key={c.id} className={`watch-tick ${verdictOf(c)}`} title={`${new Date(c.startedAt).toLocaleString()}: ${verdictOf(c)}`} onClick={() => (setFilter("all"), setOpen(c.id), document.getElementById(`check-${c.id}`)?.scrollIntoView({ block: "center" }))} />
          ))}
        </div>
      )}

      {status && status.incidents.length > 0 && (
        <section className="watch-section" aria-label="Open incidents">
          <h3>Open incidents</h3>
          <ul className="watch-incidents">
            {status.incidents.map((i) => (
              <li key={i.fingerprint}>
                <a href={`#/t/${i.identifier}`}>{i.identifier}</a> <span className={i.severity === "critical" ? "warn" : undefined}>{i.severity}</span> · {i.vectors.join(", ")} on <code>{i.target}</code>
                <span className="muted"> · {i.quietNoted ? `quiet since ${ago(i.lastFindingAt)}` : `last seen ${ago(i.lastFindingAt)}`}</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {proposals.length > 0 && (
        <section className="watch-section" aria-label="Proposals to review">
          <h3>Waiting for you ({proposals.length})</h3>
          <p className="muted small">Cliff learned these, but each would make him look away from something, so it waits for your word.</p>
          {proposals.map((k) => (
            <Knowledge key={k.id} k={k}>
              <button className="btn primary" disabled={busy} onClick={() => void act(() => api.decideKnowledge(k.id, "accept"))}>
                Accept
              </button>
              <button className="btn" disabled={busy} onClick={() => void act(() => api.decideKnowledge(k.id, "reject"))}>
                Reject
              </button>
            </Knowledge>
          ))}
        </section>
      )}

      <section className="watch-section" aria-label="Checks">
        <div className="watch-log-head">
          <h3>Checks</h3>
          <nav className="memory-tabs" aria-label="Filter checks">
            {(["all", "attack", "notable", "failed"] as Filter[]).map((f) => (
              <button key={f} className={filter === f ? "on" : ""} onClick={() => setFilter(f)}>
                {f === "all" ? "All" : f === "failed" ? "Failed" : f[0]!.toUpperCase() + f.slice(1)}
              </button>
            ))}
          </nav>
        </div>
        {!checks && !error && <p role="status">Loading…</p>}
        {checks && shown.length === 0 && <p className="muted">No checks{filter === "all" ? " yet" : " like that"}.</p>}
        <ul className="watch-log">
          {shown.map((c) => (
            <CheckRow key={c.id} c={c} open={open === c.id} onToggle={() => setOpen(open === c.id ? undefined : c.id)} />
          ))}
        </ul>
      </section>

      <section className="watch-section" aria-label="What Cliff knows">
        <h3>What Cliff knows ({active.length})</h3>
        <p className="muted small">Each check gets the most useful of these. What makes detection stronger applies at once; anything that would make Cliff look away waits for you above.</p>
        {active.map((k) => (
          <Knowledge key={k.id} k={k} onSave={(e) => act(() => api.editKnowledge(k.id, e))}>
            <button className="link-btn" disabled={busy} onClick={() => confirm(`Retire ${k.id}? Cliff stops seeing it.`) && void act(() => api.decideKnowledge(k.id, "retire"))}>
              Retire
            </button>
          </Knowledge>
        ))}
      </section>
    </main>
  );
}

function CheckRow({ c, open, onToggle }: { c: MonitorCheck; open: boolean; onToggle: () => void }) {
  const [report, setReport] = useState<string>();
  const failedSources = c.check?.sources.filter((s) => s.status !== "ok") ?? [];
  return (
    <li id={`check-${c.id}`} className={`watch-check${open ? " open" : ""}`}>
      <button className="watch-check-head" aria-expanded={open} onClick={onToggle}>
        <span className="watch-time">{new Date(c.startedAt).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}</span>
        <Verdict c={c} />
        <span className="watch-summary">{c.summary ?? c.error ?? ""}</span>
      </button>
      {open && (
        <div className="watch-check-body">
          {c.second && (
            <p className="small">
              <b>Second look</b> ({c.second.engine}): {c.second.verdict ?? c.second.status}
              {c.second.summary ? ` · ${c.second.summary}` : ""}
            </p>
          )}
          {c.probes.length > 0 && (
            <ul className="small watch-probes">
              {c.probes.map((p) => (
                <li key={p.name} className={p.breached ? "breached" : undefined}>
                  <b>{p.name}</b> ({p.above !== undefined ? `above ${p.above}` : p.below !== undefined ? `below ${p.below}` : "not run"}): {p.status === "failed" ? `failed${p.error ? `: ${p.error}` : ""}` : p.breached ? "breached" : "within"}
                  {p.series.length > 0 && ` · ${p.series.map((x) => `${x.labels} ${Number(x.value.toPrecision(4))}`).join("; ")}`}
                </li>
              ))}
            </ul>
          )}
          {(c.check?.findings ?? []).map((f, i) => (
            <div key={i} className="watch-finding">
              <p>
                <b>{f.title}</b> · {f.severity}
                {f.vectors.length ? ` · ${f.vectors.join(", ")}` : ""}
                {f.target ? ` · ${f.target}` : ""}
              </p>
              {f.evidence && <pre className="watch-evidence">{f.evidence}</pre>}
            </div>
          ))}
          {failedSources.length > 0 && (
            <p className="small muted">
              Couldn't fully see: {failedSources.map((s) => `${s.name} (${s.status}${s.detail ? `: ${s.detail}` : ""})`).join("; ")}
            </p>
          )}
          {(c.learned.applied.length > 0 || c.learned.proposed.length > 0) && (
            <p className="small muted">
              Learned {[...c.learned.applied, ...c.learned.proposed].join(", ")}
              {c.learned.proposed.length ? ` (${c.learned.proposed.length} waiting for you)` : ""}
            </p>
          )}
          <p className="small muted">
            {c.engine}
            {c.model ? ` · ${c.model}` : ""} · window {new Date(c.windowFrom).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })} to {new Date(c.windowTo).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
          </p>
          {report === undefined ? (
            <button className="btn" onClick={() => void api.monitorReport(c.id).then((r) => setReport(r.report), () => setReport(""))}>
              Show Cliff's full report
            </button>
          ) : report ? (
            <Markdown text={report} prefix="" className="watch-report" />
          ) : (
            <p className="small muted">No report for this check.</p>
          )}
        </div>
      )}
    </li>
  );
}

/** The kinds an entry can be (the board's KNOWLEDGE_KINDS); severity is for signatures and scenarios. */
const KINDS = ["signature", "scenario", "query", "baseline", "source-note", "benign"];
const SEVERITIES = ["low", "high", "critical"];
type KnowledgeEdit = { kind: string; title: string; body: string; severity: string | null };

/** An entry; with onSave, the user can correct it in place (an entry that has gone stale, say). */
function Knowledge({ k, children, onSave }: { k: MonitorKnowledge; children: React.ReactNode; onSave?: (e: KnowledgeEdit) => Promise<boolean> }) {
  const [more, setMore] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<KnowledgeEdit>({ kind: k.kind, title: k.title, body: k.body, severity: k.severity });
  const set = (patch: Partial<KnowledgeEdit>) => setDraft((d) => ({ ...d, ...patch }));
  if (editing && onSave) {
    const valid = draft.title.trim().length > 0 && draft.title.trim().length <= 100 && draft.body.trim().length > 0 && draft.body.trim().length <= 4000;
    return (
      <div className="watch-knowledge">
        <p>
          <code>{k.id}</code>{" "}
          <select value={draft.kind} onChange={(e) => set({ kind: e.target.value })} aria-label="Kind">
            {KINDS.map((x) => (
              <option key={x}>{x}</option>
            ))}
          </select>{" "}
          <select value={draft.severity ?? ""} onChange={(e) => set({ severity: e.target.value || null })} aria-label="Severity">
            <option value="">no severity</option>
            {SEVERITIES.map((x) => (
              <option key={x}>{x}</option>
            ))}
          </select>
        </p>
        <input className="watch-knowledge-title" value={draft.title} maxLength={100} onChange={(e) => set({ title: e.target.value })} aria-label="Title" />
        <textarea className="watch-knowledge-body" value={draft.body} rows={6} maxLength={4000} onChange={(e) => set({ body: e.target.value })} aria-label="Body" />
        {draft.kind === "benign" && k.kind !== "benign" && <p className="small warn">Benign tells Cliff to look away from what it describes.</p>}
        <p className="small watch-knowledge-foot">
          <span className="muted">Saved as yours, and Cliff reads it from the next check.</span>
          <span className="watch-actions">
            <button className="btn" onClick={() => (setEditing(false), setDraft({ kind: k.kind, title: k.title, body: k.body, severity: k.severity }))}>
              Cancel
            </button>
            <button className="btn primary" disabled={!valid} onClick={() => void onSave(draft).then((ok) => ok && setEditing(false))}>
              Save
            </button>
          </span>
        </p>
      </div>
    );
  }
  return (
    <div className="watch-knowledge">
      <p>
        <code>{k.id}</code> <span className="muted">{k.kind}</span>
        {k.severity ? <span className={k.severity === "critical" ? " warn" : " muted"}> · {k.severity}</span> : ""} <b>{k.title}</b>
        {k.hits > 0 && <span className="muted"> · matched {k.hits}×</span>}
        {k.why && <span className="warn"> · {k.why}</span>}
      </p>
      <p className={`small${more ? "" : " watch-clamp"}`} onClick={() => setMore(!more)}>
        {k.body}
      </p>
      <p className="small muted watch-knowledge-foot">
        {k.source === "user" ? "yours" : `from ${k.source.replace(/^check:/, "check ")}`} · {ago(k.createdAt)} <span className="watch-actions">
          {onSave && (
            <button className="link-btn" onClick={() => (setDraft({ kind: k.kind, title: k.title, body: k.body, severity: k.severity }), setEditing(true))}>
              Edit
            </button>
          )}
          {children}
        </span>
      </p>
    </div>
  );
}

/** Quiet hours: only an escalation of an open incident rings; the rest waits for one morning summary. */
export function QuietHoursControl({ value, onSaved }: { value: { start: string; end: string } | null | undefined; onSaved: () => void }) {
  const [editing, setEditing] = useState(false);
  const [start, setStart] = useState(value?.start ?? "23:00");
  const [end, setEnd] = useState(value?.end ?? "07:00");
  const [error, setError] = useState("");
  async function save(q: { start: string; end: string } | null) {
    try {
      await api.setQuietHours(q);
      setEditing(false);
      setError("");
      onSaved();
    } catch (e) {
      setError((e as Error).message);
    }
  }
  if (value === undefined) return null;
  return (
    <span className="watch-quiet">
      <b>Quiet hours</b>{" "}
      {editing ? (
        <>
          <input type="time" value={start} onChange={(e) => setStart(e.target.value)} aria-label="Quiet from" /> to <input type="time" value={end} onChange={(e) => setEnd(e.target.value)} aria-label="Quiet until" />
          <button className="btn primary" onClick={() => void save({ start, end })}>
            Save
          </button>
          <button className="link-btn" onClick={() => setEditing(false)}>
            Cancel
          </button>
        </>
      ) : value ? (
        <>
          <span className="muted">
            {value.start} to {value.end}: only an escalation rings; the rest waits for a morning summary
          </span>{" "}
          <button className="link-btn" onClick={() => setEditing(true)}>
            Change
          </button>{" "}
          <button className="link-btn" onClick={() => void save(null)}>
            Turn off
          </button>
        </>
      ) : (
        <>
          <span className="muted">off: everything rings, day and night</span>{" "}
          <button className="link-btn" onClick={() => setEditing(true)}>
            Set
          </button>
        </>
      )}
      {error && <span className="warn"> {error}</span>}
    </span>
  );
}
