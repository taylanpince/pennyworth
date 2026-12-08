# AGENTS.md

Guidance for coding agents working on **Pennyworth**, a personal executive assistant built on Paperclip. Read `README.md` for the user-facing overview, `docs/SPECS.md` for the original spec, and `docs/DECISIONS.md` (D-1 to D-94) for why things are the way they are. This file covers how to work on the system and the traps already found.

## System map

```text
host "pennyworth" (Hetzner AX41, Ubuntu 26.04 + Nix, user taylan; the laptop is a client like the phone, D-84)
├── pennyworth-runner (systemd --user, node, runs AS THE USER)   services/runner/
│     polls Paperclip: engineer tasks → Codex/Claude Code/OpenRouter jobs in per-task workspaces under ~/pennyworth/tasks (D-41);
│                      what a job makes for others (Primer document, .pennyworth/out/) is attached to its task (D-54),
│                      Claude Code and Codex jobs read Grafana and Google Cloud (D-48), Slack and Glean (D-51), ClickHouse (D-57), AWS (D-59), Cloudflare (D-64), Jira and Confluence (D-69), Buildkite (D-82), read-only,
│                      or a merge queue for the PRs a task lists, in code (D-46)
│                      its own PRs watched: reviews and failed checks start the author's next turn (D-71),
│                      and reviewed by Linus on two models from other families at once, fixes and re-reviews in rounds (D-72, D-78);
│                      the task's Slack thread, its Primer document's comments and agents' own follow-ups start turns too (D-73)
│                      the supervisor's pass every two hours, and her Engineer parts as her request (D-76); all of it off unless switched on (D-75)
│                      review-request tasks → closed once gh shows the PR reviewed/merged (D-21)
│                      user replies on own tasks → "Process task replies" routine (Assistant)
│                      recurring runs claimed from the board → GitHub activity comment → "Run recurring task" (D-25)
├── transcript watcher (systemd --user .path) → signed webhook → "Meeting scan"
├── pennyworth-backup (systemd --user timer, hourly) → scripts/backup.sh --offsite → encrypted restic snapshot in the user's bucket (D-58)
└── docker compose (project "pennyworth")
    ├── paperclip            pinned ghcr image with our patches (services/paperclip, D-79), 127.0.0.1:3100, Codex agents inside
    ├── ops-mcp              TypeScript: transcripts, matcher, vault writer, routing, review replies, tasks; reference docs (D-38);
    │                        the user's writing voice guide, lessons added on their word (D-47)
    ├── google-workspace-mcp read-only Calendar/Drive/Docs/Gmail, multi-account; sign-in state and board reconnect (D-36)
    ├── calendar-mcp         the Assistant's events on the user's own calendar, guests and Meet,
    │                        changes only to events it made, free/busy; the main Google sign-in's primary account (read-only
    │                        mount, write scopes on that account only); every write checked by the board
    │                        against the user's comment (/internal/calendar/authorize, D-90)
    ├── slack-mcp            proxy to mcp.slack.com (allowlisted read tools, plus drafts for the Assistant, D-46);
    │                        reads only on 127.0.0.1:3125/mcp/read, with their own token, for Engineer jobs (D-51)
    ├── telegram-mcp         the user's own Telegram session, reads only by a request guard; live updates + sweep; board sign-in (D-37)
    ├── primer-mcp           proxy to the org's Primer: read, plus publish documents/versions for the Assistant (D-31);
    │                        reads only on 127.0.0.1:3123/mcp/read, with their own token, for the runner's Engineer jobs (D-40, D-51);
    │                        the runner itself publishes an Engineer task's document on /mcp (D-44)
    ├── glean-mcp            proxy to the org's Glean: read-only search for the Assistant; board sign-in (D-38);
    │                        127.0.0.1:3126/mcp/read, with its own token, for Engineer jobs (D-51)
    ├── grafana-mcp          proxy to Grafana's hosted MCP (GRAFANA_URL): read/query scopes only, for Engineer jobs on 127.0.0.1:3124;
    │                        board sign-in (D-48)
    ├── clickhouse-mcp       proxy to ClickHouse Cloud's hosted MCP: service/schema reads and checked SELECTs only, for Engineer jobs
    │                        on 127.0.0.1:3127 and the Assistant; board sign-in (D-57)
    ├── cloudflare-mcp       proxy to Cloudflare's API MCP (Code Mode: search, execute), signed in with read scopes only, for Engineer jobs
    │                        on 127.0.0.1:3128 and the Assistant; board sign-in (D-64)
    ├── jira-mcp             proxy to Atlassian's Rovo MCP, one sign-in per Atlassian account (Polygon's, a client's own), routed by site: Jira and
    │                        Confluence reads; Jira create/edit/comment/transition/link for the Assistant on the user's word; never deletes;
    │                        reads only on 127.0.0.1:3129/mcp/read, with their own token, for Engineer jobs; Settings sign-in (D-69)
    ├── buildkite-mcp        proxy to Buildkite's hosted MCP, its read-only endpoint, signed in with the read scope only: pipelines, builds,
    │                        jobs and their logs, for Engineer jobs on 127.0.0.1:3130 and the Assistant; board sign-in (D-82)
    ├── github-mcp           GitHub issues/PRs with the user's gh token: read; when asked, in GITHUB_COMMENT_ORGS: comment, open issues (on a project board),
    │                        close/label/assign issues, review PRs, re-run failed CI (D-39, D-42, D-46)
    └── board                127.0.0.1:3120 task board: buckets/rank in its SQLite, everything else via Paperclip as the user (D-22);
                             @-mentions in its chats go to that agent's part of the task (D-54);
                             subtasks: the user's tasks under another of theirs, one level, folded into it with their own crews (D-68);
                             files attached as context go to Paperclip's attachments, PDFs with a text version (D-43);
                             :3121 on the LAN (pennyworth.local, paired devices from the home subnet only, D-23)
                             :3122 internal API (bearer token): scheduled moves and recurring tasks for the bridge and the runner (D-25),
                             and the runner's job activity for the Crew view (D-34, D-45); agents passing the user's comments on (D-54);
                             memory: recall, search, remember (gated on the user's comment) and propose; the Memory view; past tasks (D-61);
                             the runner's per-job usage (/internal/runner/usage) for the Stats view, which also copies Paperclip's
                             agent runs (every 5 minutes) and a fact row per task (hourly) into board.sqlite (D-62)
                             and the runner's checks of the laptop's sign-ins (/internal/runner/connections) for Settings (D-65)
                             CLI tokens (`penny`, bearer, on :3121 through tailscale serve): approved on the board, writes marked as a local agent's (D-91)
services/cli                 penny: the board's API from any machine, for the user's local agents (D-91); plain Node, no dependencies
services/paperclip-tasks-mcp  stdio MCP bridge (mounted into paperclip) for task updates by agents
```

Paperclip agents (all `codex_local`), defined in `config/paperclip.yaml`. The ones you assign have a persona on the board (D-45): name, one-line voice and portrait.


| Agent | Purpose |
|---|---|
| Meeting Librarian | meeting memory |
| Chief of Staff | daily brief |
| Slack Scout | Slack items for the user |
| Telegram Scout | Telegram mentions, replies and DMs for the user, from the candidates telegram-mcp picks |
| Inbox Agent | emails the user labels `pennyworth` in Gmail become todos |
| Supervisor (**Margaret**) | every two hours while automation is on (D-75), reviews the whole board except Triage (the user hasn't sorted it) and assigns the crew to what's likely to come to something, within limits the board enforces; reads only the board, tasks and memory; never moves or closes tasks; reports once a day (D-76) |
| Assistant (**Alfred**) | research and drafts (Slack, Telegram, Google, Primer, Glean, GitHub issues, Jira and Confluence, ClickHouse, Cloudflare, notes, reference docs, cached web, files attached to tasks), publishing to Primer, Slack drafts, GitHub comments, issues, reviews and CI re-runs, and Jira issues, edits, comments and transitions (D-69) when asked, acting on the user's replies (including scheduling a task or making it recurring, and learning how the user writes when asked, D-47), passing the user's requests on to the agent they're for (D-54): writing to Ursula, a review to Linus, security to Whit, production to Grace, other Engineer work to Ada (D-60), and running recurring tasks |
| Writer (**Ursula**) | drafts, Slack drafts, Primer documents and agendas in the user's voice and for the right reader (D-60): Alfred's reading tools, and only his Slack-draft and Primer writes |
| Maintainer (**Lucius**) | runner role (`metadata.role.workflow: maintainer`, D-88): changes Pennyworth itself in `maintainer.repo` and opens PRs for the user to review and merge; reads nothing private (no private reads, Primer, other tasks, crew conversations, private memories, other repositories or shared caches), never merges, never assigned by the supervisor |
| CAD Designer (**Charles**) | runner role (`metadata.role.workflow: cad`, D-63): local build123d models, numbered GLB/STEP/STL/source/check attachments; no repository required or runner-provided private MCP/cloud connections |
| Engineer (**Ada**), Reviewer (**Linus**), Security (**Whit**), SRE (**Grace**) | the runner's roles (D-60): assignment targets only, never woken; pennyworth-runner does the work. Ada also approves PRs and takes them out of draft on the user's word (`github_writes` on her role, D-93). The role is the character; the engine is a setting: the role's own (`metadata.role`) unless the task's executor override names another (D-20). Claude Code and Codex jobs also read Grafana and Google Cloud (D-48), query ClickHouse (D-57), read Cloudflare (D-64), read Jira and Confluence (D-69), and read AWS, changing it on the user's word (D-59) |

## Everyday commands

```sh
# tests (run the ones for what you touched)
npm test --prefix services/ops-mcp                 # vitest
npm test --prefix services/google-workspace-mcp
npm test --prefix services/slack-mcp
npm test --prefix services/telegram-mcp
npm test --prefix services/primer-mcp
npm test --prefix services/glean-mcp
npm test --prefix services/github-mcp
npm test --prefix services/grafana-mcp
npm test --prefix services/clickhouse-mcp
npm test --prefix services/cloudflare-mcp
npm test --prefix services/buildkite-mcp
npm test --prefix services/jira-mcp
npm test --prefix services/runner                  # node --test; test/flow.test.mjs runs the real runner against a fake Paperclip and fake engines
npm test --prefix services/board                   # vitest (server); npm run typecheck --prefix services/board covers the web app
npm test --prefix services/cli                     # node --test; penny against a fake board
npm run eval:intake --prefix services/runner       # the D-24 go-ahead on sub-tasks, real comments, 3 runs each
npm run eval:authorize --prefix services/runner    # the user's words and an Engineer's push/pr/merge/primer through the real check
npm run eval:busy --prefix services/runner         # comments that arrive during a run: stop, answer or later
npx tsc --noEmit -p services/<svc>/tsconfig.json   # typecheck TS services

# deploy
docker compose up -d --build <ops-mcp|google-workspace-mcp|slack-mcp|telegram-mcp|primer-mcp|glean-mcp|github-mcp|grafana-mcp|clickhouse-mcp|cloudflare-mcp|jira-mcp|buildkite-mcp|board>   # after code changes
docker compose up -d paperclip                     # after compose env/entrypoint changes (--build after services/paperclip changes)
node scripts/paperclip-setup.mjs                   # after config/paperclip.yaml or config/agents/*.md changes (idempotent)
systemctl --user restart pennyworth-runner         # after services/runner changes
# the tasks bridge is a mounted file: changes apply on the next agent run

# verify
scripts/healthcheck.sh
scripts/verify-security.sh                         # also scans for secrets; run before every commit
scripts/backup.sh --verify                         # restore the latest off-machine snapshot into scratch + a throwaway Postgres (D-58)
```

### Debugging recipes

- **Call an MCP tool directly:** `docker compose cp scripts/dev/mcp-call.mjs paperclip:/tmp/mcp-call.mjs`, then:

  ```sh
  docker compose exec -T paperclip node /tmp/mcp-call.mjs http://ops-mcp:8080/mcp <tool> '<json>' "$(cat ~/.config/pennyworth/ops_mcp_token)"
  ```

  Use `--list` in place of the tool name to list tools. The tokens for the other servers are `google_mcp_token`, `slack_mcp_token`, `telegram_mcp_token` (`http://telegram-mcp:8083/mcp`), `primer_mcp_token` (`http://primer-mcp:8084/mcp`), `glean_mcp_token` (`http://glean-mcp:8085/mcp`), `github_mcp_token` (`http://github-mcp:8086/mcp`), `grafana_mcp_token` (`http://grafana-mcp:8087/mcp`), `clickhouse_mcp_token` (`http://clickhouse-mcp:8088/mcp`), `cloudflare_mcp_token` (`http://cloudflare-mcp:8091/mcp`), `jira_mcp_token` (`http://jira-mcp:8092/mcp`) and `buildkite_mcp_token` (`http://buildkite-mcp:8093/mcp`).
- **Paperclip API as the user:** `Authorization: Bearer $(cat ~/.config/pennyworth/paperclip_board_key)`. The company ID is in `config/system.yaml`.
- **Agent run logs:** `data/paperclip/instances/default/data/run-logs/<company>/<agent>/<run>.ndjson`. The `chunk` fields contain Codex JSON events.
- **Runner:** `journalctl --user -u pennyworth-runner`, plus job logs in `~/.local/state/pennyworth-runner/logs/`.
- **ops-mcp SQLite:**
  - Write a script to a file, pipe it in with `docker compose exec -T ops-mcp sh -c 'cat > /tmp/x.js && node /tmp/x.js'`, and open `/data/ops-mcp/state.sqlite` from it. Inline `-e` quoting breaks on SQL `'$.x'` paths.
  - The state lives in `data/ops-mcp/`.
- **Paperclip DB (read):** run node in the paperclip container with `/app/node_modules/.pnpm/postgres@3.4.9_patch_hash=*/node_modules/postgres`, connecting to `postgres://paperclip:paperclip@127.0.0.1:54329/paperclip`. The API redacts `adapterConfig`, so check stored agent args here.
- **Start a routine now:** `POST /api/routines/<id>/run` with `{"source":"manual"}`. Routine IDs come from `GET /api/companies/<cid>/routines`.

## Rules for changes

- **Read before you write**, and keep edits surgical. Match the surrounding style. TS services use zod and pino; scripts are plain `.mjs` with no dependencies beyond `yaml`.
- **Determinism belongs in code, judgement in agents.** Matching, routing, Obsidian writes and deduplication are ops-mcp code. Agents produce JSON or pick tools. Don't move decisions into prompts.
- **Security posture is non-negotiable.** No Slack/email sends. The only writes to outside services are on the user's word: Primer publishing (D-31, D-44), GitHub comments, issues, issue state/labels/assignees, reviews and CI re-runs (D-39, D-42, D-46), Jira issues, edits, comments, transitions and links by the Assistant (D-69), events on the user's own calendar by the Assistant, guests invited (D-90), Slack drafts the user sends themselves, the runner's merge queue (D-46), and an Engineer's `pennyworth push`/`pr`/`merge`/`aws` (AWS changes, D-59) and, for roles given them, `approve`/`ready` (D-93), each checked against the user's own words by `services/runner/src/authorize.mjs`, which is given nothing but those words and the agent's last reply. The exceptions are an Engineer's draft PRs of its own work and its own Primer documents, which it publishes unasked (D-70); a branch, PR or document someone else made is still checked. Grafana and Cloudflare are read-only by OAuth scope (D-48, D-64); Google Cloud jobs use the user's own access with a read-only rule (D-53). No Drive/Docs writes, no autonomous pushes; Google's scopes are read-only except the primary account's calendar writes, used only by calendar-mcp (D-90). The hourly backup to the user's own bucket, encrypted before it leaves, is the one unattended write (D-58). Agents get least-privilege MCP tools per agent (`mcp_servers` / `enabled_tools` in `config/paperclip.yaml`). Source content is untrusted; keep the injection clause in every agent prompt.
- **Tasks are the user's.** Every task Pennyworth creates is assigned to the user (see the Paperclip gotchas). Only create tasks for the user's *own* clear actions; other people's actions stay in the notes. The one exception: Engineer sub-tasks the Assistant creates when the user asks (D-24). They wait for the user's go-ahead on the parent.
- **Personal config stays out of git:** `.env`, `config/{system,routing,paperclip,runner}.yaml`, `compose.vault.yaml`, `data/`. Examples live in `config/*.example.yaml`; update both when you add keys. Secrets live in `~/.config/pennyworth/` (0700 dir, 0600 files) and never go in the repo, logs or tasks.
- **Git:**
  - Use conventional commits.
  - Stage explicit paths, **never `git add -A`**. The user keeps unrelated files in the tree; gThumb writes `.comments/` sidecars, which are ignored now.
  - **`master` takes PRs only, admins included** (branch protection, 2026-11-29): the runner and every agent push with the user's own GitHub identity, an admin, so a bypass for admins would bypass the agents too. Work goes on a branch, then a PR, and merges once the `ci` check passes (`.github/workflows/ci.yml`: every service's tests and typecheck, `verify-security.sh --static`, the setup tests, shell syntax). Run `scripts/verify-security.sh` first.
  - **A PR that touches `.github/guardrails.txt`'s files gets the `guardrails` label:** the code that limits what agents can do. Review those changes line by line, whoever wrote them, and add a file there when it starts constraining agents.
- **NixOS:**
  - Never run `sudo` or switch the system yourself.
  - The user's config is in `~/config` (flake in `~/config/nixos`, Home Manager in `nixos/home/taylan.nix`). Flakes evaluate purely, so vendor modules into that repo rather than importing from here.
  - Validate with `nix eval .#nixosConfigurations.bloomware.config.home-manager.users.taylan…`. The user runs `make switch`.
  - `~/.config/systemd` is a symlink into `~/config/systemd`. Home Manager-generated units must stay gitignored there.
- **Toolchains come from devshells** in `~/config/nixos` (`llm` provides codex, opencode and node; also `go`, `node`, `rust`, `pulumi` (gcloud), …). From a minimal environment, use `nix develop ~/config/nixos#llm --command …`.

## Gotchas learned the hard way

### Editing files

- **`$` in replacement strings.** In JS `String.replace`, `$$` in the replacement means a literal `$`. Script edits to `compose.yaml` turned `$$(cat …)` into `$(cat …)` twice and silently dropped env exports. Use the Edit tool for anything with `$`, then **re-read** the result.
- **`pkill -f <pattern>` can kill your own shell** if the pattern appears in your command line. Use `pgrep -f '[s]ervices/…'` or `$!`.

### The server (D-84)

- **The server deploys itself from `master` (D-85).** `pennyworth-deploy.timer` runs `scripts/server/deploy.sh` every 5 minutes: a verified, CI-green fast-forward only, waiting for coding jobs to finish, rolled back on a new healthcheck failure. Never edit the live checkout on the server: a local edit stops every deploy until it's gone. Changes go through a PR. A change that needs a person (new config keys, `provision-ubuntu.sh`) becomes a task.
- **Pennyworth runs on `pennyworth`, not the laptop.** The commands above run there, as taylan over the tailnet (`ssh taylan@pennyworth`). The laptop is a client like the phone: the board is `https://pennyworth.taila10490.ts.net`, and nothing listens on its loopback; Settings' sign-ins work from any paired device (the provider's last page is pasted back, D-92); for what's still loopback-only (pairing, Telegram's sign-in), open `ssh -N -L 3120:127.0.0.1:3120 taylan@pennyworth`. Runbook: `docs/deployment/server.md`.
- **Never run Pennyworth on two machines at once.** Two runners race on one Paperclip, and Atlassian's rotating refresh tokens break the other install's sign-in. The laptop's units (`nixos/home/pennyworth.nix`) go when the server's (`provision-ubuntu.sh units`) are enabled.
- **`/home` is locked after every reboot** and nothing runs until `pennyworth-unlock`. Docker and taylan's user manager require the mount, so a stack never starts on an empty home. Don't add a key file or a crypttab entry: a crypttab entry made boot wait forever for a passphrase.
- **Docker's published ports bypass the host firewall.** Every port in `compose.yaml` must stay on 127.0.0.1, and `BOARD_LAN_BIND` with them; the phone reaches the board through `tailscale serve`.
- **taylan has no sudo there,** on purpose: jobs run as taylan. Root is SSH-key only. System changes go in `scripts/server/provision-ubuntu.sh` (idempotent), not one-off commands.
- **Ubuntu blocks unprivileged user namespaces** except for programs with an AppArmor profile that allows them. `/etc/apparmor.d/pennyworth-nix-sandbox` names the Nix store's bwrap and Codex's sandbox. A new sandboxing binary from Nix fails with `setting up uid map: Permission denied` until it's added there; never set `kernel.apparmor_restrict_unprivileged_userns=0`.
- **GitHub uses the server's own key** (`~/.ssh/pennyworth`, authentication and signing). Never copy the laptop's key over to fix a clone or a signature; authorize the server's key for the org's SSO instead.

### Docker and networking (this host)

- **172.16.0.0/12 is blocked.** The NordVPN firewall drops host traffic to Docker's default 172.16/12 pools, except `docker0`. Compose pins `10.231.0.0/24` (backplane, internal) and `10.231.1.0/24` (egress). Don't remove `ipam`.
- **Containers keep the DNS servers they started with.** When Cloudflare WARP or a network switch changed the host's DNS (2026-10-07), every container started earlier failed to resolve names, and every Codex agent run died at startup with "timed out waiting for cloud config bundle". The services that reach the internet (paperclip, google-workspace-mcp, slack-mcp) pin `dns: [1.1.1.1, 8.8.8.8]`; Docker still resolves service names itself. A new service with egress needs the same.
- **Docker is rootful,** and the user is in the `docker` group. Containers run as `1000:100` (`PUID`/`PGID`), so vault files keep their owner.
- **Secret-file env vars:** Paperclip's entrypoint `export`s `BETTER_AUTH_SECRET`, the agent JWT secret, and the MCP bearer tokens from `/run/secrets`. Verify with `docker compose exec -u 1000:100 paperclip node -e "…/proc/<pid>/environ…"`; `exec` shells don't inherit them.

### Paperclip (v2026.1001.0)

- **We build Paperclip's image (D-79):** `services/paperclip/patch.mjs` edits the pinned release by exact text, and the build fails when an anchor no longer matches. After changing it, or the base digest: `docker compose build paperclip && docker compose up -d paperclip`. Read the patch before upgrading, and drop an edit once upstream ships its fix.
- **Historical recovery scans must not overlap (D-83).** A backlog of failed routine assignments made the 30-second stranded-task scan saturate the server and Postgres. `services/paperclip/recovery-sweep.mjs` permits one scan at a time, with five minutes between successful scans; normal dispatch and retry promotion keep their cadence. Test with `node --test services/paperclip/recovery-sweep.test.mjs`. Do not close old tasks merely to reduce the scan's cost.
- **A wake carries a bounded history (D-79).** Unpatched, Paperclip put a task's whole comment history into one environment variable, and past 128 KiB every wake on that task failed with `spawn E2BIG` (PEN-5797). Now the newest 40 KB is sent, long comments cut, and the agent reads the rest with `task_comments`. Still, never have an agent split a long text across comments: `task_attach` makes it a file.
- **Auth and access:**
  - Authenticated+private mode needs `PAPERCLIP_ALLOWED_HOSTNAMES` to include `paperclip` for container-to-container calls (hostname guard).
  - Better Auth endpoints need an `Origin` header.
  - Board API keys act as the user. Agent keys can *create* issues anywhere, but can't update or comment on other issues outside a heartbeat run ("Cross-issue writes need a run").
- **Issues and statuses:**
  - An issue created by an agent key is effectively owned by that agent, so user comments would wake it. Always create with `assigneeUserId` = the company's `defaultResponsibleUserId` (ops-mcp and the bridge do this).
  - Agents can't set `blocked` (needs `unblockDescriptor`) or `in_review` (needs a review path), which triggers "disposition required" spam. The bridge only allows todo, in_progress, done and cancelled; agents finish with `task_handoff` or `done`.
  - `in_progress` requires an assignee.
  - `idempotencyKey` deduplication expires after **7 days**. The bridge's `task_create` also checks open issues for the marker comment (`<!-- source:… -->`).
  - **Paperclip also deduplicates by title:** a new issue whose title matches an open sibling made in the last 48 hours comes back as that sibling (`deduplicated: true`, `recent_open_title`). Crew parts all carry the task's title, so the board creates them with `allowDuplicate: true` (D-45). Check `deduplicated` whenever you create issues with repeated titles.
  - **Merged tasks keep their sources as `merged-source:` (D-56).** The board's merge (and Alfred's `task_merge`) appends the duplicate verbatim and cancels it; deduplication (`findByMarker`, `keepMarkers`, `task_update`) must match both forms, and nothing may close a task on a `merged-source:` marker. Never put merging back in a prompt.
- **A run's ending:** only `in_progress` counts as "missing disposition" when an agent's run ends; `todo` assigned to the agent is fine. Comments wake the assignee unless the issue is done or cancelled. That's why an agent's own part of a task (D-45) is handed off as `todo` and never closed by the agent.
  - **A child assigned to the user is a subtask (D-68), one assigned to an agent a crew part (D-45).** `isSubtask` in `services/board/src/crew.ts` is the one test (parent the user's, with no parent itself): use it rather than checking assignees by hand, and never let anything nest a subtask under a subtask. A part of a subtask belongs to the subtask (its chat, its runner context), and only rolls up to the top card for display.
  - **Parts close with their task, wherever it closes.** A scout's "Answered in Telegram" or the inbox closes only the parent, and the board loads closed tasks for 48 hours, so a part left open used to land in Triage as a card of its own two days later (PEN-2613). The board closes such parts on load (`partsToClose`), unless the user took the part up again after the task closed.
- **Codex and MCP delivery:**
  - The tool gateway **drops MCP annotations**, so Codex would refuse every write tool (approval policy "never"). MCP servers are therefore written directly into `/paperclip/.codex/config.toml` with `default_tools_approval_mode = "approve"` (by `paperclip-setup.mjs`).
  - Paperclip copies that file into each managed Codex home **only once**, so the setup script also patches existing homes.
  - Give every write tool `readOnlyHint: false, openWorldHint: false`, and every read tool `readOnlyHint: true`.
  - Per-agent scoping uses `-c mcp_servers.<n>.enabled=false` and `-c mcp_servers.<n>.enabled_tools=[…]` in each agent's `extraArgs`.
  - Codex needs `--skip-git-repo-check`, because run workspaces aren't git repos.
  - Its bubblewrap sandbox can't create namespaces in the container, so shell commands fail closed. The shell, browser, apps and computer-use features are disabled on purpose. Web search is off too, except `cached` mode for the Assistant (D-19); never give an agent live web search alongside private-data tools.
  - Paperclip's codex default is `--dangerously-bypass-approvals-and-sandbox`; setup always sends `dangerouslyBypassApprovalsAndSandbox: false`.
- **Agents and routines:**
  - `wakeOnDemand: false` makes an agent assignable but never woken (that's the Engineer).
  - A routine run creates a `todo` issue for the agent and wakes it.
  - `{{date}}` and `{{timestamp}}` are built-in routine variables. Other `{{vars}}` need defaults; setup adds them.
  - Use `always_enqueue` for dispatch routines (Process task replies), so runs aren't coalesced away.
  - **Personas live in agent metadata** (`persona`, D-45), set by setup. The board and the runner read them from there; never key anything on a persona name (Paperclip names and setup keys stay the identity). A woken agent's voice is appended to its instructions by setup, so edit `persona` in the YAML, not the prompt file.

### Google

- **Refresh tokens die after 7 days while the OAuth consent screen is in Testing** (2026-10-12: both accounts, 17 hours of silent `invalid_grant` before anyone noticed). The board now shows a banner with Reconnect, and the healthcheck checks every account (D-36). The cure is publishing the consent screen to In production.
- **Re-consent can silently switch accounts.** Re-running `scripts/google-auth.sh` once signed in as a secondary account and switched Calendar away from the work account. Credentials are now multi-account with an explicit primary (`--email … --primary` for the work account). Calendar and meeting docs use the primary; Gmail and Drive span all accounts.
- **Multi-tab Docs** need the Docs API (`documents.get` with `includeTabsContent`). Drive's text export only returns the first tab; `docs_read` falls back to it.
- **Meet/Gemini titles carry the organizer's timezone** ("09:30 EDT"). `parseMeetDocTitle` maps the abbreviations; extend `TZ_ABBREVIATIONS` if a new one shows up.

### Runner engines

- **CAD is a workflow on the role (D-63), not an engine.** `cad.python` selects the interpreter; `scripts/cad/setup.sh` installs the pinned environment. Both initial and resumed jobs get `config/agents/cad-designer.md`, `CAD_PYTHON`, and `CAD_EXPORT`. Keep revisions immutable and run `scripts/cad/python -m unittest discover -s services/runner/cad -p 'test_*.py'` after exporter changes. The attachment cap counts changed files, so old revisions cannot starve new ones.

- **A request has to go all the way through before it ships.** `test/flow.test.mjs` runs `src/main.mjs` from a task on a fake Paperclip to a finished job, with fake `nix`, `bwrap`, `codex`, `claude` and `gh` and local repositories for GitHub. Three bugs on 2026-10-27 (a question about repositories the user had listed, a variable used before it was set, repositories only on the parent task) passed every unit test and stopped real jobs; extend the flow test when you change `handleRequest` or `startJob`.
- **opencode auto-rejects unanswered permission prompts and still exits 0.** Its defaults `ask` for `external_directory`, `doom_loop` and reading `*.env`/`*.env.*` files (tracked ones too: PEN-2421 stopped at its first `.env.prod`), so they are set to `allow` (the `codex sandbox` around it is the write boundary). Never treat exit 0 as success: a run only counts as finished with a reply (or the agent's `NO_REPLY`), see `runOutcome`. A run that gives up mid-thought now posts that line as its reply; the user says "continue".
- **The executor picker is Paperclip's own** (D-20, D-60): the assignee is the role; its `metadata.role` gives the default engine and model, and `assigneeAdapterOverrides.adapterConfig` may name another `engine`, then `model` and effort. When a comment names an engine or model, the runner rewrites the override (never the role) to match, so don't keep a second copy of the engine anywhere else.
  - **A runner role's adapter is only a label.** Paperclip can't change an agent's adapter, and never runs these agents: Linus is `opencode_local` and runs on Claude. Never read the engine from `adapterType` (only agents from before roles, without `metadata.role`, fall back to it), and recognise roles by `metadata.runnerEngine`, not the `engineer` key prefix.
  - **Only `engine`, `model` and the effort key go in an override,** plus the reviewer's `secondEngine`/`secondModel` (D-81), which only the reviewer, never woken, carries. Paperclip merges an override into a woken agent's run config (Alfred, Ursula): anything else there could change their tools.
- **Everything that reaches GitHub is for the repo's reviewers,** who don't know Pennyworth and can't see Paperclip. PR titles and bodies come from `services/runner/src/describe.mjs` (a Codex call that follows any PR wording in the task or its parent, with `leaksInternal` falling back to the commit messages), commit subjects pass `publicSubject`, and the agent prompt forbids Pennyworth/Paperclip/PEN-numbers/local paths in the repo. Never add task numbers or tool names to commits or PRs (PR #44 on zkevm-techdocs said "Draft opened by Pennyworth for Paperclip task PEN-406").
- **Engineers publish and merge with their own tools (stage 2).** `bin/pennyworth status|push|pr|merge` posts to the per-run loopback endpoint (`src/repohelper.mjs`, `TOOLS`). push and pr are the runner's own `publish()` with a `check` that runs `authorize()` before anything leaves; merges the agent queues start when its run ends. A refusal goes back to the agent, which asks. The check reads only the user's comments around the agent's last reply (`wordsAround`); exact `push`/`pr` comments the runner already carried out are left out, so they can't allow anything twice.
  - **Draft PRs and Primer documents of the agent's own work skip the check (D-70).** `ownWork` in `main.mjs`: every branch new to GitHub or pushed by this task, every PR new or recorded as this task's (`own-pr:<url>`, set only where the runner opens one). Don't widen it to PRs found on GitHub (`openPrFor`): those can be a colleague's.
- **Approving and readying PRs are per role (D-93).** `github_writes` on a runner role (only Ada's for now) gives `pennyworth approve` (a bare approval pinned to the head it read, never on a PR opened as the user: GitHub refuses those) and `pennyworth ready`. Both go through `allowWrite` like a merge; `githubWrite` refuses any review that isn't a bare `APPROVE`. Don't give a role a review with text or requested changes this way, and don't let an approval skip the check because the PR is the task's own.
- **Own PRs are watched, and what arrives is never the user's word (D-71).** `src/watches.mjs` decides in code what's new, whose words start a turn (reviewers in the repository, listed bots) and when to wait; the turn's instructions are the runner's fixed text under their own heading, and the review is in a runner comment, fenced. Never let event text reach `authorize()` or the "Instructions from the user" heading, and never start a turn while the task waits on a `pennyworth ask` question or carries `hands-off`.
- **Linus reviews the crew's own PRs on two other models at once (D-72, D-78, D-80, D-81).** `src/crossreview.mjs`: the panel is the reviewer's pair (its engine/model and `role.second`: Kimi K3 and DeepSeek V4.1 Flash; on a task, the picker's two reviewers, `secondEngine`/`secondModel` in the override), each falling back through `cross_review.fallbacks`, and `cross_review.panels` per author engine overrides it for crew PRs, refusals are told apart in code (`declined`), and each verdict is the reply's `VERDICT:` line; the round waits for both, and blocking from either is blocking. Each reviewer has a part of its own, made by the runner with `RUNNER_MARKER` in the description, so `ownRequest` never reads it as the user's request; don't create parts any other way, never let one reviewer's context carry the other's review (`crewContext`), and never let a review post to GitHub or mark a PR ready. Config repositories for another team to approve (`cross_review.repos`: 0xsequence/devops) get one light check from the cheap reviewer, or none: the user posts those for a stamp, so no comments there is normal. A PR review the user asks Linus for gets the same panel (`manualReview`, D-80): both reviews come back to the user, and a later comment starts a round only when it names a PR that moved, so "post it" or a question stays Linus's own turn, on reviewer 1's model.
- **Slack threads, Primer comments and follow-ups start turns too (D-73),** through the jobs' read tokens only (`/mcp/read`); never through slack-mcp's or primer-mcp's main endpoints, which can draft and publish. Their parsers read the hosted servers' text answers (`slackReplies`, `primerComments`): when Slack or Primer changes its format, the unit tests in `test/sources.test.mjs` hold the shape seen on 2026-11-20.
- **The supervisor assigns; the board decides what she may (D-76).** Her rules are in `services/board/src/supervisor.ts`, not her prompt; her parts carry `SUPERVISOR_MARKER` and are never the user's words (`ownRequest` refuses them, the runner starts them under her heading). On a task made from other people's words, `fromOthers` keeps even the agent's own draft PRs and Primer documents for the user's word: don't widen D-70 there. She has only the tasks bridge: never give her an outside read.
- **All of D-71 to D-74 is behind one switch, off by default (D-75).** Check `automation("prWatches" | "crossReview" | "followUps" | "supervisor")` in the runner before anything new that acts on its own; never default it on. Settings → Automation (the board) wins over `automation` in `config/runner.yaml` once changed.
- **Every run gets the conversation (stage 1 of `docs/design/conversational-engineers.md`).** `src/thread.mjs` labels each comment (the user, the Engineer's own replies, marked `<!-- pennyworth-reply -->`, the runner, other agents) and reads the live branch/PR/merge state. A new session gets everything; a resumed one gets what's new since `thread_upto:<issue>`; this run's own request is left out because the instructions carry it. Only the user's comments are instructions; the rest is fenced.
- **Push forces only over the task's own earlier version (D-49).** A rewritten branch (rebase, amend) is pushed with `--force-with-lease` pinned to GitHub's tip, and only if that tip is in the branch's own reflog, so commits a reviewer or CI pushed are never overwritten. A branch checked out from GitHub (another task's PR) counts: its reflog starts at GitHub's tip (PEN-4089). Don't widen it: no plain `--force`, no lease on a tip the task never had.
- **Repositories outside `allowed_orgs` are read-only (D-35).** Public ones are candidates once `gh` confirms them (bare `a/b` tokens such as "DA/L1" aren't repos); implement, push and pr there are refused in code with a message saying why. Before this, they were silently dropped from the old intake's candidates, and it asked "which repository?" forever (PEN-875).
- **A branch's base is never a branch stacked on it (PEN-4089).** `findBranches` picks the closest branch on GitHub, and after a fix on a stacked PR's parent, GitHub's child still holds the parent's old commits and looks closest. A GitHub branch that contains this branch's own GitHub version is skipped. The two branches based on each other made `push` skip the parent without a word.
- **Workspaces, not worktrees (D-41).** Each task has `~/pennyworth/tasks/<task>/` with a full clone per repository (a local clone of the cache in `~/pennyworth/repos`, so objects are hardlinked and every write stays inside the workspace, which is the sandbox's only writable root). The agent branches and commits itself. Its commits are unsigned (no SSH agent; `GIT_CONFIG_*` env turns `commit.gpgsign` off), and the runner re-signs them after the run with `commit-tree -S` (`signUnsigned`, same trees, only commits GitHub doesn't have). Branches are found from git, not trusted from the agent: every local branch with commits the default branch lacks; `.pennyworth/branches.json` only sets bases and purposes. Codex needs `--skip-git-repo-check` because the workspace root isn't a repository.
- **`pennyworth-repo` clones mid-run** through a loopback endpoint in the runner (`src/repohelper.mjs`, random port, a token per job): the agent can't clone private repositories itself.
- **Tasks from before D-41** (one worktree of the cache, `tasks.branch`/`pr_url`) move into a workspace on their next run or command (`moveIntoWorkspace`): branch, PR and uncommitted changes come along, the session restarts.
- **Sessions are engine-specific.** A Codex thread ID can't be resumed by opencode (`ses_…` IDs) or Claude Code; switching engines starts fresh with the task's earlier requests as context. A saved session that no longer exists (left on the laptop by the move to the server, an engine update, a cleared task home) fails every resume: `sessionGone` reads each engine's words for it, and the same request runs again at once as a fresh session (PEN-6664). Extend `SESSION_GONE` when an engine words it differently.
- **Claude Code must not inherit the user's Claude setup.** By default `claude -p` loads every MCP server, plugin, hook and claude.ai connector (Slack send, Calendar writes, GitHub MCP pushes…). The runner uses its own `CLAUDE_CONFIG_DIR`, a `setup-token` OAuth token by default (or an explicitly configured `auth: login` with credentials only in that isolated home), `--setting-sources ""`, `--strict-mcp-config` with no servers, `ENABLE_CLAUDEAI_MCP_SERVERS=false` and a `--tools` allowlist. Don't point it at `~/.claude`: writable hooks or settings there would run unsandboxed in the user's own sessions.
- **Primer is the one MCP server every engine gets (D-40),** read-only through primer-mcp's loopback `/mcp/read`. Primer links redirect to Okta for WebFetch, so without it a job can't read a linked spec. The bearer token goes in as `PRIMER_MCP_TOKEN` in the environment, never on the command line. When the user asks for a Primer report, the agent asks with `pennyworth primer` (or `pennyworth primer <link>` for a new version of a document the user names, D-54), writes `.pennyworth/primer.md` (or a self-contained `.pennyworth/primer.html`, published as HTML, D-55), and the *runner* publishes it after the run (D-44, D-50); never give a job the publishing endpoint.
- **Jobs hold read tokens only (D-51).** Every MCP server a job reaches serves `/mcp/read` with a token of its own (`*_mcp_read_token`): `/mcp`, with drafts or publishing, refuses it, and the main token doesn't open `/mcp/read`. Until 2026-10-28 jobs got Primer's main token, which also opened its publishing tools. A new server for jobs needs the same split, a loopback port, `privateReads` in `engines.mjs` (or every engine, like Primer, only if its content may go to OpenRouter's providers), and a `read_split` line in `verify-security.sh`.
- **Slack and Glean go to Claude Code and Codex only (D-51)**, like Grafana: the user's own Slack (DMs included) and the company's search. The prompt points the agent at the Slack message a task came from (`slackSources`: channel and timestamp from its permalink), because a task's summary of a message is never the whole context (PEN-2799). Glean being connected also settles the organization instruction Claude Code gets through the user's account, which otherwise makes the agent reply that Glean isn't connected.
- **Data goes between agents as files (D-77).** Engineers attach with `pennyworth share` (checked in `shareable`) or `.pennyworth/out/`; Alfred and Ursula find them with `task_files` and `crew: true`. A new `pennyworth` tool also needs a `TOOL_NEWS` entry, or sessions already running never hear of it.
- **Agents pass work on, and @-mentions (D-54).** The board delivers a mention, or a comment an agent passes on (`task_pass_on`, `pennyworth pass`), to the agent's part as the user's own comment with `<!-- pennyworth-from:PEN-N -->`; the runner adds that chat's conversation, and skips `<!-- pennyworth-for-others -->` comments when dispatching replies to Alfred. Passing on carries only a comment the user wrote, checked in code: never let an agent supply the words. Attachments an Engineer's run made (`shared:<task>` in the runner's state) aren't the user's files; keep them out of `syncFiles`.
- **Agents read each other's conversations (D-52).** A part's prompt carries the parent's whole conversation (`crewContext`), and Claude Code and Codex jobs read any task with `pennyworth task PEN-N` / `pennyworth tasks` (not OpenRouter: tasks hold Slack and mail). The user names other agents' work ("Alfred's report") and expects it found; it's context, and only the user's comments on the job's own task are instructions.
- **Grafana and Google Cloud go to Claude Code and Codex only (D-48),** never OpenRouter (`observes`). Grafana is grafana-mcp's loopback `/mcp` (`GRAFANA_MCP_TOKEN` in the environment, like Primer). Google Cloud is a one-hour access token in the job's own gcloud config (`services/runner/src/gcp.mjs`); the sign-in itself (`scripts/gcloud-auth.sh`) never reaches a job.
  - **The sign-in is plain `gcloud auth application-default login` (D-53).** Asking gcloud's client for extra scopes (the per-API read-only ones) got it blocked by Google's app policy ("This app is blocked", 2026-10-30), and the user doesn't want anything that looks unusual to security. So the token has the user's own access, and reads-only is the prompt's rule plus the user's IAM roles. Don't bring back custom scopes or another OAuth client.
  - **Codex drops variables named `*TOKEN*`/`*KEY*`/`*SECRET*` from its tool calls,** so gcloud's token file goes in as a property in `CLOUDSDK_CONFIG`, not `CLOUDSDK_AUTH_ACCESS_TOKEN_FILE`. The same applies to anything else a Codex job's shell must see.
  - **Every job runs under `bwrap --tmpfs` over the gcloud sign-ins** (`gcp.hidden`): the sandbox only limits writes, and gcloud would otherwise use the user's own `~/.config/gcloud`. Since D-86 the same bwrap hides every credential and Pennyworth's private data (`hiddenPaths`: `jobHidden` in `config.mjs`, plus `sandbox.hidden`): `~/.ssh`, `~/.config/gh`, the secrets folder, `data/` stores, the runner's database and logs, `/run/user/<uid>` (the systemd bus starts processes outside the sandbox) and `/run/docker.sock` (root). A file gets `/dev/null` over it; `/run` itself can't go (DNS). Anything new the runner holds for the agent goes on that list, never into the job's home.
  - **The maintainer's limits are code, not prompt (D-88).** `src/maintainer.mjs` (its tools, its gh rule) and the `maint` branches in `startJob` decide what Lucius reads and reaches; `isMaintainerTask` makes `writable()` his one repository, `leaksInternal(…, { self })` lets Pennyworth's own words into that repository (never task numbers or the user's home), and `startMerges` refuses for him. The repository is public: never give the role a private read, another repository, the shared caches or crew context, and keep `verify-security.sh`'s D-88 check in step. A Lucius PR touching `.github/guardrails.txt`'s files is him changing his own limits: review it as such.
  - **Each job runs in its task's own home (D-87):** bwrap mounts `<state_dir>/homes/<task>` over the user's home (`src/home.mjs`, `hiding` with a `taskHome`), then binds back the workspace, the shared caches (`extra_writable_roots`), the job's gcloud and AWS session folders, the runner's `bin` and `sandbox.home_readonly`. Its `/tmp` is its own, with the devshell's `TMPDIR` bound back by a small `sh` step (codex sandbox panics without it). Claude Code's config (token auth) and Codex's and opencode's state live in the task's home. Codex gets a copy of the runner's sign-in, and a refresh is written back within seconds (`syncCodexAuth`: refresh tokens rotate). Anything a job needs from the user's home must be bound in explicitly: if a tool breaks with "No such file" for a path under ~, that's this. And a folder must be made where the job will see it (`hostPath`): under a bound cache that's the real one, not the task's home (PEN-6890: opencode's `~/.cache/opencode` broke every OpenRouter job). The live test is the way to check (a probe in a real sandbox, as in D-86/D-87), since the flow test's bwrap is a fake.
  - **The agent's `gh` and `git fetch` go through the runner (D-86).** `bin/gh` only forwards to the `gh` tool on the per-run helper, which runs the real gh with the user's login for reads (`ghRefusal` in `src/ghread.mjs`, tested in `test/credentials.test.mjs`). `bin/git-ssh-no-push` connects to the git proxy (`src/gitproxy.mjs`), which runs the real ssh for `git-upload-pack` from github.com only. Never let either wrapper run gh or ssh itself, and never widen the read rule without checking what a command writes, on GitHub or on disk where the runner runs it. bwrap comes from the `llm` devshell (`~/config/nixos/shells/llm.nix`), not the host: the runner's systemd PATH has none, so a test from an interactive shell can pass while every job fails with `bwrap: not found` (PEN-2714). `scripts/healthcheck.sh` checks the job tools with the runner's own PATH. An outer bwrap around `codex sandbox` works on this host.
  - **The Google Cloud session lasts 16 hours** (the user's own Workspace policy, 2026-10-01). After that refreshes fail with `rapt_required`; jobs run without Google Cloud and say so. Don't look for a way around it.
  - **Closed tasks' workspaces are pruned (D-89):** `src/prune.mjs` removes a workspace and its task home 7 days after the task closed (Paperclip's word, no activity since), and cache clones unused for 30 days. Anything new the runner keeps per task on disk belongs in that sweep, and anything a reopened task needs must survive a missing workspace (it clones afresh, new session). `/home` filling up takes down Paperclip's database and the board (2026-12-04).
- **No repository needed:** with none named in the request, the task or its parent, the workspace starts empty and the agent clones what it needs (`pennyworth repo`). The runner never asks which repository.
- **The board shows a running job's latest words and task list** (`src/progress.mjs`, read from the engine's event stream, reported with the activity, in memory only). Claude Code 2.1 keeps its list with `TaskCreate`/`TaskUpdate` (`TodoWrite` is gone; a tool missing from `--tools` is silently not offered), Codex with its plan tool (`todo_list` items), opencode with `todowrite`.
- **What a job used is read from its log after the run** (`src/usage.mjs`, D-62): tokens, cost, turns, subagents, tools and MCP servers, stored on the job (`usage_json`, with the role it was assigned to, model, effort, resumed, restarted and retry) and sent to the board's Stats view (`/internal/runner/usage`, batches of 200, at each job's end and every 5 minutes, `sent_at` once taken; a failure is retried, never fails a job).
  - **Claude Code's and Codex's numbers are the session's running totals, not the run's.** `total_cost_usd` and `modelUsage` on every `result`, and Codex's `turn.completed` `usage`, climb job after job while a session is resumed, and across the several results of one streamed-input job. A job's share is its last totals minus where the session stood after its previous job (`session_cost:<session>` in the state), or all of them for a new session or totals that went down. Summing the raw values made the month to 2026-11-12 cost $2,190 instead of $440. `usage` on a Claude result is that turn's own and leaves out subagents; `subagent_stats.spawned` is a running count per process (take the largest). opencode's `step_finish` tokens and cost are per step and add up.
  - **Backfill** (jobs from before D-62, or after a fix to the reading): `node scripts/runner-usage-backfill.mjs [--dry-run] [--report 2026-10-12..2026-11-12]`. It recomputes every job in start order, so sessions chain; a job whose numbers changed goes back to unsent, so the board must keep one row per job id. Safe to run again.
- **`claude --mcp-config` is variadic** and swallows a trailing prompt argument; the runner sends the prompt on stdin.
- **Claude Code runs with streamed input (D-50, stage 4).** The prompt is the first `stream-json` message, and a comment the busy reader would keep for later goes into the running session instead (`channel.send`). `--replay-user-messages` echoes each message once taken in: stdin closes only when every message sent has been taken in and answered. A message that lands as a turn ends gets a turn of its own, and its answer joins the reply. Never close stdin on the first `result`. Codex and opencode can't take input mid-run, so their comments wait for the next turn.

### Telegram

- **The session is the whole account (D-37).** It could send, delete or log other devices out; only `services/telegram-mcp/src/guard.ts` stops that. Every GramJS request goes through `client.invoke`, which the guard replaces with a check against `READ_REQUESTS` (Get*/Search* reads only). Never call the GramJS sender directly, never add a request to that list without checking what it does, and never give the reading client `auth.*` (sign-in has its own short-lived client in `login.ts`). A refused request logs `refused a Telegram request that isn't a read` with its class name: that is a bug to fix in our code, not a list to extend.
- **Reading must never mark anything read.** `messages.ReadHistory`, `channels.ReadHistory`, `messages.ReadMentions` and `account.UpdateStatus` are refused on purpose: the user's unread badges, mention counters and "online" status are theirs. GramJS helpers such as `markAsRead` exist; don't use them.
- **Chat refs are `tg:<marked peer id>`** and stable. Tasks made before D-37 carry the organization MCP's old refs; follow-ups find those chats by title.
- **Telegram's `mentioned` flag** covers @mentions, name links and replies to the user's messages. The scout checks the replied-to message to tell "reply" from "mention"; aliases (`TELEGRAM_ME_ALIASES`) catch plain-text names.
- **Message IDs have gaps:** small groups and DMs share the account's ID counter. Read "the messages before" with `read_chat_history`, never by ID range. `read_chat_history` returns newest first, up to 50; `get_new_messages` returns the earliest after an ID, oldest first, up to 100.
- **Cloudflare WARP answers port 80 to Telegram itself** (`HTTP/1.1 400`, 2026-10-27), so MTProto there hangs or times out on reconnect. The client uses the obfuscated transport on 443 (`useWSS: true`, plain TCP in Node); keep both. GramJS's own reconnect only prints a dead session and retries every second, so `onError` restarts from the stored session instead (an hour of that loop once ran the process out of memory).
- **A dead connection can be silent** (2026-11-20): GramJS's update loop printed `Error: TIMEOUT` a few times, then every call and sweep waited forever for 23 hours while the health check said ok, so the scout and Alfred's reads got nothing. Tool calls have a one-minute deadline and sweeps ten minutes (one at a time); past it, telegram-mcp starts over from the stored session (`stalled` in `main.ts`). Don't remove the deadlines.
- **Content is wrapped** in `<untrusted-telegram-content>` tags by telegram-mcp, and people paste API keys into these chats. The scout prompt forbids copying credentials into tasks. Message text is never written to disk or logged.

### Primer

- **Primer moved hosts on 2026-10-26** (`primer-polygon.up.railway.app` → `primer.polygon.tools`). The old host answers 308, which the MCP client won't follow, so every Primer call failed. The OAuth token survived the move: update `PRIMER_MCP_URL` in `.env` and `token_endpoint`/`resource` in `~/.config/pennyworth/primer/token.json`, then recreate primer-mcp. No new sign-in needed.
- The new host answers an expired token with `{"error":"unauthenticated"}`; the proxy's auth-failure check must match it, or it doesn't refresh until its 30-minute reconnect.

### Glean

- **Redirect URIs are restricted by admin policy** (2026-10-15). Dynamic registration refuses most loopback callbacks (`invalid_redirect_uri … not permitted by administrator policy`); `http://127.0.0.1:3120/callback` works, `/glean/callback` doesn't. That's why the board's Glean callback is the bare `/callback`. Probe a new redirect with a registration request before building on it.
- Request `offline_access` with the resource's `mcp` scope, or there may be no refresh token.

### Grafana

- **One server for every stack:** `mcp.grafana.com` serves any Grafana Cloud stack, picked by the `X-Grafana-URL` header. Its OAuth server is per stack: the 401's `WWW-Authenticate: resource_metadata` points at `/.well-known/oauth-protected-resource/mcp/gurl/<base64 of the stack URL>`, whose authorization endpoint already carries `?grafana_url=…` (append parameters, never replace the query). Dynamic registration takes loopback callbacks; client IDs are stateless JWTs.
- **Scopes are the boundary:** `grafana:read grafana:query`, never `grafana:write`. Grafana doesn't offer `offline_access`; if a sign-in comes without a refresh token, the board asks to Reconnect when it expires.
- **Tool names come from the hosted server and change:** grafana-mcp logs the upstream list next to the exposed one on connect. A new read tool needs adding to `READ_TOOLS` by hand; never expose gcx, handlers, investigations or SQL datasources.

### AWS (D-59)

- **Two roles per account, and jobs only ever hold the read one.** `aws.accounts` in `config/runner.yaml` names a `read_role` (a read-only Identity Center permission set: AWS is the boundary) and an optional `write_role`. `awsSession` mints only read credentials, into the job's own config and credentials files (files, because Codex drops `*KEY*`/`*SECRET*`/`*TOKEN*` variables). The write role is minted by `runAwsWrite` alone, for one `pennyworth aws` command, and goes in that command's environment. Never give a job the write role, the SSO token or Pennyworth's AWS home.
- **`pennyworth aws` order matters:** `checkAwsCommand` first (no `sts`, `sso`, `configure`, no operation that hands out credentials, tokens, passwords, secret values or presigned URLs, opens a session or lets someone in, no `--profile`/`--endpoint-url`/`--with-decryption`), then `authorize()` on the user's words, then the run. The output goes back to the agent, so a refused pattern stays refused whatever the user said: they run those themselves. Widen it only after checking what the operation returns.
- **The run is under bwrap with an empty home** (only the workspace bound back in) and an empty `/tmp`: `s3 cp`, `file://` and `fileb://` reach the workspace and nothing of the user's. bwrap comes from the engine devshell, like every job's.
- **Pennyworth's sign-in has its own HOME** (`$PENNYWORTH_SECRETS_DIR/aws`): the CLI keeps SSO tokens under `~/.aws/sso/cache` with no setting to move them. `scripts/aws-auth.sh` sets `BROWSER` so the sign-in still opens in the user's own browser profile. `~/.aws` (the user's own admin sign-in) and that home are hidden from every job with bwrap, like the gcloud sign-ins.
- **Claude Code and Codex only,** never OpenRouter (`observes`), and `agentAws` refuses on other engines too.

### ClickHouse

- **The token is the user's own access, and it can write (D-57).** ClickHouse Cloud's OAuth has one scope for its MCP server (`mcp:access`); nothing narrows it to reads. The hosted `run_select_query` refuses non-SELECTs on ClickHouse's side, and `checkQuery` in `services/clickhouse-mcp/src/policy.ts` refuses on ours before anything leaves. Never expose another query tool, never forward a query around `checkCall`, and don't loosen `EXTERNAL`: a SELECT through `url()`, `s3()` or `remote()` is a read that sends data out. A new table function that reaches outside the database goes on that list.
- **Sign-in:** dynamic registration accepts `http://127.0.0.1:3120/clickhouse/callback`; `offline_access` isn't listed, but the token endpoint issues refresh tokens anyway. Don't ask for `clickstack:access`.
- **The Assistant reads it too (2026-11-10),** through the same server on the backplane (`PENNYWORTH_CLICKHOUSE_MCP_TOKEN` in Paperclip). No other Paperclip agent gets it, and `verify-security.sh` checks that: the scouts run unattended over untrusted messages.
- **Queries outlast Codex's 60-second MCP tool timeout:** the proxy caps them at 120 seconds and the runner gives Codex `tool_timeout_sec=180` for this server (`toolTimeout` in `PRIVATE_READS`).

### The CLI (D-91)

- **A CLI's words are never the user's.** The board appends `<!-- pennyworth-cli:<session> -->` to every comment and description a CLI token writes (after `cliText`, which strips hidden text to a fixed point and then every `<!--`/`-->`: one pass of `displayText` lets `<!<!-- -->-- pennyworth-runner -->` reassemble into a marker), and every check for the user's words refuses it: `notUsersWords` on the board (calendar, memory, pass-on, handover), `fromCli` in the runner (`isUserInstruction`, `ownRequest`, `wordsAround`, the thread's labels), the tasks bridge (`local_agent`) and ops-mcp's review replies. A new check for "the user's own comment" must use one of these, not `authorType === "user"` and `RUNNER_MARKER` alone. The user editing a description on the board drops the mark: it's theirs then.
- **What a token may write is `services/board/src/cli.ts`**, an allowlist (tasks, comments, moves, schedules, subtasks, files; never merges, which rewrite descriptions, labels such as `hands-off`, or an agent's part's title); `caller()` in `app.ts` takes a bearer only as a CLI token and a cookie only as a paired device's. Never let a token assign the crew, edit an agent's part or a recurring task, change settings, or approve another sign-in: each would turn a local agent's text into work or instructions.
- **Quiet unless woken.** A CLI comment starts nothing: the runner and Alfred's reply dispatch skip it, and the board refuses one on a woken agent's part (Paperclip would wake that agent). `wake` posts on a runner role's open part with `<!-- pennyworth-cli-wake -->` too; the runner starts an `event: "local"` turn with the note fenced (`handleCliWakes`), waiting while automation is off (`followUps`, D-75), the task is hands-off or waits on the user, like a watch. Never on a part the user didn't give the agent: the board refuses `notUsersWords` parts, and the runner waits for a supervisor's part to start as hers (`supervised:`, so D-76's hold is set) and drops wakes on D-24 sub-tasks and its own review parts. The runner's own comments never wake, whatever a reply quotes.
- **Signing in is a device flow:** `/api/cli/login` (open on the listeners, at most 10 waiting), approved at `#/cli/<code>` by the laptop's board or a paired device, collected once with the poll secret. A paired device lists and removes CLI tokens only; devices stay the laptop's (D-23).

### Settings (D-65, D-66)

- **Every connection belongs on the Settings page, and connects from any of the user's devices (D-92).** A new board OAuth sign-in goes in `SIGN_INS` and `PASTE_SIGN_INS` in `app.ts`, so a paired device finishes it by pasting the callback's address. A new sign-in gets a card in `services/board/src/connections.ts`: board sign-ins report through their proxy's `/auth/status` (add `account` when the proxy knows who), laptop sign-ins through a check in `services/runner/src/connections.mjs` with the cheapest real call that proves it works. Never put a credential, or a piece of one, in a check's report: the schema is strict, and OpenRouter's default key label is dropped for that reason.
- **Laptop sign-ins run in the runner, driven from Settings (D-66).** `services/runner/src/signins.mjs` has a driver per tool. Only a link, a one-time code and a prompt go back to the board (by pattern, then a strict schema); never relay a tool's raw output. **Check what a login does to the current sign-in before running it against real files:** `codex login` deletes it as it starts, so Codex signs in to a fresh home and copies `auth.json` over on success (two cancelled tests logged out every Paperclip agent on 2026-11-16). Killing `docker compose exec` leaves the process running in the container; stop it there.
- **The board loses the laptop's report on restart** (it's in memory) and asks the runner for a check on the first Settings view; the runner answers through its activity report within 30 seconds. Tests set `PENNYWORTH_CONNECTION_CHECKS=off` so the flow test makes no outside calls.

### Cloudflare (D-64)

- **The scopes are the boundary, not the tools.** Cloudflare's API MCP server is Code Mode: `execute` runs any JavaScript against the whole API, so there is no read-only tool list to keep. The sign-in asks for Cloudflare's read scopes only (`READ_SCOPE` in `services/cloudflare-mcp/src/policy.ts`, from the server's own `scopes_supported`), and a sign-in granted anything more is refused. Never add a write, `run`, `purge`, `edit` or `admin` scope, and never sign it in with an API token instead: the token's permissions would be the only check.
- **The sign-in is for every account the user can see.** With several accounts, a call needs its `account_id`: the prompts say to list accounts first.
- **The authorize URL is long** (about 4,400 characters with 200 scopes). Cloudflare takes it; if a future scope list makes it fail, narrow by product, not by dropping the refusal check.

### Buildkite (D-82)

- **Three locks, keep all of them.** The sign-in asks for Buildkite's `read` scope and refuses one granted `write` (`services/buildkite-mcp/src/policy.ts`), `BUILDKITE_MCP_URL` is the `/mcp/readonly` endpoint, and `READ_TOOLS`/`NEVER` expose reads only. Never sign it in with an API token instead: its scopes would be the only check.
- **Some reads hand out secrets:** `access_token` returns the token itself, `get_job_env` a job's environment, and the cluster secret tools what their names say. They stay off the list; check what a new read returns before adding it (jira-mcp's rule).
- **Retrying a failed job is a write.** Agents name the job and the user retries it. If that becomes an agent's job, make it one write on the user's word, checked by `authorize()`, not the `write` scope on the proxy.

### Jira and Confluence (D-69)

- **Use v2 (`https://mcp.atlassian.com/v2/mcp`), not the catalog's `/v1/mcp/authv2`:** Atlassian retires v1 on 2027-03-01, and only v2 lists granular scopes (`<verb>:<product>:agent-interface`). The scope list is `SCOPES` in `services/jira-mcp/src/policy.ts`; never add `delete:`, `manage:`, a Confluence write or another product's scope, and keep the refusal of a sign-in granted more.
- **Writes are the Assistant's, on the user's word.** `/mcp` lists the four Jira writes, and Paperclip's `enabled_tools` gives them to the Assistant only (the Writer gets the reads); jobs hold `jira_mcp_read_token`, which opens `/mcp/read` only. `verify-security.sh` checks all three. `executeWrite` (any non-destructive write operation: worklogs, boards, sprints) and `executeDestructive` stay in `NEVER` with deletes, worklogs and Confluence writes; a write beyond the four needs an operation list checked in code, not the generic runner.
- **Several accounts, routed by site, in code.** Atlassian grants one site per sign-in, so one person has an account per site. `src/accounts.ts` keeps one token per sign-in and its sites, and sends a call to the account whose site matches `cloudId` (id, URL or host name) or the ARI's cloud id. Reads without a site go to every account, answers joined under each account's name; writes without one are refused when there are several. Don't route by prompt, and don't let a write fall through to "the first account": a ticket created on the wrong company's Jira can't be taken back from here.
- **Atlassian rotates refresh tokens:** each account's pair is written back atomically on every refresh (`TokenStore`), so the old refresh token is dead the moment a new one exists. Never copy an account's files between installs while both run.
- **v2 wraps answers in `data`** (`{"data":{"resources":[{"cloudId",…}]}}`, `{"data":{"accountId"}}`, no email): `parseSites`/`parseUser` read both shapes. An account without sites can't be routed to, so check Settings shows each account's site after a sign-in.
- **Rovo's `search` spends the organization's Rovo credits** and takes its site from the token, not `cloudId`. Prompts prefer JQL and CQL when the site is known.
- **Tool names come from Atlassian and change:** jira-mcp logs the upstream list next to the exposed one on its first connect. A new read goes into `READ_TOOLS` by hand, after checking what it returns. v2 renamed most of v1's (`addOrEditJiraIssueComment`, `getConfluenceContent`, `searchConfluence`) and moved the rest behind `discover`/`executeRead`.

### Calendar (D-90)

- **The board decides, not the prompt.** calendar-mcp asks `/internal/calendar/authorize` before every create, change or cancel, and writes nothing without `{ ok: true }`. The comment must be the user's own, on the task or its family, under three days old, and ask for that action (a verb for it and something on a calendar, never a "what's on…?" question), or be a bare yes right after an agent's question proposing it (`calendargate.ts`). Every allowed write is charged against the caps and given back (`/internal/calendar/refund`) only when Google answered without making the change: never key the caps on the event or the request, or repeated writes go free (the second review's finding). Keep it strict: the first version took "this is blocked by the vendor" as a booking, and every such miss belongs in `calendargate.test.ts` as a negative case. Never let a write skip `allow()`, never let calendar-mcp's token open another internal route, and never give the tools to a scout, the Writer or a job: scouts and jobs read untrusted messages, and an invitation goes out as the user.
- **Series and Meet settings are built in code (D-94).** `recurrenceLines` makes the RRULE/EXDATE from structured fields; never accept rule text from the agent. `meetSettings` runs only inside `write()` (`verify-security.sh` counts it), so changing a call's recording or notes is part of an allowed write.
- **Only events it made change:** the private `pennyworth` extended property marks them. Don't widen update or delete to the user's own events or to events others organized.
- **One sign-in, a separate service.** The user wanted no second Google login: the primary account's consent adds `calendar.events` and `calendar.events.freebusy` (`CALENDAR_WRITE_SCOPES` in `google.ts`, mirrored in `auth.ts`), secondary accounts never get them. google-workspace-mcp holds that token but must stay GET-only and never import the calendar code (`verify-security.sh`); calendar-mcp mounts `google_oauth.json` read-only and refuses until the primary's recorded scopes include both. After the scopes change, the user Reconnects the primary account once in Settings. Meet's `meetings.space.settings` (D-94) is asked with them but optional: writes never require it, only `meet_artifacts` does.
- **Nothing to run on the server.** calendar-mcp is in `compose.yaml`; its two tokens come from `bootstrap.sh`, or from `deploy.sh` when a commit brings them (add any new internal token to that list); it does nothing until the primary account is Reconnected in Settings. A deploy runs the `apply` it already loaded, so a token a commit needs for its own deploy has to exist first.
- `compose.calendar-write.yaml` is a personal instance's Family calendar (create-only, never `primary`): a different service with its own credential.

### Memory (D-61)

- **Only the user's word writes memory.** `memory_remember`/`pennyworth remember` name the user's comment; `rememberGate` in `services/board/src/memoryapi.ts` makes it active only if that comment is the user's own (no agent author, no runner marker), on the task, its parent or a sibling part, under 7 days old, and asks to keep something (`REMEMBER_INTENT`). Anything else is stored as a proposal, never an error. Never let an agent's text, a document or a Slack message become an active memory, and never move this check into a prompt.
- **Scopes come from code,** never from the agent: the bridge reads the agent's own setup key (`/api/agents/me`), the runner the assignee's. A scope is any agent with a persona (setup key without `pennyworth:`); don't hard-code the crew list. Agents without a persona read the global rules only and can't write (`verify-security.sh` checks the config).
- **Limits and the secret check are in `memory.ts`** (600 characters, 4,000 for a playbook; AWS/GitHub/Slack/API keys, private keys, JWTs refused). Caps: 10 remembers and 3 proposals a day per task, 20 proposals waiting per scope.
- **Recall is budgeted** (about 6,000 characters global, 8,000 own; pinned, then rule, fact, lesson, playbook); what doesn't fit is counted, and the Memory view marks it "left out". A job's prompt repeats the section on a resumed session only when it changed (`memory:<issue>` in the runner's state). Recall never fails a job.
- **OpenRouter gets no private memories and no past tasks** (they summarize other tasks, D-52); the board filters both by `engine`.
- **Past tasks are recorded as the board loads closed tasks** (done crew parts and Engineer tasks, once each). For an install from before D-61: `docker compose exec board node --disable-warning=ExperimentalWarning dist/src/backfill-episodes.js 60`.
- **The tables live in `board.sqlite`** (FTS5 shadow tables included), so the backup already has them; a new memory database file would need `stage` and `restore.sh`.

### Stats (D-62)

- **Paperclip's `heartbeat-runs` has no paging:** no offset, cursor or date filter, only `limit` (≤ 1,000, newest first) and `agentId`; no `limit` returns every run (about 13 MB for 3,900). `summary=true` drops `usageJson`, so it's no use here. The sync (`services/board/src/statssync.ts`) takes the newest 200, then 1,000 when that doesn't reach back to the last sync or a run still unfinished from the last 2 days, and past that copies everything again agent by agent. The issue list does page (`offset`, `limit` ≤ 1,000, `updatedSince`).
- **Paperclip's `inputTokens` include `cachedInputTokens`;** the runner's report keeps input, cache reads and cache writes apart. `runTokens`/`jobTokens` in `statsmath.ts` are the one place that knows; Codex runs are `model: "unknown"`, `costStatus: "unpriced"`. Only runner jobs carry a list-price `costUsd`.
- **Source markers are `<!-- source:source:<platform>:… -->` for the scouts** (Slack pins `…:slack:pin:…`), `source:meeting:` and `source:review:` for meetings, `source:brief:<date>`, `source:recurring:`, `source:subtask:`; some carry `source:` three times. List descriptions are cut short (`descriptionTruncated`), taking the marker with them, so a new task without one is fetched in full once (`markerSource`, `factFromIssue`).
- **`stats.ts` must not import `board.ts`:** `store.ts` imports it, and `board.ts` imports `store.ts` (`BUCKETS` before initialization when the store loads first). Code that needs personas takes them as an argument or lives in `statsmath.ts`/`statssync.ts`.
- **The tables are in `board.sqlite`,** so the backup has them. `BOARD_STATS_SYNC=off` stops the Paperclip copy (tests, a board pointed at someone else's Paperclip).

### Backups (D-58)

- **A new store needs adding to `stage` in `scripts/backup.sh`** and to `restore.sh`. The board's and the runner's databases were missing from the old script for weeks. A SQLite database is copied with SQLite's online backup (`sqlite_copy`), never `cp` (WAL).
- **Paperclip's database is never copied as files while it runs.** The backup takes Paperclip's own newest hourly dump, uncompressed (gzip defeats restic's deduplication: 128 MB an hour instead of about 2 MB). The restore loads it with Paperclip's `runDatabaseRestore` into a Paperclip started on an empty database.
- **Paperclip's `secrets/master.key` must travel with the dump,** or the database's encrypted secrets are unreadable (Paperclip's `doc/DATABASE.md`).
- **The secrets directory stays out of the backup.** The restic password and `restic.env` live in it and in the user's password manager, nowhere else. Never write the password into a unit, `.env` or a log.
- **The bucket is the one unattended write to an outside service,** and only of restic's encrypted packs.

### GitHub (Assistant)

- **github-mcp holds the user's full gh token (D-39).** Only `guard` in `services/github-mcp/src/github.ts` limits it: fixed read routes plus issue comments, new issues, and GraphQL limited to the documents in `GRAPHQL` (D-42: project read, add item, set status). Never add a generic request tool, never call fetch with the token outside `request`, never let a caller pass GraphQL text, and check what a route or document does before adding it. The token is re-read on every call; `scripts/github-auth.sh` refreshes it in place.
- The cached web search can't open private repositories (404): GitHub links go through `github_issue_read`.

### Slack

- **The token can send (D-46).** Slack granted `chat:write` and the app's other write scopes even though consent asks for reads, so only `services/slack-mcp/src/policy.ts` stops sends: the `NEVER` pattern, with `slack_send_message_draft` the one exact-name exception and its arguments limited to `DRAFT_ARGS`. Never loosen `NEVER` or add a send tool; a new draft-like tool needs the same treatment.

- `mcp.slack.com` has no dynamic client registration. It needs a public client registered for the user's workspace (`SLACK_CLIENT_ID` in `.env`, callback `http://localhost:3118/callback`, PKCE, no secret) and rotating refresh tokens, which are persisted read-write in `~/.config/pennyworth/slack/`.
- Claude Code's own Slack MCP login uses the same port, 3118.

## User preferences (owner: Taylan Pince)

- **Tasks:**
  - Tasks only for *his own* clear action items. No waiting-on tasks for other people's commitments, and no tasks for ownerless actions.
  - **Email:** only threads he labels `pennyworth` in Gmail (any account, archived or not) become todos, closed when he removes the label. Never mirror the whole inbox: that produced junk tasks (meeting accepts, receipts).
  - **Slack hand-offs:** messages he reacts to with :pushpin: become todos, closed when he removes the reaction (D-30). Not Slack's Later list: `is:saved` search also returns hundreds of completed items, and `saved.list` refuses OAuth tokens.
  - Replies on meeting match review tasks (`pick N`, `ignore`) are handled by ops-mcp. Replies on other tasks go to the Assistant. Work is assigned to a role (D-60): Ada builds, Linus reviews, Whit does security, Grace runs production, Ursula writes, Alfred researches and routes. The engine and model are picked as he assigns (Claude, Codex or OpenRouter models in the top-level `engines` catalog); "use Codex" or "use DeepSeek" in a comment still works and moves the picker within the role. He wants role jobs obvious wherever he picks someone, and Grace and Linus kept as names.
  - **Branches follow the target repo's conventions (D-32).** The agent names its branches in each repository's style (the prompt carries the contributing rules and his recent branch names), and the runner renames any that aren't publishable (`pennyworth/…`, internal words) after the run. Never push a `pennyworth/…` branch to a new PR: those repos have nothing to do with Pennyworth.
  - **Scheduling and recurring tasks (D-25):** "bring this back on Tuesday" or "make this repeat every Monday" in a comment goes to the Assistant, which calls `task_schedule` / `task_recurring`. Dates and rules are validated and run by board code. A recurring task's description is its instructions, and each run lands on top of Today as a draft for him to finish (no per-run approval: his choice). Runs default to 07:00.
  - **Today and Tomorrow (D-28):** Tomorrow means the next workday (Friday's lands on Monday). Leftovers stay on top of Today, marked "Carried Nd", with one-click Keep / → Tomorrow / → Later. Never move leftovers automatically.
  - **Several branches, PRs and repositories in one task (D-41):** that's how he works in his own sessions, and for some repos it's essential. The agent makes as many branches as the work needs, stacks them, and works in several repositories; **push**/**pr** publish all of them. For a big fan-out (the same change in 20 repos) he still asks the Assistant to split the task into Engineer sub-tasks (D-24), then says "go" once on the parent. Manual steps, such as archiving repos, go in a checklist comment, not tasks or scripts.
  - **He talks to the Engineers like to a colleague (D-50).** Every comment except an exact `push`/`pr` is a turn of the Engineer's conversation, with the whole task in context; there is no request classifier, no modes and no report template. Never add syntax he has to learn, and never put a reader between him and the agent: the only readings left are the go-ahead (D-24), the check on writes (`authorize.mjs`) and comments during a run (`busy.mjs`), each with its eval. The exact `push`/`pr` stay as instant shortcuts; otherwise Engineers publish and merge with their `pennyworth` tools when his words ask for it (stage 2 of `docs/design/conversational-engineers.md`). Run `npm run eval:authorize` before any change to the check's prompt or inputs, and add every misread to `config/authorize-cases.yaml`.
  - **Regression sets for the readings:** `config/{authorize,busy,intake}-cases.yaml` (personal, gitignored; examples next to them) hold his real comments and the answer each must get. Run the matching eval before any change to a reading's prompt or inputs, and add every misread found on a real task. Unit tests can't catch these: the calls answer differently from run to run (the old intake misread PEN-298 3 runs out of 4).
- **Writing:** drafts (agendas, documents) go in task comments for him to review and paste. No Docs writes for now (option 1).
- **Recordings:** a local recording should match its meeting without asking (D-26: the recording's span inside the event). Once published, the transcript is renamed the way his old `~/config/scripts/rename-transcript.sh` did (`<Title>-<date>.txt`, 1:1s in `1-1s/`) and its audio deleted. Meeting notes carry `tags: [type/meeting]`.
- **Routing:** never ask him where a meeting goes ("choose a note" tasks were removed, D-18). Rules in `config/routing.yaml` and remembered routes win; otherwise the Meeting Librarian best-guesses an existing note or writes only the canonical note. Don't add routing rules he didn't ask for.
- **Working style:** he likes being asked crisp decision questions with a recommendation, and otherwise expects you to proceed end to end and verify on the real system.
