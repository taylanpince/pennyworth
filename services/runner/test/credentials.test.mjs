import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { hiddenPaths, hiding } from "../src/engines.mjs";
import { ghRefusal, runGh } from "../src/ghread.mjs";
import { uploadPackRepo } from "../src/gitproxy.mjs";
import { startRepoHelper } from "../src/repohelper.mjs";

const bin = join(dirname(fileURLToPath(import.meta.url)), "..", "bin");
const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, "-c", "user.email=a@b", "-c", "user.name=a", ...args], { encoding: "utf8" }).trim();
// Asynchronous: the helper answers in this same process, so its event loop has to keep running.
const run = (cmd, args, opts) =>
  new Promise((done) => {
    const child = spawn(cmd, args, { ...opts, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("close", (code) => done({ code, out, err }));
  });

describe("jobs hold no credentials (D-86)", () => {
  it("lets the agent's gh read, and nothing else", () => {
    for (const args of [[], ["pr", "view", "12"], ["pr", "checks"], ["run", "view", "1", "--log-failed"], ["api", "repos/a/b/pulls"], ["api", "-X", "GET", "x"], ["search", "prs", "foo"], ["auth", "status"], ["issue", "list"]]) {
      assert.equal(ghRefusal(args), "", args.join(" "));
    }
    for (const args of [["pr", "merge", "1"], ["pr", "create"], ["pr", "comment", "1"], ["pr", "checkout", "1"], ["issue", "close", "2"], ["api", "-X", "POST", "x"], ["api", "--method=PATCH", "x"], ["api", "x", "-f", "a=b"], ["api", "x", "-Fa=b"], ["api", "x", "--input", "f"], ["repo", "clone", "a/b"], ["run", "rerun", "1"], ["auth", "token"], ["auth", "login"], ["extension", "install", "x"], ["alias", "set", "x", "y"], ["-R", "a/b", "pr", "merge"]]) {
      assert.match(ghRefusal(args), /blocked/, args.join(" "));
    }
  });

  it("lets the agent fetch from GitHub through the runner, and never push", () => {
    assert.equal(uploadPackRepo("git-upload-pack 'org/name.git'"), "org/name");
    assert.equal(uploadPackRepo("git-upload-pack '/org/name'"), "org/name");
    for (const c of ["git-receive-pack 'org/name.git'", "git-upload-pack 'org/name.git'; rm -rf ~", "git-upload-archive 'org/name.git'", "git-upload-pack '../../etc'", "sh -c id"]) assert.equal(uploadPackRepo(c), "", c);
  });

  it("hides credentials, private data and the sockets that lead out, folders and files alike", () => {
    const dir = mkdtempSync(join(tmpdir(), "hide-"));
    mkdirSync(join(dir, "secrets"));
    writeFileSync(join(dir, "state.sqlite"), "");
    const cfg = { jobHidden: [join(dir, "secrets"), join(dir, "state.sqlite"), join(dir, "missing")], gcp: { hidden: [] }, aws: { hidden: [] } };
    assert.deepEqual(hiddenPaths(cfg), cfg.jobHidden);
    const argv = hiding(cfg, ["codex"]);
    assert.deepEqual(argv.slice(0, 3), ["bwrap", "--dev-bind", "/"]);
    assert.ok(argv.join(" ").includes(`--tmpfs ${join(dir, "secrets")}`));
    assert.ok(argv.join(" ").includes(`--ro-bind /dev/null ${join(dir, "state.sqlite")}`));
    assert.ok(!argv.includes(join(dir, "missing")));
  });

  it("runs the agent's gh reads through the runner and refuses its writes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gh-"));
    const fake = join(dir, "real-gh");
    writeFileSync(fake, '#!/bin/sh\necho "real gh: $*"; echo "from $(pwd)" >&2; exit 4\n');
    chmodSync(fake, 0o755);
    const helper = startRepoHelper(async () => "", () => {}, {
      gh: async (ctx, args) => {
        const refusal = ghRefusal(args.args);
        if (refusal) throw new Error(refusal);
        return JSON.stringify(await runGh(args.args, ctx.workspace, { gh: fake }));
      },
    });
    await helper.ready;
    const { env, done } = helper.register({ workspace: dir, issue: { identifier: "PEN-1" } });
    const read = await run(join(bin, "gh"), ["pr", "view", "7"], { cwd: dir, env: { ...process.env, ...env } });
    assert.equal(read.out, "real gh: pr view 7\n");
    assert.match(read.err, /from /);
    assert.equal(read.code, 4); // gh's own exit code comes back
    const write = await run(join(bin, "gh"), ["pr", "merge", "7"], { cwd: dir, env: { ...process.env, ...env } });
    assert.equal(write.code, 3);
    assert.match(write.err, /blocked/);
    done();
    const after = await run(join(bin, "gh"), ["pr", "view", "7"], { cwd: dir, env: { ...process.env, ...env } });
    assert.match(after.err, /run is over/);
    helper.close();
  });

  it("fetches through the runner's ssh, and refuses pushes and other hosts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fetch-"));
    const origin = join(dir, "org", "name.git");
    mkdirSync(dirname(origin), { recursive: true });
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
    const seed = join(dir, "seed");
    execFileSync("git", ["init", "-q", "-b", "main", seed]);
    git(seed, "commit", "-q", "--allow-empty", "-m", "one");
    git(seed, "push", "-q", origin, "main");
    const work = join(dir, "work");
    execFileSync("git", ["clone", "-q", origin, work]);
    git(work, "remote", "set-url", "origin", "git@github.com:org/name.git");
    git(seed, "commit", "-q", "--allow-empty", "-m", "two");
    git(seed, "push", "-q", origin, "main");
    // The runner's "ssh": runs the upload-pack it's asked for against the local bare repository.
    const ssh = join(dir, "fake-ssh");
    writeFileSync(ssh, `#!/bin/sh\nfor last; do :; done\nrepo=$(printf %s "$last" | sed "s/^git-upload-pack '\\(.*\\)'$/\\1/")\nexec git-upload-pack "${dir}/$repo"\n`);
    chmodSync(ssh, 0o755);
    const helper = startRepoHelper(async () => "", () => {}, {}, { ssh });
    await helper.ready;
    const { env, done } = helper.register({ workspace: work, issue: { identifier: "PEN-2" } });
    const jobEnv = { ...process.env, ...env, GIT_SSH_COMMAND: join(bin, "git-ssh-no-push") };
    const fetched = await run("git", ["-C", work, "fetch", "-q", "origin"], { env: jobEnv });
    assert.equal(fetched.code, 0, fetched.err);
    assert.equal(git(work, "log", "-1", "--format=%s", "origin/main"), "two");
    git(work, "commit", "-q", "--allow-empty", "-m", "mine");
    const pushed = await run("git", ["-C", work, "push", "origin", "HEAD:main"], { env: jobEnv });
    assert.notEqual(pushed.code, 0);
    assert.match(pushed.err, /push blocked/);
    git(work, "remote", "set-url", "origin", "git@example.com:org/name.git");
    const elsewhere = await run("git", ["-C", work, "fetch", "-q", "origin"], { env: jobEnv });
    assert.notEqual(elsewhere.code, 0);
    assert.match(elsewhere.err, /only fetches from GitHub/);
    done();
    helper.close();
  });
});
