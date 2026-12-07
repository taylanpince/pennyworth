import { useEffect, useState } from "react";
import { api, type CliLogin, type Device } from "./api";
import { CloseIcon } from "./components";
import { formatCode } from "./Pairing";
import { ago } from "./util";

/** What a CLI token may do (D-91), said where the user approves one and where they're listed. */
const SCOPE =
  "It reads the whole board and writes tasks, notes, moves and files as a local agent: what it writes never counts as your word, and it can't assign the crew or change settings.";

/**
 * Approving a CLI's sign-in (`penny login`, D-91): the link the CLI printed opens this, with the code it
 * shows. The user checks the code and the name, then approves or denies; the CLI collects its token.
 */
export function CliApprovePanel({ code, onClose }: { code: string; onClose: () => void }) {
  const [login, setLogin] = useState<CliLogin | null>(null);
  const [error, setError] = useState("");
  const [done, setDone] = useState<"approved" | "denied" | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api.cliLogin(code).then(setLogin, (e) => setError((e as Error).message));
  }, [code]);
  async function answer(approve: boolean) {
    setBusy(true);
    try {
      await api.answerCliLogin(code, approve);
      setDone(approve ? "approved" : "denied");
      history.replaceState(null, "", "/#/"); // answered: keep the code out of history
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="drawer-backdrop center" onPointerDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="help phone-panel" role="dialog" aria-label="Approve a command-line sign-in">
        <header className="row-between">
          <h2>Sign in on the command line?</h2>
          <button className="icon-btn" aria-label="Close" onClick={onClose}>
            <CloseIcon />
          </button>
        </header>
        {error && <p className="pair-error">{error}</p>}
        {!error && !login && <span className="spinner" />}
        {login && !done && login.state !== "pending" && <p className="muted">This sign-in was already answered.</p>}
        {login && !done && login.state === "pending" && (
          <>
            <p>
              <b>{login.device}</b> asks to sign in to this board with <code>penny</code>, {ago(login.createdAt) === "now" ? "just now" : `${ago(login.createdAt)} ago`}.
            </p>
            <div className="pair-code">{formatCode(code.replace(/[^A-Za-z0-9]/g, "").toUpperCase())}</div>
            <p className="muted small">Approve only if your terminal shows this same code and you started it. {SCOPE}</p>
            <div className="row-between">
              <button className="btn" disabled={busy} onClick={() => void answer(false)}>
                Deny
              </button>
              <button className="btn primary" disabled={busy} onClick={() => void answer(true)}>
                Approve
              </button>
            </div>
          </>
        )}
        {done === "approved" && <p>Approved. The terminal finishes signing in within a few seconds. You can remove it any time under Settings.</p>}
        {done === "denied" && <p>Denied. Nothing was signed in.</p>}
      </div>
    </div>
  );
}

/** Settings: the CLI tokens signed in to this board, each removable. */
export function CliTokens() {
  const [devices, setDevices] = useState<Device[] | null>(null);
  const load = () => api.devices().then((d) => setDevices(d.filter((x) => x.kind === "cli")), () => setDevices([]));
  useEffect(() => {
    void load();
  }, []);
  return (
    <section aria-labelledby="cli-title">
      <h2 className="conn-group" id="cli-title">
        Command line
      </h2>
      <p className="conn-group-note">
        Sign in with <code>penny login {location.origin}</code> and approve the code here. {SCOPE}
      </p>
      {devices && devices.length === 0 && <p className="muted small">No command-line sign-ins.</p>}
      {devices?.map((d) => (
        <div key={d.id} className="device">
          <span>{d.device}</span>
          <span className="muted small">{ago(d.lastSeen) === "now" ? "active now" : `used ${ago(d.lastSeen)} ago`}</span>
          <span className="spacer" />
          <button className="btn" onClick={() => void api.revokeDevice(d.id).then(load)}>
            Remove
          </button>
        </div>
      ))}
    </section>
  );
}
