import assert from "node:assert/strict";
import { connect } from "node:net";
import { homedir } from "node:os";
import { describe, it } from "node:test";
import { leakIn, leaksInternal } from "../src/describe.mjs";
import { isMaintainerRole, MAINTAINER_TOOLS, maintainerGhRefusal } from "../src/maintainer.mjs";
import { startRepoHelper } from "../src/repohelper.mjs";

const REPO = "taylanpince/pennyworth";

describe("the maintainer (D-88)", () => {
  it("is a runner role with the maintainer workflow, and has no merge, other repositories, tasks or memory", () => {
    assert.ok(isMaintainerRole({ metadata: { runnerEngine: true, role: { workflow: "maintainer" } } }));
    assert.ok(!isMaintainerRole({ metadata: { runnerEngine: true, role: { workflow: "cad" } } }));
    assert.ok(!isMaintainerRole({ metadata: { role: { workflow: "maintainer" } } }), "only a runner role");
    for (const t of ["merge", "repo", "task", "tasks", "memory", "remember", "propose", "aws", "primer", "pass"]) assert.ok(!MAINTAINER_TOOLS.includes(t), t);
    for (const t of ["gh", "status", "push", "pr", "ask"]) assert.ok(MAINTAINER_TOOLS.includes(t), t);
  });

  it("reads its own repository with gh, and nothing else of the user's", () => {
    for (const a of [["pr", "view", "9"], ["pr", "checks"], ["pr", "list", "-R", REPO], ["run", "view", "1", "--log-failed"], ["api", "repos/taylanpince/pennyworth/pulls"], ["api", "/repos/TaylanPince/Pennyworth/actions/runs"], ["repo", "view"], ["pr", "view", "https://github.com/taylanpince/pennyworth/pull/9"]]) {
      assert.equal(maintainerGhRefusal(a, REPO), "", a.join(" "));
    }
    for (const a of [["search", "code", "x"], ["status"], ["api", "repos/0xPolygon/go-libs"], ["api", "user"], ["pr", "list", "-R", "0xPolygon/x"], ["pr", "list", "--repo=0xsequence/y"], ["pr", "list", "-R0xsequence/y"], ["repo", "list"], ["repo", "view", "0xPolygon/x"], ["pr", "view", "https://github.com/0xPolygon/x/pull/1"], ["issue", "view", "0xPolygon/x#3"], ["gist", "list"], ["org", "list"], ["pr", "merge", "9"], ["pr", "comment", "9"]]) {
      assert.match(maintainerGhRefusal(a, REPO), /blocked/, a.join(" "));
    }
  });

  it("may name Pennyworth in its own repository, but never task numbers or the user's home", () => {
    assert.ok(leaksInternal("fix the Pennyworth runner, as Codex and Claude Code do"), "elsewhere, internal");
    assert.ok(!leaksInternal("fix the Pennyworth runner, as Codex and Claude Code do", { self: true }));
    assert.ok(!leaksInternal("reads ~/.config/pennyworth and /home/<user>", { self: true }), "the docs' own paths");
    assert.equal(leakIn("see PEN-12", { self: true }), "PEN-12");
    assert.ok(leaksInternal(`log at ${homedir()}/notes`, { self: true }), "the user's real home");
  });

  it("fetches its own repository only", async () => {
    const helper = startRepoHelper(async () => "", () => {}, {}, { ssh: "true" });
    await helper.ready;
    const { env, done } = helper.register({ workspace: "/tmp", issue: { identifier: "PEN-1" }, onlyRepo: REPO });
    const ask = (command) =>
      new Promise((resolve) => {
        const sock = connect({ port: Number(env.PENNYWORTH_GIT_PORT), host: "127.0.0.1", allowHalfOpen: true });
        let got = "";
        sock.on("data", (d) => (got += d));
        sock.on("close", () => resolve(got.split("\n")[0]));
        sock.write(`${JSON.stringify({ token: env.PENNYWORTH_REPO_TOKEN, host: "github.com", command })}\n`);
        sock.end();
      });
    assert.match(await ask("git-upload-pack '0xPolygon/go-libs.git'"), /fetches taylanpince\/pennyworth only/);
    assert.equal(await ask(`git-upload-pack '${REPO}.git'`), "ok");
    done();
    helper.close();
  });
});
