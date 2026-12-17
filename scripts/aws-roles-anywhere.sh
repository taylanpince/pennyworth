#!/usr/bin/env bash
# AWS for Pennyworth without an access key (D-104): IAM Roles Anywhere, with a certificate whose
# private key lives inside the server's TPM and can't be copied off it.
#
#   On your laptop (the CA's key never goes to the server):
#     scripts/aws-roles-anywhere.sh ca <dir>             Pennyworth's CA: <dir>/ca.key (passphrase) and ca.pem.
#                                                        Keep ca.key in your password manager, not on disk.
#     scripts/aws-roles-anywhere.sh sign <csr> <dir>     sign the server's request with the CA: certificate.pem, 1 year
#   On the server, as the runner's user:
#     scripts/aws-roles-anywhere.sh key                  the TPM key (once) and a certificate request from it
#     scripts/aws-roles-anywhere.sh install <cert>       put the signed certificate next to the key, then check
#     scripts/aws-roles-anywhere.sh check                credentials for every account in config/runner.yaml
#
# AWS side: scripts/aws/pennyworth-hub.yaml once (trust anchor, profile, the hub role), and
# scripts/aws/pennyworth-reader.yaml in every account (PennyworthReadOnly). Renewing a year later is
# `key` (a new request from the same TPM key), `sign`, `install`.
set -euo pipefail
repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$repo"
umask 077
CN="${PENNYWORTH_CERT_CN:-pennyworth-atlas}"
die() { echo "error: $*" >&2; exit 1; }

nixbin="$(command -v nix || echo /nix/var/nix/profiles/default/bin/nix)"
OPENSSL="$("$nixbin" build --no-link --print-out-paths nixpkgs#openssl.bin 2>/dev/null)/bin/openssl"
tpm() { OPENSSL_MODULES="$("$nixbin" build --no-link --print-out-paths nixpkgs#tpm2-openssl 2>/dev/null)/lib/ossl-modules" "$OPENSSL" "$@" -provider tpm2 -provider default; }

# Where the runner looks for the key and certificate (aws.roles_anywhere, or the default in Pennyworth's AWS home).
key_dir() {
  local env_file="${PENNYWORTH_ENV_FILE:-.env}"
  [ -n "${PENNYWORTH_SECRETS_DIR:-}" ] || PENNYWORTH_SECRETS_DIR="$(sed -n 's/^PENNYWORTH_SECRETS_DIR=//p' "$env_file" 2>/dev/null | tail -1 | sed -e 's/^["'\'']//' -e 's/["'\'']$//')"
  export PENNYWORTH_SECRETS_DIR
  node --input-type=module -e "
import { join } from 'node:path';
import { homedir } from 'node:os';
import { loadConfig } from './services/runner/src/config.mjs';
let r;
try { r = loadConfig().aws.rolesAnywhere; } catch {}
const secrets = (process.env.PENNYWORTH_SECRETS_DIR || '~/.config/pennyworth').replace(/^~\//, homedir() + '/');
console.log([r?.privateKey ?? join(secrets, 'aws/roles-anywhere/key.tss2.pem'), r?.certificate ?? join(secrets, 'aws/roles-anywhere/certificate.pem')].join('\n'));
"
}

case "${1:-}" in
  ca)
    dir="${2:?usage: $0 ca <dir>}"
    mkdir -p "$dir"
    [ ! -e "$dir/ca.key" ] || die "$dir/ca.key exists: one CA is enough (and replacing it means redeploying the hub stack)"
    echo "Choose a passphrase for the CA's key (it goes in your password manager with the key):"
    "$OPENSSL" genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-384 -aes-256-cbc -out "$dir/ca.key"
    "$OPENSSL" req -x509 -new -key "$dir/ca.key" -sha384 -days 3650 -subj "/CN=Pennyworth CA" \
      -addext "basicConstraints=critical,CA:TRUE,pathlen:0" -addext "keyUsage=critical,keyCertSign,cRLSign" \
      -addext "subjectKeyIdentifier=hash" -out "$dir/ca.pem"
    chmod 0644 "$dir/ca.pem"
    echo
    echo "CA ready: $dir/ca.pem (public, goes to the hub stack) and $dir/ca.key (secret)."
    echo "Store ca.key and its passphrase in your password manager, then delete it here once the first certificate is signed."
    ;;

  sign)
    csr="${2:?usage: $0 sign <csr> <dir>}"; dir="${3:?usage: $0 sign <csr> <dir>}"
    [ -f "$dir/ca.key" ] && [ -f "$dir/ca.pem" ] || die "no CA in $dir (ca.key and ca.pem): run '$0 ca $dir', or put the key back from your password manager"
    "$OPENSSL" req -in "$csr" -noout -verify >/dev/null 2>&1 || die "$csr isn't a valid certificate request"
    subject="$("$OPENSSL" req -in "$csr" -noout -subject -nameopt RFC2253)"
    [ "$subject" = "subject=CN=$CN" ] || die "the request is for '$subject', not CN=$CN: not signing it"
    ext="$(mktemp)"; trap 'rm -f "$ext"' EXIT
    printf '%s\n' "basicConstraints=critical,CA:FALSE" "keyUsage=critical,digitalSignature" "extendedKeyUsage=clientAuth" \
      "subjectKeyIdentifier=hash" "authorityKeyIdentifier=keyid" > "$ext"
    out="$(dirname "$csr")/certificate.pem"
    "$OPENSSL" x509 -req -in "$csr" -CA "$dir/ca.pem" -CAkey "$dir/ca.key" -days "${PENNYWORTH_CERT_DAYS:-365}" -sha256 \
      -set_serial "0x$("$OPENSSL" rand -hex 16)" -extfile "$ext" -out "$out"
    chmod 0644 "$out"
    "$OPENSSL" x509 -in "$out" -noout -subject -enddate
    echo "Signed: $out. Copy it to the server and run '$0 install <file>' there."
    ;;

  key)
    mapfile -t paths < <(key_dir)
    key="${paths[0]}"; dir="$(dirname "$key")"
    [ -w /dev/tpmrm0 ] || die "can't use the TPM (/dev/tpmrm0): run 'provision-ubuntu.sh system' as root first"
    mkdir -p "$dir"; chmod 0700 "$dir"
    if [ -e "$key" ]; then
      echo "Using the existing TPM key ($key) for a new request."
    else
      # Made inside the TPM: the file holds the key wrapped by the chip, useless anywhere else.
      tpm genpkey -algorithm EC -pkeyopt group:P-256 -out "$key"
      chmod 0600 "$key"
      echo "New TPM key: $key"
    fi
    tpm req -new -key "$key" -subj "/CN=$CN" -out "$dir/request.csr"
    chmod 0644 "$dir/request.csr"
    echo "Certificate request: $dir/request.csr (public). Sign it on your laptop: $0 sign request.csr <ca dir>"
    ;;

  install)
    cert="${2:?usage: $0 install <certificate.pem>}"
    mapfile -t paths < <(key_dir)
    key="${paths[0]}"; target="${paths[1]}"
    [ -e "$key" ] || die "no TPM key at $key: run '$0 key' first"
    [ "$("$OPENSSL" x509 -in "$cert" -noout -pubkey)" = "$(tpm pkey -in "$key" -pubout)" ] || die "$cert wasn't made for this server's TPM key"
    install -m 0600 "$cert" "$target"
    "$OPENSSL" x509 -in "$target" -noout -subject -enddate
    exec "$0" check
    ;;

  check)
    node --input-type=module -e "
import { loadConfig } from './services/runner/src/config.mjs';
import { roleCredentials } from './services/runner/src/aws.mjs';
const { aws } = loadConfig();
if (aws.auth !== 'roles-anywhere') { console.error('aws.auth is ' + aws.auth + ' in config/runner.yaml: set it to roles-anywhere, with aws.roles_anywhere (the hub stack outputs)'); process.exit(1); }
if (!aws.accounts.length) { console.error('no accounts under aws.accounts in config/runner.yaml'); process.exit(1); }
let bad = 0;
for (const account of aws.accounts) {
  const r = await roleCredentials({ aws, account, kind: 'read' }).then((c) => 'ok, valid until ' + new Date(c.expiresAt).toLocaleTimeString(), (e) => (bad++, 'FAILED: ' + e.message));
  console.log('  ' + account.name.padEnd(28) + (account.id + ' ' + account.readRole).padEnd(34) + r);
}
process.exit(bad ? 1 : 0);
"
    ;;

  *)
    sed -n '2,17p' "$0" | sed 's/^# \{0,1\}//'
    exit 1
    ;;
esac
