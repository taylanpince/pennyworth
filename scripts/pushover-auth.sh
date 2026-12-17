#!/usr/bin/env bash
# The attack monitor's phone alerts (D-107): saves your Pushover user key and an application token to
# $PENNYWORTH_SECRETS_DIR/pushover.json (0600, hidden from every job), then sends a test notification.
# Create the application at https://pushover.net/apps/build (any name, e.g. "Pennyworth"); the user key
# is on your Pushover dashboard. Run on the server: `scripts/pushover-auth.sh [--sound siren]`.
set -euo pipefail
repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$repo"
env_file="${PENNYWORTH_ENV_FILE:-.env}"
env_get() { sed -n "s/^$1=//p" "$env_file" | tail -1 | sed -e 's/^["'\'']//' -e 's/["'\'']$//'; }
PENNYWORTH_SECRETS_DIR="${PENNYWORTH_SECRETS_DIR:-$(env_get PENNYWORTH_SECRETS_DIR)}"
: "${PENNYWORTH_SECRETS_DIR:?set PENNYWORTH_SECRETS_DIR in .env}"
dir="${PENNYWORTH_SECRETS_DIR/#\~/$HOME}"
sound=siren
[ "${1:-}" = --sound ] && sound="${2:?--sound <name>}"
read -r -s -p "Pushover user key: " user; echo
read -r -s -p "Pushover application token: " token; echo
umask 077
USER_KEY="$user" APP_TOKEN="$token" SOUND="$sound" OUT="$dir/pushover.json" node --input-type=module -e "
import { writeFileSync } from 'node:fs';
import { pushoverCredentials, sendAlert } from '$repo/services/runner/src/notify.mjs';
const tmp = process.env.OUT + '.tmp';
writeFileSync(tmp, JSON.stringify({ user: process.env.USER_KEY, token: process.env.APP_TOKEN, sound: process.env.SOUND }), { mode: 0o600 });
const creds = pushoverCredentials(tmp);
if (!creds) { console.error('error: those don\'t look like a Pushover user key and token (letters and digits, 30 characters)'); process.exit(1); }
await sendAlert(creds, { kind: 'normal', message: 'Pennyworth attack monitor: test alert. Real attacks come as emergencies with the ' + creds.sound + ' sound.' }).catch((e) => { console.error('error: ' + e.message); process.exit(1); });
(await import('node:fs')).renameSync(tmp, process.env.OUT);
console.log('Saved. A test notification is on its way to your devices.');
"
