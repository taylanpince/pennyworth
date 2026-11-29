# Pennyworth on its own server

Pennyworth runs on a machine that's always on (D-84): a Hetzner dedicated server (AX41, Ubuntu 26.04 LTS) today, and maybe the home PC later, set up the same way by `scripts/server/provision-ubuntu.sh`. The laptop is a client, like the phone:
- the board is `https://pennyworth.<tailnet>.ts.net` (`tailscale serve`), for paired devices only; the laptop's `/etc/hosts` names it (`modules/networking.nix`), because WARP's DNS doesn't resolve tailnet names
- transcripts sync to the server
- the board's loopback-only actions (pairing a device, a proxy's Connect/Reconnect, whose OAuth callbacks are `127.0.0.1:3120`) go through an SSH forward opened when needed: `ssh -N -L 3120:127.0.0.1:3120 taylan@pennyworth`, then `http://127.0.0.1:3120`

## What's where

- **Disks:** two NVMe drives mirrored (Linux RAID1): `/boot`, `/` (160 GB) and `/home` (the rest). GRUB is on both disks, so either one can fail without losing anything.
- **`/home` is LUKS**, labelled `pennyworth-home`, with no crypttab entry, and it's never unlocked at boot. It holds everything with secrets or state:
  - the checkout
  - `~/.config/pennyworth`
  - `data/`
  - the runner's state
  - the task workspaces
  - `~/config` (the devshells)

  Docker and taylan's user manager have `RequiresMountsFor=/home/taylan`, so after a reboot nothing runs until it's unlocked. From the laptop:

  ```sh
  ssh root@pennyworth pennyworth-unlock < ~/.config/pennyworth-server/luks-passphrase
  ```

  The passphrase is in that laptop file (0600) and in the password manager, nowhere else. Security updates install themselves but never reboot (`/etc/apt/apt.conf.d/52pennyworth`): reboot by hand, then unlock.
- **Access:** SSH by key only. On the laptop, `~/.ssh/config` maps `pennyworth` to its tailnet address with `HostKeyAlias pennyworth`, because WARP's DNS doesn't resolve tailnet names.
  - root takes the laptop's key.
  - taylan takes the laptop's key, in `/etc/ssh/authorized_keys/taylan`, so it works while `/home` is locked. Local forwards are allowed (`AllowTcpForwarding local`) for the board's loopback-only actions.
  - taylan has no sudo: the runner and every job run as taylan.
  - ufw allows nothing in except the tailnet and Tailscale's UDP port, plus port 22 until `PUBLIC_SSH=0`.
- **Docker's published ports bypass ufw.** Every port in `compose.yaml` stays on 127.0.0.1, `BOARD_LAN_BIND` included. The phone reaches the board through `tailscale serve`.
- **Toolchains:** Nix is installed as a package manager, not as the OS. Node 24, restic and gh come from nixpkgs in `/nix/var/nix/profiles/pennyworth`, as on the laptop, and the runner's devshells come from the server's copy of `~/config/nixos`.
  - Ubuntu refuses unprivileged user namespaces to programs without an AppArmor profile that allows them. `/etc/apparmor.d/pennyworth-nix-sandbox` allows them for the Nix store's `bwrap` and Codex's sandbox, nothing else.
- **GitHub:** the server has its own key, `~/.ssh/pennyworth`, made there and never copied. It's registered on the user's account as an authentication key and as a signing key ("pennyworth server"), and git signs with it. Revoking that entry cuts the server off without touching the laptop's key. Organizations with SAML SSO need the key authorized for SSO. `gh` on the server holds the same token as the laptop's.
- **Units:** taylan's `~/.config/systemd/user/pennyworth-{runner,backup,transcripts}.*` are written by `provision-ubuntu.sh units`, with the same content as the laptop's Home Manager ones (`nixos/home/pennyworth.nix`). They're enabled at cutover.

## Setting up a server

1. Install Ubuntu 26.04 from the Hetzner rescue system with `installimage`, using this config:

   ```text
   SWRAID 1
   SWRAIDLEVEL 1
   PART /boot ext4 1024M
   PART / ext4 160G
   PART /home ext4 all
   HOSTNAME pennyworth
   ```

   Before rebooting, put the host key you pinned into `/etc/ssh` on the installed system.
2. Copy `scripts/server/provision-ubuntu.sh` to the server and run, as root:
   - `provision-ubuntu.sh system`
   - `provision-ubuntu.sh home < passphrase` (over SSH stdin, from the laptop file)
   - `pennyworth-unlock`
   - `provision-ubuntu.sh units`
3. Run `tailscale up --hostname pennyworth`, approve the machine, then `tailscale set --accept-dns=false`. The tailnet resolver answered public names with addresses that timed out (2026-11-29), which breaks apt and every outside call. Then:
   - `tailscale serve --bg --https=443 http://127.0.0.1:80`
   - `PUBLIC_SSH=0 provision-ubuntu.sh system`
   - in Robot, set a firewall that drops new inbound connections
4. As taylan:
   - `ssh-keygen -t ed25519 -N "" -C "pennyworth server" -f ~/.ssh/pennyworth`, then add the key on GitHub as an authentication key and as a signing key
   - git config: name, email, `gpg.format ssh`, `user.signingkey ~/.ssh/pennyworth`, `commit.gpgsign`
   - `gh auth login --with-token`, fed from `gh auth token` on the laptop over SSH stdin
   - `scripts/cad/setup.sh`

## Moving Pennyworth onto it

1. Run `PENNYWORTH_TAILNET=<tailnet>.ts.net scripts/server/migrate.sh seed` on the laptop. It copies, while everything still runs there:
   - the checkout
   - `~/config`
   - the reference docs, transcripts and vault folders
   - the workspaces of open tasks, or tasks touched in the last 7 days

   It's repeatable, and rsync skips what's already there, so run it again right before cutover.
2. Run `… scripts/server/migrate.sh cutover`. It:
   - stops the runner, the watcher, the backup timer and the stack on the laptop
   - takes a last backup
   - copies `data/` (with only the newest Paperclip dump), the secrets and the runner's state
   - points the board's LAN listener at loopback
   - builds and starts everything on the server, and enables taylan's units
3. On the server, run `scripts/healthcheck.sh` and `scripts/verify-security.sh`.
4. Settings → sign in to Codex for jobs (a fresh sign-in, so the laptop's own `codex` keeps its token). Check the other cards.
5. Laptop: in `nixos/home/taylan.nix`, replace `./pennyworth.nix` with `./pennyworth-client.nix`, then `make switch`. **Do this the same day:** until then a reboot would start the laptop's runner and backup timer again.
6. Syncthing:
   - Read each side's device ID with `syncthing --device-id`.
   - Add each device to the other by its tailnet address (`tcp://pennyworth:22000`, `tcp://bloomware:22000`).
   - Share `~/Documents/transcripts` both ways as `pennyworth-transcripts`.
   - The server's Syncthing is Ubuntu's (`systemctl --user enable --now syncthing`), configured with `syncthing cli`. The laptop's is in `pennyworth-client.nix`.
7. Laptop and phone: open the SSH forward, click **Phone** on `http://127.0.0.1:3120`, and pair each at `https://pennyworth.<tailnet>.ts.net` (on the phone, add it to the Home Screen again).

Two installs must never run at once: two runners race on one Paperclip, and Atlassian's rotating refresh tokens break the other install's sign-in.

## Rollback

The laptop's copies are never deleted. To go back:

1. Stop the server's stack and units.
2. Copy `data/`, `~/.config/pennyworth` and the runner's state back the same way.
3. Put `./pennyworth.nix` back in `taylan.nix` and run `make switch`.
