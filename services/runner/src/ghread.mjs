// GitHub reads for the agent (D-86): the agent's `gh` (bin/gh) forwards its arguments here, and the
// runner runs the real gh with the user's login, which no job can read (cfg.jobHidden). Reads only,
// decided in code; anything that writes to GitHub, or that would make the runner write files, is refused.
import { execFile } from "node:child_process";

const GROUPS = ["pr", "issue", "run", "workflow", "release", "repo", "gist", "label", "project", "cache", "secret", "variable", "ruleset", "codespace", "org", "attestation"];
const READS = ["", "list", "view", "diff", "checks", "status", "watch", "--help", "-h"];

/** Why `gh <args>` isn't for an agent, or "" when it's a read. */
export function ghRefusal(args) {
  const [sub = "", action = ""] = args.map(String);
  const no = (what) => `gh ${what} is blocked: agents only read GitHub. Report what should be done instead.`;
  if (["", "--help", "-h", "help", "version", "--version", "status", "search"].includes(sub)) return "";
  if (sub === "auth") return action === "status" ? "" : no(`auth ${action}`);
  if (sub === "api") {
    let method = "GET";
    for (let i = 1; i < args.length; i++) {
      const a = String(args[i]);
      if (a === "-X" || a === "--method") method = String(args[++i] ?? "");
      else if (a.startsWith("--method=")) method = a.slice("--method=".length);
      else if (/^-X./.test(a)) method = a.slice(2);
      // A field or an input turns the request into a write (gh sends it as POST).
      else if (/^(-f|-F|--field|--raw-field|--input)(=|$)/.test(a) || /^-[fF]./.test(a)) return no("api with a request body");
    }
    return method.toUpperCase() === "GET" ? "" : no(`api -X ${method}`);
  }
  if (GROUPS.includes(sub)) {
    // clone and download write files where the runner runs: clones go through `pennyworth repo`.
    if (action === "clone") return no(`${sub} clone`) + " Clone with `pennyworth repo <org/name>`.";
    return READS.includes(action) ? "" : no(`${sub} ${action}`);
  }
  return no(sub);
}

/** Run the real gh with the runner's own login and environment; resolves with its output and exit code. */
export function runGh(args, cwd, { gh = "gh", signal } = {}) {
  return new Promise((resolve) => {
    execFile(gh, args.map(String), { cwd, signal, timeout: 15 * 60_000, maxBuffer: 32 * 1024 * 1024 }, (err, stdout, stderr) =>
      resolve({ stdout: String(stdout ?? ""), stderr: String(stderr ?? (err ? err.message : "")), code: err ? (typeof err.code === "number" ? err.code : 1) : 0 }),
    );
  });
}
