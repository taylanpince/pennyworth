import { existsSync, readFileSync } from "node:fs";

/**
 * The attack monitor's phone alerts (D-107): Pushover, the one module that talks to it (verify-security.sh
 * checks). A new unattended write to an outside service, the second after the backup (D-58): fixed text
 * the board built, to the user's own devices, never anything from the logs.
 */
const API = "https://api.pushover.net/1";

/** `pushover.json` in the secrets folder: { "user": "<user key>", "token": "<app token>", "sound"?: "siren" }. */
export function pushoverCredentials(file) {
  if (!file || !existsSync(file)) return undefined;
  try {
    const c = JSON.parse(readFileSync(file, "utf8"));
    const ok = (v) => typeof v === "string" && /^[A-Za-z0-9]{20,40}$/.test(v);
    return ok(c.user) && ok(c.token) ? { user: c.user, token: c.token, sound: typeof c.sound === "string" && /^[a-z0-9_]{1,30}$/.test(c.sound) ? c.sound : "siren" } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Send one alert. Emergency: priority 2, repeated every minute for an hour until acknowledged, with a
 * receipt to poll; normal: priority 0, no sound override. Returns { receipt } (emergency) or {}.
 */
export async function sendAlert(creds, { kind, message, url }, fetchImpl = fetch) {
  const body = new URLSearchParams({ token: creds.token, user: creds.user, title: "Pennyworth", message: String(message).slice(0, 250) });
  if (url) body.set("url", url), body.set("url_title", "Open the task");
  if (kind === "emergency") body.set("priority", "2"), body.set("retry", "60"), body.set("expire", "3600"), body.set("sound", creds.sound);
  const res = await fetchImpl(`${API}/messages.json`, { method: "POST", body, signal: AbortSignal.timeout(20_000) });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.status !== 1) throw new Error(`Pushover answered ${res.status}${Array.isArray(json.errors) ? `: ${json.errors.join("; ").slice(0, 200)}` : ""}`);
  return typeof json.receipt === "string" ? { receipt: json.receipt } : {};
}

/** Whether Pushover takes this user key with this app token (its cheapest real call): true, or throws why not. */
export async function validatePushover(creds, fetchImpl = fetch) {
  const res = await fetchImpl(`${API}/users/validate.json`, { method: "POST", body: new URLSearchParams({ token: creds.token, user: creds.user }), signal: AbortSignal.timeout(15_000) });
  const json = await res.json().catch(() => ({}));
  if (res.ok && json.status === 1) return true;
  const why = Array.isArray(json.errors) ? json.errors.join("; ").slice(0, 200) : `it answered ${res.status}`;
  throw new Error(res.status >= 500 ? `Pushover answered ${res.status}` : `Pushover didn't accept them: ${why}`);
}

/** An emergency alert's state: { acknowledgedAt } once acknowledged, { expired } after its hour, else {}. */
export async function receiptState(creds, receipt, fetchImpl = fetch) {
  if (!/^[A-Za-z0-9]{10,64}$/.test(receipt)) throw new Error("bad receipt");
  const res = await fetchImpl(`${API}/receipts/${receipt}.json?token=${encodeURIComponent(creds.token)}`, { signal: AbortSignal.timeout(20_000) });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.status !== 1) throw new Error(`Pushover answered ${res.status}`);
  if (json.acknowledged === 1) return { acknowledgedAt: new Date(Number(json.acknowledged_at) * 1000).toISOString() };
  if (json.expired === 1) return { expired: true };
  return {};
}
