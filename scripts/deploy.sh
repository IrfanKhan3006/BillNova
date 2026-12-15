#!/usr/bin/env bash
#
# BillCraft deploy — dev first, then prod.
#
#   ./scripts/deploy.sh dev  both     # 1. build + ship to dev, then verify
#   (test dev.billcrafts.com by hand)
#   ./scripts/deploy.sh prod both     # 2. only allowed once dev passed on this code
#
# Targets: web | api | both
#
# THE RULE THIS SCRIPT ENFORCES
#   A prod deploy is refused unless the SAME code was deployed to dev and passed
#   verification. The proof is a fingerprint of the working tree, written to
#   .deploy-state/dev-verified only after dev's checks pass. Change one file and
#   the fingerprint changes, so prod asks you to go through dev again.
#   Deliberate override: DEPLOY_SKIP_DEV_GATE=1 (say why in the commit).
#
# WHY IT DOES THINGS THE WAY IT DOES — each of these cost an outage once:
#   * The web upload is THREE things: standalone .next, .next/static, public.
#     Next's standalone output does NOT contain static/. Ship without it and
#     every page returns 200 while all CSS/JS 404s and the site never boots.
#   * HTTP 200 proves nothing. Verification fetches a page, pulls out every
#     /_next/static URL and curls each one.
#   * NEXT_PUBLIC_* are baked in AT BUILD TIME. Each environment needs its own
#     web build; editing .env.production on the server does nothing to client JS.
#   * @billnova/billing-engine is a workspace package and is NOT in the server's
#     node_modules. It is compiled to CJS and installed into node_modules/@billnova.
#   * NEVER deploy through hPanel's build pipeline. It builds from source, cannot
#     resolve the workspace deps, and has reported "Deployment completed" while
#     serving 503.
#   * After a migration that changes a column TYPE you must terminate the Neon
#     pooler backends or every request 500s with "cached plan must not change
#     result type". This script does not run migrations — use scripts/db-target.sh.

set -euo pipefail

ENVIRONMENT="${1:-}"
TARGET="${2:-}"

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SSH_HOST="${BILLCRAFT_SSH_HOST:-touristleader}"
SSH_OPTS=(-o ConnectTimeout=60 -o ServerAliveInterval=15)
STATE_DIR="$REPO/.deploy-state"
STAMP="$STATE_DIR/dev-verified"
WEB_SRC="$REPO/deploy/web-new"
STAGE="${TMPDIR:-/tmp}/billcraft-deploy.$$"

case "$ENVIRONMENT" in
  dev)
    WEB_DOMAIN=dev.billcrafts.com;     API_DOMAIN=api-dev.billcrafts.com
    WEB_URL=https://dev.billcrafts.com; API_URL=https://api-dev.billcrafts.com
    NEXT_PUBLIC_API_URL=https://api-dev.billcrafts.com/api/v1
    NEXT_PUBLIC_APP_URL=https://dev.billcrafts.com
    ;;
  prod)
    WEB_DOMAIN=billcrafts.com;          API_DOMAIN=api.billcrafts.com
    WEB_URL=https://billcrafts.com;     API_URL=https://api.billcrafts.com
    NEXT_PUBLIC_API_URL=https://api.billcrafts.com/api/v1
    NEXT_PUBLIC_APP_URL=https://billcrafts.com
    ;;
  *)
    sed -n '2,12p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//' >&2
    exit 2
    ;;
esac

case "$TARGET" in web|api|both) ;; *) echo "error: target must be web, api or both" >&2; exit 2 ;; esac

VERSION="${ENVIRONMENT}-$(date +%Y%m%d%H%M)"

c_ok()   { printf '\033[32m%s\033[0m\n' "$*"; }
c_warn() { printf '\033[33m%s\033[0m\n' "$*"; }
c_err()  { printf '\033[31m%s\033[0m\n' "$*"; }
step()   { printf '\n\033[1;36m==> %s\033[0m\n' "$*"; }
die()    { c_err "ERROR: $*"; exit 1; }

cleanup() { rm -rf "$STAGE"; }
trap cleanup EXIT

# Fingerprint of the code being shipped: commit + any uncommitted change to the
# sources that actually end up in a build.
fingerprint() {
  {
    git -C "$REPO" rev-parse HEAD 2>/dev/null || echo nogit
    git -C "$REPO" status --porcelain -- apps/api/src packages/billing-engine/src packages/database/prisma 2>/dev/null
    find "$REPO/apps/api/src" "$REPO/packages/billing-engine/src" "$WEB_SRC/app" \
         -type f \( -name '*.ts' -o -name '*.tsx' -o -name '*.css' \) -print0 2>/dev/null \
      | sort -z | xargs -0 shasum -a 256 2>/dev/null | shasum -a 256
  } | shasum -a 256 | cut -d' ' -f1
}

FP="$(fingerprint)"

# ---------------------------------------------------------------- the dev gate
if [ "$ENVIRONMENT" = prod ]; then
  step "Checking that this code already passed on dev"
  if [ "${DEPLOY_SKIP_DEV_GATE:-0}" = 1 ]; then
    c_warn "  DEPLOY_SKIP_DEV_GATE=1 — skipping the dev gate on purpose."
  elif [ ! -f "$STAMP" ]; then
    die "this code has never been deployed to dev.
  Run:  ./scripts/deploy.sh dev $TARGET
  then test https://dev.billcrafts.com by hand, then come back."
  elif [ "$(cat "$STAMP")" != "$FP" ]; then
    die "the code changed since the last verified dev deploy.
  dev verified: $(cat "$STAMP")
  right now   : $FP
  Run:  ./scripts/deploy.sh dev $TARGET   and test it again."
  else
    c_ok "  OK — dev verified this exact code ($FP)."
  fi

  step "You are about to change PRODUCTION"
  echo "  web: $WEB_URL"
  echo "  api: $API_URL"
  echo "  Real customers are using this. If this release needs a DB migration,"
  echo "  STOP, back the database up, and use scripts/db-target.sh instead."
  printf "  Type PROD to continue: "
  read -r reply
  [ "$reply" = PROD ] || die "aborted."
fi

mkdir -p "$STAGE" "$STATE_DIR"

# ------------------------------------------------------------------- build web
# R7, closed properly: sync git's apps/web into the build folder.
#
# This script builds from deploy/web-new, which is a FOLDER ON DISK and not
# git. For a long time the sync was a manual step written down in the roadmap,
# which is the same as no step at all: on 8 Dec the Phase 1 UI deployed to dev
# as three 404s because the pages existed in git and the build folder had never
# heard of them. A deploy that "succeeds" while serving a stale tree is worse
# than one that fails.
#
# Six paths live ONLY in the build folder and must survive the sync:
#   app/icon.png, app/apple-icon.png, app/favicon.ico  - live branding
#   public/                                            - PWA icons, logo
#   .env.production                                    - secrets, rewritten below
#   next.config.ts                                     - NOT stale: it carries
#       `output: "standalone"`, which apps/web does not and this deploy needs.
#
# So app/ is synced with --delete (to remove a page deleted in git) while those
# three app-level files are excluded, and nothing else in the folder is touched.
sync_web_source() {
  step "Syncing apps/web -> $WEB_SRC (R7)"
  [ -d "$REPO/apps/web/app" ] || die "missing $REPO/apps/web/app"

  rsync -a --delete \
    --exclude='icon.png' \
    --exclude='apple-icon.png' \
    --exclude='favicon.ico' \
    --exclude='.DS_Store' \
    "$REPO/apps/web/app/" "$WEB_SRC/app/"

  # Config that IS tracked and should follow git. next.config.ts is deliberately
  # absent from this list; see above.
  for f in package.json tsconfig.json postcss.config.mjs eslint.config.mjs; do
    [ -f "$REPO/apps/web/$f" ] && cp "$REPO/apps/web/$f" "$WEB_SRC/$f"
  done

  # Prove it rather than assume it: the deploy that shipped 404s also reported
  # success.
  local missing=0
  while IFS= read -r rel; do
    [ -f "$WEB_SRC/app/$rel" ] || { c_warn "  MISSING after sync: app/$rel"; missing=1; }
  done < <(cd "$REPO/apps/web/app" && find . -name '*.tsx' -o -name '*.ts' | sed 's|^\./||')
  [ "$missing" -eq 0 ] || die "the sync did not copy every source file; refusing to build a partial tree"
  c_ok "  OK — every page and module in git is present in the build folder."
}

build_web() {
  sync_web_source
  step "Building web for $ENVIRONMENT"
  [ -d "$WEB_SRC" ] || die "missing $WEB_SRC"

  # NEXT_PUBLIC_* get baked in here, so the env file must match the target.
  local saved="$STAGE/env.saved"
  [ -f "$WEB_SRC/.env.production" ] && cp "$WEB_SRC/.env.production" "$saved"
  cat > "$WEB_SRC/.env.production" <<EOF
NEXT_PUBLIC_API_URL=$NEXT_PUBLIC_API_URL
NEXT_PUBLIC_APP_URL=$NEXT_PUBLIC_APP_URL
NEXT_PUBLIC_BRAND_NAME=BillCraft
EOF
  echo "  NEXT_PUBLIC_API_URL=$NEXT_PUBLIC_API_URL"

  # Always put the previous env file back, even if the build dies.
  restore_env() { [ -f "$saved" ] && mv "$saved" "$WEB_SRC/.env.production" || true; }
  trap 'restore_env; cleanup' EXIT

  ( cd "$WEB_SRC" && rm -rf .next && npx next build ) || die "web build failed"
  restore_env
  trap cleanup EXIT

  # The build must carry THIS environment's API URL and no other.
  local other
  [ "$ENVIRONMENT" = dev ] && other='https://api\.billcrafts\.com' || other='api-dev\.billcrafts\.com'
  if grep -rlq "$other" "$WEB_SRC/.next/static" 2>/dev/null; then
    die "the build contains the WRONG api URL ($other). Refusing to ship it."
  fi
  grep -rlq "$(sed 's|/api/v1||' <<<"$NEXT_PUBLIC_API_URL" | sed 's|https://||')" "$WEB_SRC/.next/static" \
    || c_warn "  note: could not find the expected api host in the chunks"
  c_ok "  built — BUILD_ID $(cat "$WEB_SRC/.next/BUILD_ID")"

  # Stage the THREE things.
  rm -rf "$STAGE/web"; mkdir -p "$STAGE/web"
  rsync -a "$WEB_SRC/.next/standalone/deploy/web-new/.next/" "$STAGE/web/.next/"
  rsync -a "$WEB_SRC/.next/static/"                          "$STAGE/web/.next/static/"
  rsync -a "$WEB_SRC/public/"                                "$STAGE/web/public/"
  [ -d "$STAGE/web/.next/static" ] || die ".next/static missing from the staged upload"
  [ -f "$STAGE/web/.next/BUILD_ID" ] || die "BUILD_ID missing from the staged upload"
}

# ------------------------------------------------------------------- build api
build_api() {
  step "Building API"
  ( cd "$REPO/apps/api" && npx nest build ) || die "api build failed"
  [ -f "$REPO/apps/api/dist/main.js" ] || die "apps/api/dist/main.js not produced"

  # billing-engine is a workspace package; the server cannot resolve it.
  ( cd "$REPO/packages/billing-engine" \
      && npx tsc -p tsconfig.json --outDir dist --rootDir src ) || die "billing-engine build failed"
  [ -f "$REPO/packages/billing-engine/dist/index.js" ] || die "billing-engine dist/index.js not produced"

  rm -rf "$STAGE/api"; mkdir -p "$STAGE/api"
  rsync -a --exclude='*.map' --exclude='*.d.ts' --exclude='*.tsbuildinfo' \
        "$REPO/apps/api/dist/" "$STAGE/api/dist/"
  rsync -a --exclude='*.map' --exclude='*.spec.*' \
        "$REPO/packages/billing-engine/dist/" "$STAGE/api/billing-engine/dist/"
  cat > "$STAGE/api/billing-engine/package.json" <<'JSON'
{ "name": "@billnova/billing-engine", "version": "1.0.0", "private": true,
  "main": "dist/index.js", "types": "dist/index.d.ts" }
JSON
  mkdir -p "$STAGE/api/prisma"
  cp "$REPO/packages/database/prisma/schema.prisma" "$STAGE/api/prisma/"
  rsync -a "$REPO/packages/database/prisma/migrations/" "$STAGE/api/prisma/migrations/"
  c_ok "  built — $(find "$STAGE/api/dist" -name '*.js' | wc -l | tr -d ' ') js files"
}

# ------------------------------------------------------------------ ship a app
# Copies the live version folder (keeping node_modules, .env, server.js), swaps
# in the new artifacts, flips the symlink, restarts.
ship() {
  local kind="$1" domain="$2"
  step "Shipping $kind to $domain ($VERSION)"

  ssh "${SSH_OPTS[@]}" "$SSH_HOST" "set -e
    cd ~/domains/$domain/hbuilds
    [ -L current ] || { echo 'no current symlink'; exit 1; }
    PREV=\$(readlink current)
    echo \"  previous: \$PREV\"
    rm -rf versions/$VERSION
    cp -a \"\$PREV\" versions/$VERSION
    echo \"\$PREV\" > versions/$VERSION/.rollback-to
    mkdir -p versions/$VERSION/nodejs/tmp"

  local dest="~/domains/$domain/hbuilds/versions/$VERSION/nodejs"
  if [ "$kind" = web ]; then
    ( cd "$STAGE/web" && COPYFILE_DISABLE=1 tar --no-xattrs -czf - .next public ) \
      | ssh "${SSH_OPTS[@]}" "$SSH_HOST" "set -e; cd $dest && rm -rf .next public && tar -xzf -"
    ssh "${SSH_OPTS[@]}" "$SSH_HOST" "set -e
      D=$dest
      [ -d \$D/.next/static ] || { echo 'FATAL: .next/static missing on server'; exit 1; }
      B=\$(cat \$D/.next/BUILD_ID)
      # -- and -e: a Next BUILD_ID starts with any base64url character, so
      # roughly one build in sixteen begins with a hyphen and grep read it as
      # an option. Two deploys failed this way with \"invalid option -- N\"
      # before anyone noticed it was the check and not the build.
      ls \$D/.next/static | grep -qxF -e \"\$B\" || { echo \"FATAL: BUILD_ID \$B not in .next/static\"; exit 1; }
      echo \"  BUILD_ID \$B ok\""
  else
    ( cd "$STAGE/api" && COPYFILE_DISABLE=1 tar --no-xattrs -czf - dist prisma billing-engine ) \
      | ssh "${SSH_OPTS[@]}" "$SSH_HOST" "set -e
        cd $dest && rm -rf dist prisma && tar -xzf -
        mkdir -p node_modules/@billnova
        rm -rf node_modules/@billnova/billing-engine
        mv billing-engine node_modules/@billnova/billing-engine
        [ -f dist/main.js ] || { echo 'FATAL: dist/main.js missing'; exit 1; }
        echo '  dist/main.js ok'"

    # Regenerate the Prisma client against the schema we just shipped.
    #
    # node_modules is inherited from the previous version by `cp -a`, so the
    # generated client is whatever the LAST deploy produced. Ship a schema with
    # a new column and the client knows nothing about it, so every query that
    # touches that column throws and the route 500s -- while /health stays 200
    # and the deploy reports success.
    #
    # That is exactly how `accountingEnabled` shipped broken to dev on 8 Dec
    # 2026: the migration had run, the column existed, the schema was on the
    # server, and the client was eight hours stale. Toggling the flag in the
    # admin UI returned "Internal server error" and the whole accounting module
    # was dead, because assertEnabled selects that column too.
    #
    # Node is not on PATH for a non-interactive ssh, so it is taken from the
    # domain's own Passenger config rather than guessed.
    ssh "${SSH_OPTS[@]}" "$SSH_HOST" "set -e
      D=$dest
      NODE=\$(sed -n 's/^[[:space:]]*PassengerNodejs[[:space:]]*//p' \
        ~/domains/$domain/public_html/.htaccess 2>/dev/null | head -1)
      for c in \"\$NODE\" /opt/alt/alt-nodejs22/root/usr/bin/node \
               /opt/alt/alt-nodejs20/root/usr/bin/node; do
        if [ -n \"\$c\" ] && [ -x \"\$c\" ]; then NODE=\"\$c\"; break; fi
      done
      [ -x \"\$NODE\" ] || { echo 'FATAL: no node on the server to run prisma generate'; exit 1; }
      cd \$D
      \"\$NODE\" node_modules/prisma/build/index.js generate --schema prisma/schema.prisma >/dev/null 2>&1 \
        || { echo 'FATAL: prisma generate failed'; exit 1; }
      echo '  prisma client regenerated'"
  fi

  ssh "${SSH_OPTS[@]}" "$SSH_HOST" "set -e
    cd ~/domains/$domain/hbuilds
    ln -sfn versions/$VERSION current
    touch current/nodejs/tmp/restart.txt
    echo \"  current -> \$(readlink current)\""
  c_ok "  shipped"
}

# ---------------------------------------------------------------- verification
verify_api() {
  step "Verifying API at $API_URL"
  local code
  for i in 1 2 3 4 5 6; do
    code=$(curl -s -o "$STAGE/h" -w '%{http_code}' --max-time 40 "$API_URL/api/v1/health" || true)
    [ "$code" = 200 ] && break
    echo "  attempt $i: $code — waiting for the app to boot"; sleep 8
  done
  [ "$code" = 200 ] || die "API health is $code, not 200"
  grep -q '"status":"ok"' "$STAGE/h" || die "API health body unexpected: $(cat "$STAGE/h")"
  c_ok "  health 200 ok"
}

verify_web() {
  step "Verifying web at $WEB_URL"
  local code bad=0 n=0

  # Every page fetch here is cache-busted, and that is not belt-and-braces.
  #
  # Next marks a statically prerendered page `s-maxage=31536000` and Hostinger's
  # CDN honours it, so a plain GET can return HTML from the PREVIOUS build —
  # 23 hours stale, in the case that taught us this. That HTML names chunks the
  # new build does not contain, so verification reported "2 of 13 assets
  # failed" on a deploy that was in fact perfect. The reverse is worse: a
  # genuinely broken deploy would be signed off against a cached good page.
  local cb="cb=$(date +%s)$RANDOM"
  local nc=(-H 'Cache-Control: no-cache' -H 'Pragma: no-cache')

  for p in / /login /pricing /invoices /billing; do
    for i in 1 2 3; do
      code=$(curl -s "${nc[@]}" -o /dev/null -w '%{http_code}' --max-time 40 "$WEB_URL$p?$cb" || true)
      [ "$code" = 200 ] && break; sleep 6
    done
    [ "$code" = 200 ] || die "$p returned $code"
    printf '  %-12s 200\n' "$p"
  done

  # 200 on a page is NOT enough — check every asset it asks for.
  curl -s "${nc[@]}" --max-time 40 "$WEB_URL/login?$cb" > "$STAGE/page.html"
  while IFS= read -r a; do
    [ -z "$a" ] && continue
    n=$((n+1))
    code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 30 "$WEB_URL$a" || true)
    if [ "$code" != 200 ]; then
      code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 30 "$WEB_URL$a" || true)  # one retry
      [ "$code" != 200 ] && { c_err "  BAD $code $a"; bad=$((bad+1)); }
    fi
  done < <(grep -o '/_next/static/[^"\\]*' "$STAGE/page.html" | sort -u)
  [ "$bad" -eq 0 ] || die "$bad of $n assets failed — the site will look broken"
  c_ok "  $n assets all 200"

  # The served JS must point at this environment's API.
  local wrong
  [ "$ENVIRONMENT" = dev ] && wrong='https://api\.billcrafts\.com' || wrong='api-dev\.billcrafts\.com'
  for a in $(grep -o '/_next/static/chunks/[^"\\]*\.js' "$STAGE/page.html" | sort -u); do
    if curl -s --max-time 30 "$WEB_URL$a" | grep -q "$wrong"; then
      die "served chunk $a points at the WRONG api ($wrong)"
    fi
  done
  c_ok "  served JS points at the right API"
}

# ------------------------------------------------------------------------ main
echo "BillCraft deploy — environment=$ENVIRONMENT target=$TARGET version=$VERSION"
echo "fingerprint: $FP"

[ "$TARGET" = web ] || build_api
[ "$TARGET" = api ] || build_web

[ "$TARGET" = web ] || { ship api "$API_DOMAIN"; verify_api; }
[ "$TARGET" = api ] || { ship web "$WEB_DOMAIN"; verify_web; }

if [ "$ENVIRONMENT" = dev ]; then
  echo "$FP" > "$STAMP"
  step "Dev is live and verified"
  echo "  $WEB_URL"
  echo "  $API_URL/api/v1/health"
  echo
  c_warn "  Now TEST IT BY HAND — log in, make a bill, check the numbers."
  echo "  Automated checks prove the site loads. They do not prove it is correct."
  echo
  echo "  When you are happy:   ./scripts/deploy.sh prod $TARGET"
else
  step "Production is live"
  echo "  $WEB_URL"
  echo "  $API_URL/api/v1/health"
  echo
  echo "  Rollback, if needed:"
  for d in $([ "$TARGET" != web ] && echo "$API_DOMAIN") $([ "$TARGET" != api ] && echo "$WEB_DOMAIN"); do
    echo "    ssh $SSH_HOST 'cd ~/domains/$d/hbuilds && ln -sfn \$(cat versions/$VERSION/.rollback-to) current && touch current/nodejs/tmp/restart.txt'"
  done
fi
