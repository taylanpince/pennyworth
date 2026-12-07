#!/usr/bin/env bash
# Sign in calendar-mcp (D-90): the Assistant's writes to your own calendar. A credential of its own,
# separate from the read-only google_oauth.json, with calendar.events and calendar.events.freebusy only.
#
#   scripts/google-calendar-auth.sh --email you@work.com
#
# Reuses the OAuth client in google_oauth.json. On the server, forward the callback port from the
# laptop first, then open the printed link in the laptop's browser:
#   ssh -N -L 3131:127.0.0.1:3131 taylan@pennyworth
set -euo pipefail
repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$repo"
env_file="${PENNYWORTH_ENV_FILE:-.env}"
set -a; . "$env_file"; set +a
reads="$PENNYWORTH_SECRETS_DIR/google_oauth.json"
out="$PENNYWORTH_SECRETS_DIR/calendar_oauth.json"
email=""
while [ $# -gt 0 ]; do
  case "$1" in
    --email) email="$2"; shift 2 ;;
    *) echo "usage: $0 --email you@work.com" >&2; exit 2 ;;
  esac
done
[ -n "$email" ] || { echo "usage: $0 --email you@work.com" >&2; exit 2; }
node -e 'const j=require(process.argv[1]);process.exit(j.client_id?0:1)' "$reads" 2>/dev/null \
  || { echo "error: no OAuth client in $reads; run scripts/google-auth.sh first" >&2; exit 1; }
umask 077
client="$(mktemp "$PENNYWORTH_SECRETS_DIR/.client.XXXXXX")"
fresh="$(mktemp "$PENNYWORTH_SECRETS_DIR/.calendar.XXXXXX")"
trap 'rm -f "$client" "$fresh"' EXIT
node -e 'const j=require(process.argv[1]);console.log(JSON.stringify({installed:{client_id:j.client_id,client_secret:j.client_secret}}))' "$reads" > "$client"
# One account only, the calendar it writes is this account's: a fresh file, in place only once signed in.
rm -f "$fresh"
node services/google-workspace-mcp/src/auth-calendar-write.ts "$client" "$fresh" --email "$email" --primary --freebusy --port 3131
[ -s "$fresh" ] || { echo "error: the sign-in didn't finish; nothing changed" >&2; exit 1; }
chmod 0600 "$fresh"
# In place: compose mounts the file itself, which a rename would not replace.
cat "$fresh" > "$out"
chmod 0600 "$out"
for f in calendar_mcp_token calendar_gate_token; do
  [ -s "$PENNYWORTH_SECRETS_DIR/$f" ] || { head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n' > "$PENNYWORTH_SECRETS_DIR/$f"; chmod 0600 "$PENNYWORTH_SECRETS_DIR/$f"; echo "Made $f"; }
done
if docker compose config --services 2>/dev/null | grep -qx calendar-mcp; then
  docker compose up -d --force-recreate calendar-mcp
  echo "Calendar connected for $email. Settings shows its state within five minutes."
else
  echo "Calendar signed in for $email. Add compose.calendar.yaml to COMPOSE_FILE in .env, then: docker compose up -d"
fi
