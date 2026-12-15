# Pennyworth on its own server

How a server install is put together (D-84). The steps to set one up are in the README's [Deploying on a server](../../README.md#deploying-on-a-server); `scripts/server/provision-ubuntu.sh` does the system part.

## What's where

- **This install (D-97):** `atlas`, a PC at home with one NVMe and no disk encryption, so it starts on its own after a power cut and nothing below about LUKS and `pennyworth-unlock` applies to it. Its tailnet name is `pennyworth`; SSH is also open to the home LAN (`PENNYWORTH_SSH_FROM`).
- **Disks:** on a dedicated server, two disks mirrored (Linux RAID1): `/boot`, `/` and `/home`. GRUB is on both disks, so either one can fail without losing anything.
- **`/home` is LUKS**, labelled `pennyworth-home`, with no crypttab entry, and it's never unlocked at boot. It holds everything with secrets or state:
  - the checkout, with `data/`
  - `~/.config/pennyworth`
  - the runner's state
  - the task workspaces

  Docker and the user's systemd manager have `RequiresMountsFor=/home/<user>`, so after a reboot nothing runs until `pennyworth-unlock`. A crypttab entry made boot wait forever for a passphrase. Security updates install themselves but never reboot (`/etc/apt/apt.conf.d/52pennyworth`).
- **Access:** SSH by key only.
  - root takes the key the provider installed.
  - The Pennyworth user takes `PENNYWORTH_SSH_KEY`, from `/etc/ssh/authorized_keys/<user>`, so it works while `/home` is locked. Local forwards are allowed (`AllowTcpForwarding local`) for the sign-ins that come back to the server's loopback.
  - The user has no sudo: the runner and every job run as it.
  - ufw allows nothing in but the tailnet and Tailscale's UDP port, plus port 22 until `PUBLIC_SSH=0`.
- **Docker's published ports bypass ufw.** Every port in `compose.yaml` stays on 127.0.0.1, `BOARD_LAN_BIND` included. Devices reach the board through `tailscale serve`, which connects from the egress network's gateway (`10.231.1.1`, in `BOARD_LAN_CLIENTS`).
- **Tailscale runs with `--accept-dns=false`.** The tailnet's resolver answered public names with addresses that timed out (2026-11-29), which breaks apt and every outside call.
- **Clients:** laptops and phones use `https://pennyworth.<tailnet>.ts.net` as paired devices. A laptop whose DNS doesn't resolve tailnet names (Cloudflare WARP) needs that name in `/etc/hosts`.
  - Settings' sign-ins work from a paired device: the provider's last page, a `127.0.0.1:3120` address that doesn't load, is pasted back into Settings (D-92). What's still loopback-only (pairing, Telegram's sign-in) goes through an SSH forward opened when needed.
  - So do the terminal sign-ins that listen on a port: Slack 3118, Primer 3133, and Google on `GOOGLE_AUTH_PORT`.
- **Toolchains:** Nix is a package manager here, not the OS.
  - Node 24, restic and gh come from nixpkgs in `/nix/var/nix/profiles/pennyworth`.
  - The runner's devshells come from the flake in `devshells.flake`.
  - Ubuntu refuses unprivileged user namespaces to programs without an AppArmor profile that allows them. `/etc/apparmor.d/pennyworth-nix-sandbox` allows them for the Nix store's `bwrap` and Codex's sandbox, nothing else.
- **GitHub:** the server has its own key, registered for authentication and signing, so revoking it never touches a laptop's key. Organizations with SAML SSO need it authorized.
- **Units:** `~/.config/systemd/user/pennyworth-{runner,backup,transcripts}.*`, written by `provision-ubuntu.sh units`. The transcript watcher watches `PENNYWORTH_TRANSCRIPTS` and its direct subfolders as they were when the units were written.
- **Settings:** `/etc/pennyworth/provision.env` (no secrets) keeps what the first run was given, so a re-run needs no variables.

## Deploying updates

`scripts/server/deploy.sh` (D-85), from `pennyworth-deploy.timer` every 5 minutes or by hand. The server pulls; nothing pushes to it, and GitHub holds no credentials for it.

- **What deploys:** the newest `origin/master`, and only when:
  - it's a fast-forward of what runs, and the checkout has no local edits (untracked personal config is fine)
  - GitHub shows its signature verified (PR merges are signed by GitHub)
  - the `ci` check passed on it
  - it wasn't rolled back before
- **Waiting for jobs:** a change under `services/runner/` waits until no coding job is running, so a restart never cuts one short.
- **How:**
  1. `git reset --hard` to the commit, and `npm ci` where a host lockfile changed.
  2. `docker compose up -d --build`, which recreates only the containers whose image or config changed.
  3. `paperclip-setup.mjs` if the agents' config changed, and a runner restart if its code changed.
- **Checks:** the healthcheck's failing checks are compared before and after, so a sign-in that was already expired doesn't count. A new failure, or failing security checks, rolls back the same way: back to the previous commit, never to retry this one. Then it files a task for you.
- **Needs a person:** a change to the example config or to `provision-ubuntu.sh` also files a task. Those need you: new config keys, or a root run of the setup.
- **Another install** (a personal instance on its own names) runs the same script: its runner unit, runner state and the Compose services it runs come from its `.env` (`docs/deployment/instances.md`).
- **Where to look:** `journalctl --user -u pennyworth-deploy`, plus `~/.local/state/pennyworth-deploy/` (`last.log`, `deployed`, `rolled-back`).

## Moving an existing install onto a server

`scripts/server/migrate.sh`, run on the old host:
- `seed` copies what can go while everything still runs. That's the checkout, `~/config`, reference docs, transcripts, vault folders, and the workspaces of open tasks (left out: build caches, and repositories whose work is all on GitHub).
- `cutover` stops the old host in stages and moves the live state. The server needs the same user name, uid and paths as the old host.

Two installs must never run at once: two runners race on one Paperclip, and Atlassian's rotating refresh tokens break the other install's sign-in. On a slow or tunnelled uplink (WARP throttled Tailscale to about 0.2 MB/s), pause the VPN for the copy.

## Moving from one server to another (D-97)

Both machines run the same setup, so the whole home moves, not a selection. As root on the new server, with a temporary key that root on the old one accepts, and the new one provisioned (`system`, `units`, no Pennyworth units enabled):

1. `rsync -aHAX --numeric-ids root@<old>:/home/<user>/ /home/<user>/` while the old one runs.
2. On the old one: stop `pennyworth-deploy.timer`, wait for no running job, `scripts/backup.sh --offsite`, stop the runner, transcripts, backup and Syncthing units and `docker compose down`, then disable those units.
3. The same rsync again, and a frozen copy of the result on the new server.
4. Swap the tailnet names (`tailscale set --hostname`), `tailscale serve --bg http://127.0.0.1:80` on the new one, `docker compose up -d --build`, enable the units, then `healthcheck.sh`, `verify-security.sh` and `backup.sh --verify`.
5. Update clients that pin the old tailnet address, and remove the temporary key from both.

## Rollback

The old host's copies are never deleted. To go back:

1. Stop the server's stack and units.
2. Copy `data/`, `~/.config/pennyworth` and the runner's state back.
3. Re-enable the old host's units.
