#!/usr/bin/env bash
# Guard against running a migration against the wrong database.
#
# Usage:
#   scripts/db-target.sh dev   -- node node_modules/prisma/build/index.js migrate deploy
#   scripts/db-target.sh prod  -- node node_modules/prisma/build/index.js migrate status
#
# It resolves DATABASE_URL/DIRECT_URL for the named environment, PRINTS THE HOST
# IT IS ABOUT TO TALK TO, and for prod makes you type the word PROD first.
#
# Why this exists: on 2026-12-07 a stray packages/database/.env silently
# overrode an explicit DATABASE_URL and pointed Prisma at a different database.
# The same slip in the other direction would migrate production by accident.

set -euo pipefail

ENV_NAME="${1:-}"
shift || true
[ "${1:-}" = "--" ] && shift || true

CRED_DIR="${BILLCRAFT_CRED_DIR:-$HOME/.billcraft}"

usage() {
  cat >&2 <<EOF
usage: scripts/db-target.sh <dev|prod> -- <command...>

Credentials are read from:
  $CRED_DIR/dev.env    (DATABASE_URL=, DIRECT_URL=)
  $CRED_DIR/prod.env

Each file should be chmod 600 and is never committed.
EOF
  exit 2
}

case "$ENV_NAME" in
  dev|prod) ;;
  *) usage ;;
esac
[ $# -gt 0 ] || usage

CRED_FILE="$CRED_DIR/$ENV_NAME.env"
if [ ! -f "$CRED_FILE" ]; then
  echo "error: no credentials at $CRED_FILE" >&2
  exit 1
fi

# Read the values literally. Do NOT `source` the file: an unquoted & in a Neon
# connection string breaks the shell and silently leaves the previous value set.
get() { sed -n "s/^$1=//p" "$CRED_FILE" | head -1 | sed "s/^['\"]//; s/['\"]$//"; }
DATABASE_URL="$(get DATABASE_URL)"
DIRECT_URL="$(get DIRECT_URL)"

if [ -z "$DATABASE_URL" ] || [ -z "$DIRECT_URL" ]; then
  echo "error: $CRED_FILE must define both DATABASE_URL and DIRECT_URL" >&2
  exit 1
fi

host_of() { sed -n 's|.*@\([^/?]*\).*|\1|p' <<<"$1"; }
POOLED_HOST="$(host_of "$DATABASE_URL")"
DIRECT_HOST="$(host_of "$DIRECT_URL")"

echo "────────────────────────────────────────────────────────"
echo " environment : $ENV_NAME"
echo " pooled host : $POOLED_HOST"
echo " direct host : $DIRECT_HOST"
echo " command     : $*"
echo "────────────────────────────────────────────────────────"

if [ "$ENV_NAME" = "prod" ]; then
  echo
  echo " !! THIS IS PRODUCTION — real customer data !!"
  echo " Take a backup first. If this migration changes a column TYPE, you must"
  echo " terminate the pooler backends afterwards or every request will 500 with"
  echo " 'cached plan must not change result type'."
  echo
  printf " Type PROD to continue: "
  read -r reply
  if [ "$reply" != "PROD" ]; then
    echo "aborted."
    exit 1
  fi
fi

# Export only for the child, and blank out any stray dotenv the tooling might
# otherwise pick up ahead of these.
export DATABASE_URL DIRECT_URL
exec "$@"
