import { rmSync } from "node:fs";
import { DisconnectReason } from "@whiskeysockets/baileys";

// WhatsApp refuses old web clients with 405 before any QR, so the version built
// into Baileys stops working some weeks after its release. Ask for today's.
export async function currentVersion(fetchLatest) {
  try {
    const { version, isLatest } = await fetchLatest({
      signal: AbortSignal.timeout(10000),
    });
    return isLatest ? { version } : {};
  } catch {
    return {};
  }
}

// What a closed connection means. The problem is shown in Settings: a code only, never content.
export function closed(code) {
  if (code === DisconnectReason.loggedOut)
    return {
      state: "disconnected",
      problem: "WhatsApp logged this device out. Connect to link it again.",
    };
  if (code === DisconnectReason.restartRequired)
    return { state: "reconnecting", problem: null };
  return {
    state: "reconnecting",
    problem: code
      ? `WhatsApp closed the connection (code ${code}). Trying again.`
      : "WhatsApp is unreachable. Trying again.",
  };
}

// A logged-out session never works again, and while its files exist no QR is offered.
export function clearSession(dir) {
  rmSync(`${dir}/session`, { recursive: true, force: true });
}
