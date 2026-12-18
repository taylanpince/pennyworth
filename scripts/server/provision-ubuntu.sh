#!/usr/bin/env bash
# Set up an Ubuntu server for Pennyworth (D-84). Run as root on the server; every step is
# safe to run again.
#
#   provision-ubuntu.sh system          packages, Docker, Nix, Tailscale, firewall, SSH, user
#   provision-ubuntu.sh home < pass     turn the /home partition into LUKS (only while it's empty)
#   provision-ubuntu.sh units           the user's Pennyworth units (installed, not enabled)
#
# Settings, from the environment on the first run and kept in /etc/pennyworth/provision.env
# (no secrets) so later runs need none:
#   PENNYWORTH_USER         the account Pennyworth runs as (required)
#   PENNYWORTH_SSH_KEY      the public key that may log in as that account (required)
#   PENNYWORTH_TZ           time zone, e.g. Europe/Madrid (default UTC)
#   PENNYWORTH_UID          default 1000, PUID in .env
#   PENNYWORTH_REPO         the checkout (default /home/<user>/pennyworth)
#   PENNYWORTH_TRANSCRIPTS  the transcripts folder (default /home/<user>/Documents/transcripts)
#   PENNYWORTH_SSH_FROM     a network also allowed to SSH in, e.g. a home server's LAN 192.168.7.0/24
#                           (default none: the tailnet only)
#
# The user gets no sudo: the runner and every job run as it. Root keeps SSH by key, and the
# user's sudo is only taken once that works (a machine of your own may come with no other way
# in). /home is never unlocked at boot
# (pennyworth-unlock does it), and Docker and the user's services require it, so nothing ever
# starts on an empty home.
set -euo pipefail
umask 022

conf=/etc/pennyworth/provision.env
if [ -f "$conf" ]; then
  # Values from the environment win; the file fills in the rest.
  while IFS='=' read -r k v; do
    case "$k" in PENNYWORTH_*) [ -n "${!k:-}" ] || eval "$k=$v" ;; esac
  done < "$conf"
fi
user="${PENNYWORTH_USER:?set PENNYWORTH_USER (the account Pennyworth runs as)}"
ssh_key="${PENNYWORTH_SSH_KEY:?set PENNYWORTH_SSH_KEY (the public key that may log in)}"
tz="${PENNYWORTH_TZ:-UTC}"
uid="${PENNYWORTH_UID:-1000}"
repo="${PENNYWORTH_REPO:-/home/$user/pennyworth}"
transcripts="${PENNYWORTH_TRANSCRIPTS:-/home/$user/Documents/transcripts}"
ssh_from="${PENNYWORTH_SSH_FROM:-}"
# Public SSH stays open until Tailscale is up; then run with PUBLIC_SSH=0.
public_ssh="${PUBLIC_SSH:-1}"
# The tools the units run with: node 24, restic and gh from nixpkgs, as on the laptop.
profile=/nix/var/nix/profiles/pennyworth
nixpkgs="github:NixOS/nixpkgs/nixos-26.05"

# Ubuntu's archive sits behind a CDN that answers 520/522 now and then: retry before giving up.
apt_update() {
  for i in 1 2 3 4 5; do apt-get update -q && return; echo "apt-get update failed, retrying ($i)" >&2; sleep $((i * 10)); done
  return 1
}
say() { printf '\n== %s\n' "$*"; }
[ "$(id -u)" = 0 ] || { echo "error: run as root" >&2; exit 1; }
. /etc/os-release

# An apt repository for this release, or the last LTS it has (new releases lag).
repo_suite() {
  local base="$1"
  for s in "$VERSION_CODENAME" noble; do
    curl -fsI "$base/dists/$s/Release" >/dev/null 2>&1 && { echo "$s"; return; }
  done
  echo "error: no suite at $base" >&2; exit 1
}

system() {
  say "Packages"
  export DEBIAN_FRONTEND=noninteractive
  apt_update
  apt-get full-upgrade -yq
  apt-get install -yq --no-install-recommends \
    ca-certificates curl gnupg git rsync sqlite3 jq xz-utils cryptsetup ufw apparmor apparmor-utils \
    unattended-upgrades syncthing git-lfs htop tmux acl
  mkdir -p "$(dirname "$conf")"
  for k in PENNYWORTH_USER PENNYWORTH_SSH_KEY PENNYWORTH_TZ PENNYWORTH_UID PENNYWORTH_REPO PENNYWORTH_TRANSCRIPTS PENNYWORTH_SSH_FROM; do
    case "$k" in
      PENNYWORTH_USER) v="$user" ;; PENNYWORTH_SSH_KEY) v="$ssh_key" ;; PENNYWORTH_TZ) v="$tz" ;;
      PENNYWORTH_UID) v="$uid" ;; PENNYWORTH_REPO) v="$repo" ;; PENNYWORTH_TRANSCRIPTS) v="$transcripts" ;;
      PENNYWORTH_SSH_FROM) v="$ssh_from" ;;
    esac
    printf '%s=%q\n' "$k" "$v"
  done > "$conf"
  timedatectl set-timezone "$tz"

  say "Security updates without reboots (a reboot needs pennyworth-unlock)"
  cat > /etc/apt/apt.conf.d/52pennyworth <<'EOF'
Unattended-Upgrade::Automatic-Reboot "false";
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
EOF

  say "Docker (Docker's repository)"
  install -m 0755 -d /etc/apt/keyrings
  curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
  echo "deb [arch=amd64 signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $(repo_suite https://download.docker.com/linux/ubuntu) stable" \
    > /etc/apt/sources.list.d/docker.list
  say "Tailscale (Tailscale's repository)"
  local ts; ts="$(repo_suite https://pkgs.tailscale.com/stable/ubuntu)"
  curl -fsSL "https://pkgs.tailscale.com/stable/ubuntu/$ts.noarmor.gpg" -o /etc/apt/keyrings/tailscale.gpg
  echo "deb [signed-by=/etc/apt/keyrings/tailscale.gpg] https://pkgs.tailscale.com/stable/ubuntu $ts main" \
    > /etc/apt/sources.list.d/tailscale.list
  apt_update
  apt-get install -yq docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin tailscale
  systemctl enable --now tailscaled

  say "Docker and $user's services wait for /home"
  for unit in docker.service "user@$uid.service"; do
    mkdir -p "/etc/systemd/system/$unit.d"
    printf '[Unit]\nRequiresMountsFor=/home/%s\n' "$user" > "/etc/systemd/system/$unit.d/pennyworth.conf"
  done
  mkdir -p /etc/docker
  [ -f /etc/docker/daemon.json ] || echo '{ "log-driver": "local" }' > /etc/docker/daemon.json
  systemctl daemon-reload
  mkdir -p /etc/systemd/journald.conf.d
  printf '[Journal]\nSystemMaxUse=2G\n' > /etc/systemd/journald.conf.d/pennyworth.conf

  say "User $user ($uid:100), no sudo"
  if ! id "$user" >/dev/null 2>&1; then
    useradd --uid "$uid" --gid users --groups docker --no-create-home --home-dir "/home/$user" --shell /bin/bash "$user"
  fi
  # An installer's first account has a group of its own; containers run as $uid:100 (PGID).
  local old_gid; old_gid="$(id -g "$user")"
  if [ "$old_gid" != 100 ]; then
    usermod -g users "$user"
    [ -d "/home/$user" ] && chown -R -h --from=":$old_gid" ":users" "/home/$user"
  fi
  usermod -aG docker "$user"
  loginctl enable-linger "$user"

  say "SSH: keys only; $user's key outside /home, so it works while /home is locked"
  mkdir -p /etc/ssh/authorized_keys
  echo "$ssh_key" > "/etc/ssh/authorized_keys/$user"
  chmod 644 "/etc/ssh/authorized_keys/$user"
  cat > /etc/ssh/sshd_config.d/10-pennyworth.conf <<'EOF'
AuthorizedKeysFile .ssh/authorized_keys /etc/ssh/authorized_keys/%u
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin prohibit-password
AllowTcpForwarding local
AllowAgentForwarding no
X11Forwarding no
EOF
  sshd -t
  systemctl reload ssh

  say "$user's sudo goes, once root can still log in by key"
  # sshd takes a setting's first value, so an installer's 00-*.conf "PermitRootLogin no" wins over
  # ours: check what sshd will do, or this would leave a machine with no way to root but its console.
  if [ -s /root/.ssh/authorized_keys ] && [ "$(sshd -T -C user=root,host=localhost,addr=127.0.0.1 | awk '$1 == "permitrootlogin" { print $2 }')" != no ]; then
    gpasswd -d "$user" sudo >/dev/null 2>&1 || true
    passwd -l "$user" >/dev/null
  else
    echo "error: root can't log in by SSH key (no /root/.ssh/authorized_keys, or PermitRootLogin no in /etc/ssh/sshd_config.d)." >&2
    echo "       Fix that and run again; $user keeps sudo until then." >&2
    exit 1
  fi

  say "Firewall: nothing in but the tailnet (and SSH until Tailscale is up)"
  ufw --force default deny incoming
  ufw --force default allow outgoing
  ufw allow in on tailscale0
  ufw allow 41641/udp
  # Ubuntu's installer may have added its own "OpenSSH from anywhere" rule.
  if [ "$public_ssh" = 1 ]; then ufw allow 22/tcp; else
    ufw --force delete allow 22/tcp >/dev/null 2>&1 || true
    ufw --force delete allow OpenSSH >/dev/null 2>&1 || true
  fi
  [ -z "$ssh_from" ] || ufw allow proto tcp from "$ssh_from" to any port 22
  ufw --force enable

  say "Nix (package manager only; the runner's devshells come from ~/config/nixos)"
  if [ ! -x /nix/var/nix/profiles/default/bin/nix ]; then
    curl -fsSL https://nixos.org/nix/install -o /tmp/nix-install
    sh /tmp/nix-install --daemon --yes </dev/null
  fi
  grep -q '^experimental-features' /etc/nix/nix.conf || echo 'experimental-features = nix-command flakes' >> /etc/nix/nix.conf
  systemctl restart nix-daemon
  if [ -e "$profile" ]; then
    /nix/var/nix/profiles/default/bin/nix profile upgrade --profile "$profile" --all
  else
    /nix/var/nix/profiles/default/bin/nix profile install --profile "$profile" "$nixpkgs#nodejs_24" "$nixpkgs#restic" "$nixpkgs#gh"
  fi
  # The runner's AWS reads (D-104): the aws CLI, and the helper that signs with the TPM-held key.
  for pkg in awscli2 aws-signing-helper; do
    /nix/var/nix/profiles/default/bin/nix profile list --profile "$profile" --json | jq -e --arg p "$pkg" '.elements | has($p)' >/dev/null ||
      /nix/var/nix/profiles/default/bin/nix profile install --profile "$profile" "$nixpkgs#$pkg"
  done
  ln -sf "$profile/bin/node" /usr/local/bin/node
  ln -sf "$profile/bin/npm" /usr/local/bin/npm
  ln -sf "$profile/bin/npx" /usr/local/bin/npx
  ln -sf "$profile/bin/restic" /usr/local/bin/restic
  ln -sf "$profile/bin/gh" /usr/local/bin/gh

  say "AppArmor: user namespaces for the job sandbox from Nix, nothing else"
  # Ubuntu refuses unprivileged user namespaces except to programs with a profile allowing
  # them. The runner's bwrap and Codex's sandbox come from the Nix store; this names them.
  cat > /etc/apparmor.d/pennyworth-nix-sandbox <<'EOF'
abi <abi/4.0>,
include <tunables/global>

profile pennyworth-nix-bwrap /nix/store/*/bin/bwrap flags=(unconfined) {
  userns,
}

profile pennyworth-nix-codex /nix/store/*/bin/{codex,.codex-wrapped,codex-linux-sandbox} flags=(unconfined) {
  userns,
}
EOF
  apparmor_parser -r /etc/apparmor.d/pennyworth-nix-sandbox

  say "TPM: the runner's user may use it, for the Roles Anywhere key (D-104)"
  # The key never leaves the chip; the runner signs with it through /dev/tpmrm0 (the kernel's
  # resource manager). An ACL rather than the tss group: the user's systemd manager keeps the groups
  # it started with. Jobs run as the same user, so the runner hides the device from them.
  if [ -e /dev/tpmrm0 ]; then
    echo "SUBSYSTEM==\"tpmrm\", KERNEL==\"tpmrm[0-9]*\", RUN+=\"/usr/bin/setfacl -m u:$user:rw /dev/%k\"" > /etc/udev/rules.d/70-pennyworth-tpm.rules
    udevadm control --reload
    setfacl -m "u:$user:rw" /dev/tpmrm0
  else
    echo "no TPM (/dev/tpmrm0): AWS through Roles Anywhere needs another key store"
  fi

  say "pennyworth-unlock"
  cat > /usr/local/sbin/pennyworth-unlock <<EOF
#!/bin/sh
# Opens /home (passphrase on stdin or the terminal) and starts what waits on it.
set -eu
# By its LUKS label (no /dev/disk/by-label on an md device here).
dev="\$(blkid -t LABEL=pennyworth-home -o device)"
[ -e /dev/mapper/home ] || cryptsetup open "\$dev" home
mountpoint -q /home || systemctl start home.mount
systemctl start docker.service user@$uid.service
echo "unlocked; docker and $user's services are starting"
EOF
  chmod 755 /usr/local/sbin/pennyworth-unlock
  echo "system done"
}

home() {
  local dev
  dev="$(findmnt -n -o SOURCE /home 2>/dev/null || true)"
  if blkid -t LABEL=pennyworth-home -o device >/dev/null; then echo "/home is already LUKS"; return; fi
  [ -n "$dev" ] || { echo "error: /home isn't mounted from its RAID" >&2; exit 1; }
  [ -z "$(ls -A /home | grep -v lost+found)" ] || { echo "error: /home isn't empty" >&2; exit 1; }
  say "Encrypting $dev for /home"
  local pass; pass="$(cat)"
  [ "${#pass}" -ge 20 ] || { echo "error: passphrase on stdin, 20+ characters" >&2; exit 1; }
  umount /home
  sed -i '\|[[:space:]]/home[[:space:]]|d' /etc/fstab
  printf '%s' "$pass" | cryptsetup luksFormat --batch-mode --type luks2 --label pennyworth-home "$dev" --key-file=-
  printf '%s' "$pass" | cryptsetup open "$dev" home --key-file=-
  mkfs.ext4 -q -L home /dev/mapper/home
  # No crypttab entry: systemd would answer a boot-time Requires= on /home by asking for the
  # passphrase forever. Only pennyworth-unlock opens it; before that, home.mount just fails.
  echo "/dev/mapper/home /home ext4 noauto,nofail,x-systemd.device-timeout=1s 0 2" >> /etc/fstab
  systemctl daemon-reload
  mount /home
  install -d -m 700 -o "$user" -g users "/home/$user"
  echo "home done"
}

units() {
  local dir="/home/$user/.config/systemd/user"
  # Only an encrypted /home (the `home` step) has to be unlocked; a plain install's /home is on the root disk.
  if grep -q '^/dev/mapper/home ' /etc/fstab && ! mountpoint -q /home; then
    echo "error: unlock /home first" >&2; exit 1
  fi
  install -d -o "$user" -g users "/home/$user/.config" "/home/$user/.config/systemd" "$dir"
  local path="PATH=$profile/bin:/nix/var/nix/profiles/default/bin:/usr/local/bin:/usr/bin:/bin"
  cat > "$dir/pennyworth-runner.service" <<EOF
[Unit]
Description=Pennyworth runner (coding jobs for Paperclip tasks)
After=network-online.target

[Service]
ExecStart=$profile/bin/node --disable-warning=ExperimentalWarning $repo/services/runner/src/main.mjs
Environment=$path
Restart=on-failure
RestartSec=30

[Install]
WantedBy=default.target
EOF
  cat > "$dir/pennyworth-backup.service" <<EOF
[Unit]
Description=Pennyworth off-machine backup
After=network-online.target

[Service]
Type=oneshot
ExecStart=$repo/scripts/backup.sh --offsite
Environment=$path
Nice=10
IOSchedulingClass=idle
EOF
  cat > "$dir/pennyworth-backup.timer" <<'EOF'
[Unit]
Description=Pennyworth off-machine backup, hourly

[Timer]
OnCalendar=hourly
RandomizedDelaySec=5m
Persistent=true

[Install]
WantedBy=timers.target
EOF
  cat > "$dir/pennyworth-transcripts.path" <<EOF
[Unit]
Description=Watch meeting transcripts for Pennyworth

[Path]
PathChanged=$transcripts
$(for d in "$transcripts"/*/; do [ -d "$d" ] && echo "PathChanged=${d%/}"; done; true)
Unit=pennyworth-transcripts.service
TriggerLimitIntervalSec=30
TriggerLimitBurst=4

[Install]
WantedBy=paths.target
EOF
  cat > "$dir/pennyworth-transcripts.service" <<EOF
[Unit]
Description=Wake the Pennyworth Meeting Librarian

[Service]
Type=oneshot
Environment=PENNYWORTH_SECRETS_DIR=/home/$user/.config/pennyworth
Environment=PATH=/usr/bin:/bin
ExecStartPre=/bin/sleep 15
ExecStart=/bin/bash $repo/scripts/trigger-meeting-scan.sh
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=read-only
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX
EOF
  # Deploys from origin/master once CI passed (scripts/server/deploy.sh, D-85). Enabled on purpose,
  # never by this script: it runs whatever lands on master.
  cat > "$dir/pennyworth-deploy.service" <<EOF
[Unit]
Description=Pennyworth: deploy what's new on origin/master
After=network-online.target

[Service]
Type=oneshot
WorkingDirectory=$repo
ExecStart=$repo/scripts/server/deploy.sh
Environment=$path
TimeoutStartSec=30min
EOF
  cat > "$dir/pennyworth-deploy.timer" <<'EOF'
[Unit]
Description=Pennyworth: look for a deploy every 5 minutes

[Timer]
OnCalendar=*:0/5
RandomizedDelaySec=30s

[Install]
WantedBy=timers.target
EOF
  chown "$user:users" "$dir"/pennyworth-*
  echo "units installed; once Pennyworth is set up, as $user: systemctl --user enable --now pennyworth-runner pennyworth-transcripts.path pennyworth-backup.timer"
  echo "and to deploy from origin/master: systemctl --user enable --now pennyworth-deploy.timer"
}

case "${1:-}" in
  system) system ;;
  home) home ;;
  units) units ;;
  *) echo "usage: $0 system|home|units" >&2; exit 2 ;;
esac
