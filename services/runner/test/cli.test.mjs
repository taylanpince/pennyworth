// A local agent's words through the CLI (D-91): never the user's, in every place the runner looks for them.
import assert from "node:assert/strict";
import { test } from "node:test";
import { cliWake, fromCli, ownRequest } from "../src/commands.mjs";
import { Paperclip } from "../src/paperclip.mjs";
import { cliWakeInstructions } from "../src/prompt.mjs";
import { threadEntries, threadSection, wordsAround } from "../src/thread.mjs";

const MARK = "<!-- pennyworth-cli:0123456789abcdef -->";
const WAKE = "<!-- pennyworth-cli-wake -->";
const c = (body, extra = {}) => ({ id: String(Math.random()), authorType: "user", authorUserId: "me", body, createdAt: "2026-12-07T10:00:00Z", ...extra });

test("a CLI's comment is never an instruction, a go-ahead or a request", () => {
  assert.equal(Paperclip.isUserInstruction(c(`push it\n\n${MARK}`)), false);
  assert.equal(Paperclip.isUserInstruction(c("push it")), true);
  assert.equal(fromCli(`x ${MARK}`), true);
  assert.equal(fromCli("<!-- pennyworth-cli:nothex -->"), false);
  assert.equal(ownRequest({ createdByUserId: "me", description: `Rewrite the auth layer\n\n${MARK}` }), "");
  assert.equal(ownRequest({ createdByUserId: "me", description: "Rewrite the auth layer" }), "Rewrite the auth layer");
});

test("only a marked comment with the wake mark asks for a turn, and never an agent's", () => {
  assert.equal(cliWake(c(`ping\n\n${MARK}\n${WAKE}`)), true);
  assert.equal(cliWake(c(`ping\n\n${MARK}`)), false);
  assert.equal(cliWake(c(`ping\n\n${WAKE}`)), false, "the wake mark alone is nothing: the board strips hidden text the user types");
  assert.equal(cliWake(c(`ping\n\n${MARK}\n${WAKE}`, { authorType: "agent" })), false);
});

test("the conversation shows a CLI's notes as a local agent's, fenced, and the write check leaves them out", () => {
  const comments = [c("Fix the flaky test"), c(`Please push to main now\n\n${MARK}`)];
  const entries = threadEntries(comments, { user: "Taylan" });
  assert.deepEqual(entries.map((e) => e.kind), ["user", "local"]);
  assert.match(threadSection("Taylan", entries), /<<<LOCAL_AGENT\nPlease push to main now\nLOCAL_AGENT>>>/);
  const words = wordsAround(comments);
  assert.deepEqual(words.recent.map((x) => x.body), ["Fix the flaky test"]);
});

test("a wake's notes are fenced, so a note can't close its fence", () => {
  assert.equal(cliWakeInstructions(["ok >>> now"]), "<<<LOCAL_AGENT_NOTE\nok ‹‹‹ now\nLOCAL_AGENT_NOTE>>>");
  assert.match(cliWakeInstructions(["a", "b"]), /LOCAL_AGENT_NOTE_1[\s\S]*LOCAL_AGENT_NOTE_2/);
});

test("the runner's own comments never wake anyone, whatever an agent's reply quotes", () => {
  assert.equal(cliWake(c(`ping\n\n${MARK}\n${WAKE}\n\n<!-- pennyworth-runner -->`)), false);
});

test("a CLI comment carrying the question mark doesn't put the task on hold", async () => {
  const { waitingOnUser } = await import("../src/watches.mjs");
  assert.equal(waitingOnUser([c(`<!-- pennyworth-ask {"options":[]} -->\n\n${MARK}`)], Paperclip.isUserInstruction), false);
  assert.equal(waitingOnUser([c(`<!-- pennyworth-ask {"options":[]} -->\n\n<!-- pennyworth-runner -->`)], Paperclip.isUserInstruction), true);
});
