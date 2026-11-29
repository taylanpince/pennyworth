// git fetch for the agent (D-86): the agent's GIT_SSH_COMMAND (bin/git-ssh-no-push) connects here,
// and the runner runs the real ssh with the key no job can read (cfg.jobHidden). Fetches from GitHub
// only (git-upload-pack), decided in code; a push (git-receive-pack) never gets a connection.
//
// The connection: one JSON line from the agent ({token, host, command, protocol}), then "ok\n" or
// "error: …\n" from the runner, then git's own protocol, both ways, until ssh ends.
import { spawn } from "node:child_process";
import { createServer } from "node:net";

/** The repository a fetch from GitHub names ("org/name"), or "" when the command isn't a fetch. */
export function uploadPackRepo(command) {
  const m = String(command).match(/^git-upload-pack '\/?([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?'$/);
  return m ? m[1] : "";
}

/** `jobs`: token → job context, shared with the repo helper. `ssh` is the real one (tests pass a fake). */
export function startGitProxy(jobs, log = () => {}, { ssh = "ssh" } = {}) {
  // Half-open: git closes its side once it has sent its wants, and the pack still has to come back.
  const server = createServer({ allowHalfOpen: true }, (sock) => {
    let head = Buffer.alloc(0);
    sock.on("error", () => {});
    const first = (chunk) => {
      head = Buffer.concat([head, chunk]);
      const nl = head.indexOf(10);
      if (nl < 0) return head.length > 8192 && sock.destroy();
      sock.off("data", first);
      sock.pause();
      let req;
      try {
        req = JSON.parse(head.subarray(0, nl).toString("utf8"));
      } catch {
        return sock.end("error: send one JSON line first\n");
      }
      const ctx = jobs.get(String(req?.token ?? ""));
      if (!ctx) return sock.end("error: this task run is over\n");
      const repo = uploadPackRepo(req.command);
      // A job held to one repository (the maintainer, D-88) fetches that one only.
      if (repo && ctx.onlyRepo && repo.toLowerCase() !== String(ctx.onlyRepo).toLowerCase()) {
        log("git refused", { issue: ctx.issue?.identifier, repo, only: ctx.onlyRepo });
        return sock.end(`error: this role fetches ${ctx.onlyRepo} only\n`);
      }
      if (req.host !== "github.com" || !repo) {
        log("git refused", { issue: ctx.issue?.identifier, host: String(req.host).slice(0, 80), command: String(req.command).slice(0, 120) });
        return sock.end("error: only fetches from GitHub go through here; the runner publishes branches (pennyworth push / pr)\n");
      }
      const env = { ...process.env, ...(req.protocol ? { GIT_PROTOCOL: String(req.protocol) } : {}) };
      const child = spawn(ssh, ["-o", "BatchMode=yes", "-o", "SendEnv=GIT_PROTOCOL", "git@github.com", `git-upload-pack '${repo}.git'`], { env, stdio: ["pipe", "pipe", "pipe"] });
      let stderr = "";
      child.stderr.on("data", (d) => (stderr = (stderr + d).slice(-2000)));
      child.stdin.on("error", () => {});
      child.on("close", (code) => {
        if (code) log("git fetch failed", { issue: ctx.issue?.identifier, repo, code, stderr: stderr.trim().slice(0, 300) });
        sock.end();
      });
      sock.on("close", () => child.kill());
      sock.write("ok\n");
      const rest = head.subarray(nl + 1);
      if (rest.length) child.stdin.write(rest);
      sock.pipe(child.stdin);
      child.stdout.pipe(sock, { end: false });
      sock.resume();
    };
    sock.on("data", first);
  });
  const ready = new Promise((r) => server.once("listening", r));
  server.listen(0, "127.0.0.1");
  server.unref();
  return { ready, port: () => server.address().port, close: () => server.close() };
}
