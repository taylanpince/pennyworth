// The maintainer (Lucius, D-88): a runner role that works on Pennyworth itself, one repository
// (`maintainer.repo` in config/runner.yaml), and opens PRs there for the user to review and merge.
// The repository is public and the user's work isn't, so the role reads nothing private: no Slack,
// Glean or other private reads, no Primer, no other tasks or crew conversations, no private memories,
// no other repositories (by clone, by gh or by fetch), and no shared build caches. It never merges.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "./config.mjs";
import { ghRefusal } from "./ghread.mjs";

export const isMaintainerRole = (agent) => agent?.metadata?.runnerEngine === true && agent?.metadata?.role?.workflow === "maintainer";

/** The `pennyworth` commands the maintainer has: no merge, repo, task(s), memory, aws, primer or pass. */
export const MAINTAINER_TOOLS = ["gh", "status", "push", "pr", "engine", "ask", "later", "share", "reset", "cleanup"];

/** Trusted role instructions, repeated on resumed turns as well as new sessions (like the CAD role's). */
export const maintainerInstructions = (repo) => readFileSync(join(REPO_ROOT, "config/agents/maintainer.md"), "utf8").replaceAll("{{repo}}", repo);

const same = (a, b) => String(a ?? "").replace(/\.git$/, "").toLowerCase() === String(b).toLowerCase();

/** gh for the maintainer: what ghRefusal allows, and only about its own repository. "" when allowed. */
export function maintainerGhRefusal(args, repo) {
  const base = ghRefusal(args);
  if (base) return base;
  const argv = args.map(String);
  const [sub = ""] = argv;
  const no = (why) => `gh ${argv.slice(0, 2).join(" ")} is blocked for this role: ${why}. Only ${repo} can be read.`;
  if (["", "--help", "-h", "help", "version", "--version"].includes(sub) || (sub === "auth" && argv[1] === "status")) return "";
  if (sub === "search" || sub === "status") return no("it reaches across the user's repositories");
  if (sub === "api") {
    const path = argv.slice(1).find((a) => !a.startsWith("-") && !/^[A-Za-z-]+:/.test(a)) ?? "";
    return new RegExp(`^/?repos/${repo.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(/|$)`, "i").test(path) ? "" : no(`\`${path || "(no path)"}\` isn't under repos/${repo}`);
  }
  if (!["pr", "issue", "run", "workflow", "release", "label", "repo"].includes(sub)) return no("it isn't about one repository");
  if (sub === "repo" && argv[1] !== "view") return no("it lists or reaches the user's other repositories");
  // A URL or owner/name#n in the arguments names its repository too (`gh pr view <link>`).
  for (const a of argv.slice(2)) {
    const m = a.match(/github\.com\/([^/\s]+\/[^/\s#?]+)/i) ?? a.match(/^([\w.-]+\/[\w.-]+)#\d+$/);
    if (m && !same(m[1], repo)) return no(`${m[1]} is another repository`);
  }
  // The repository a command names: -R/--repo, or `repo view <name>`. None means the workspace's own.
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    const named = a === "-R" || a === "--repo" ? argv[i + 1] : a.startsWith("--repo=") ? a.slice(7) : /^-R./.test(a) ? a.slice(2) : undefined;
    if (named !== undefined && !same(named, repo)) return no(`${named} is another repository`);
  }
  if (sub === "repo" && argv[2] && !argv[2].startsWith("-") && !same(argv[2], repo)) return no(`${argv[2]} is another repository`);
  return "";
}
