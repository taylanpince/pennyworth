import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearSession, closed, currentVersion } from "../src/session.mjs";

test("connects with WhatsApp's current web version", async () => {
  let options;
  const version = await currentVersion(async (o) => {
    options = o;
    return { version: [2, 3000, 99], isLatest: true };
  });
  assert.deepEqual(version, { version: [2, 3000, 99] });
  assert.ok(options.signal instanceof AbortSignal);
});
test("falls back to the library's version when the lookup fails", async () => {
  assert.deepEqual(
    await currentVersion(async () => ({ version: [1, 2, 3], isLatest: false })),
    {},
  );
  assert.deepEqual(
    await currentVersion(async () => {
      throw new Error("offline");
    }),
    {},
  );
});
test("only a logout ends the session; every other close retries and says why", () => {
  assert.equal(closed(401).state, "disconnected");
  assert.match(closed(401).problem, /link/i);
  assert.equal(closed(405).state, "reconnecting");
  assert.match(closed(405).problem, /405/);
  assert.match(closed(undefined).problem, /unreachable/i);
  // Normal right after a QR scan: not a problem to show.
  assert.deepEqual(closed(515), { state: "reconnecting", problem: null });
});
test("a dead session is cleared, the messages beside it stay", () => {
  const dir = mkdtempSync(join(tmpdir(), "wa-"));
  mkdirSync(join(dir, "session"));
  writeFileSync(join(dir, "session", "creds.json"), "{}");
  writeFileSync(join(dir, "messages.sqlite"), "x");
  clearSession(dir);
  assert.equal(existsSync(join(dir, "session", "creds.json")), false);
  assert.equal(existsSync(join(dir, "messages.sqlite")), true);
  clearSession(dir);
});
