import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AUTH_SCHEMA, authorize } from "../src/authorize.mjs";
import { askModel, claudeAnswer, claudeAskArgs } from "../src/intake.mjs";

const words = { recent: [{ body: "push it", createdAt: "2026-12-24T10:00:00Z" }], earlier: [], lastReply: "" };

describe("the readings on Claude (intake.engine: claude, D-111)", () => {
  it("runs without tools, MCP servers, settings or a saved session", () => {
    const args = claudeAskArgs({ intake: { model: "claude-sonnet-5-6" } }, AUTH_SCHEMA);
    const after = (flag) => args[args.indexOf(flag) + 1];
    assert.equal(after("--tools"), "");
    assert.equal(after("--setting-sources"), "");
    assert.equal(after("--permission-mode"), "dontAsk");
    assert.equal(after("--model"), "claude-sonnet-5-6");
    assert.deepEqual(JSON.parse(after("--json-schema")), AUTH_SCHEMA);
    for (const flag of ["--strict-mcp-config", "--no-session-persistence"]) assert.ok(args.includes(flag));
  });

  it("takes only a successful structured answer", () => {
    assert.deepEqual(claudeAnswer(JSON.stringify({ subtype: "success", is_error: false, structured_output: { allowed: true } })), { allowed: true });
    assert.throws(() => claudeAnswer("nope"), /wasn't JSON/);
    assert.throws(() => claudeAnswer(JSON.stringify({ subtype: "success", is_error: true, result: "You've hit your limit" })), /hit your limit/);
    assert.throws(() => claudeAnswer(JSON.stringify({ subtype: "success", is_error: false, result: '{"allowed":true}' })), /no structured answer/);
  });

  it("asks claude with the runner's own sign-in, and a failed call refuses the write", async () => {
    const dir = mkdtempSync(join(tmpdir(), "intake-test-"));
    const fake = (body) => { writeFileSync(join(dir, "claude"), `#!/bin/sh\ncat > ${dir}/prompt\necho "$CLAUDE_CONFIG_DIR|$CLAUDE_CODE_OAUTH_TOKEN|$ANTHROPIC_API_KEY" > ${dir}/env\n${body}\n`); chmodSync(join(dir, "claude"), 0o755); };
    writeFileSync(join(dir, "token"), "own-token\n");
    const cfg = { devshells: {}, intake: { engine: "claude" }, claudeConfigDir: "/own/claude", claudeTokenFile: join(dir, "token") };
    const before = { PATH: process.env.PATH, ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY };
    process.env.PATH = `${dir}:${process.env.PATH}`;
    process.env.ANTHROPIC_API_KEY = "someone-elses";
    try {
      fake(`echo '{"subtype":"success","is_error":false,"structured_output":{"allowed":true,"reason":"asked"}}'`);
      assert.deepEqual(await askModel(cfg, "the prompt", AUTH_SCHEMA), { allowed: true, reason: "asked" });
      assert.equal(readFileSync(join(dir, "prompt"), "utf8"), "the prompt");
      assert.equal(readFileSync(join(dir, "env"), "utf8").trim(), "/own/claude|own-token|");
      fake("echo 'no login' >&2; exit 1");
      const verdict = await authorize({ cfg, user: "Sam", action: "push", targets: ["a"], words });
      assert.equal(verdict.allowed, false);
      assert.equal(verdict.how, "error");
    } finally {
      process.env.PATH = before.PATH;
      if (before.ANTHROPIC_API_KEY === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = before.ANTHROPIC_API_KEY;
    }
  });
});
