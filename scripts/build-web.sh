#!/usr/bin/env bash
# Builds the member site from the ALLI app (NekoBite/alli-app) into web/, for this server to serve:
#
#   web/app    the real app, talking to this server's /api on the same origin  ->  served at /
#   web/demo   the same app on sample data, with a DEMO tag on every screen     ->  served at /demo/
#
# Run it on a development machine, not the server, then commit web/ and deploy as usual (scripts/deploy.sh only
# pulls; it does not build). The output is committed so the server never needs the app's toolchain.
#
#   scripts/build-web.sh ../alli-app          path to a checkout of NekoBite/alli-app (default: ../alli-app)
#
# It installs the app's dependencies with `npm ci` if they are missing, and refuses to build from a checkout with
# uncommitted changes, so web/ always matches a commit you can name (written to web/BUILD).
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
APP="$(cd "${1:-$HERE/../alli-app}" && pwd)"
OUT="$HERE/web"

[ -f "$APP/app.json" ] && grep -q '"slug": "alli-app"' "$APP/app.json" || { echo "Not an alli-app checkout: $APP" >&2; exit 1; }
if [ -n "$(git -C "$APP" status --porcelain)" ] && [ "${ALLOW_DIRTY:-}" != "1" ]; then
  echo "The app checkout has uncommitted changes. Commit them first (or ALLOW_DIRTY=1 for a local try-out)." >&2
  exit 1
fi
[ -d "$APP/node_modules" ] || (cd "$APP" && npm ci --no-audit --no-fund)

build() { # $1 = output dir, then env assignments
  local dest="$1"; shift
  local tmp; tmp="$(mktemp -d)"
  (cd "$APP" && env CI=1 "$@" npx expo export --platform web --output-dir "$tmp" --clear >/dev/null)
  rm -rf "$dest"; mkdir -p "$(dirname "$dest")"; mv "$tmp" "$dest"
  echo "built $(basename "$dest"): $(du -sh "$dest" | cut -f1)"
}

build "$OUT/app" EXPO_PUBLIC_DATA_SOURCE=allirun EXPO_PUBLIC_CHAIN=mainnet
build "$OUT/demo" EXPO_PUBLIC_DATA_SOURCE=mock EXPO_PUBLIC_DEMO=on EXPO_BASE_URL=/demo

# Brotli and gzip copies of every script, wasm module and font, served by src/app.js to browsers that accept
# them (see scripts/precompress.mjs). About a minute: Brotli at its best setting is slow on the 8 MB wasm.
node "$HERE/scripts/precompress.mjs" "$OUT/app" "$OUT/demo"

# Every file the build made has to reach git, or the deployed site 404s on it while it works on this machine.
ignored="$(git -C "$HERE" ls-files --others --ignored --exclude-standard -- web)"
if [ -n "$ignored" ]; then
  echo "These build files are ignored by git and would not be deployed. Fix .gitignore:" >&2
  echo "$ignored" | head -20 >&2
  exit 1
fi

{
  echo "alli-app $(git -C "$APP" rev-parse HEAD)$( [ -n "$(git -C "$APP" status --porcelain)" ] && echo ' (with uncommitted changes)')"
  echo "built $(date -u +%Y-%m-%dT%H:%M:%SZ)"
} > "$OUT/BUILD"
cat "$OUT/BUILD"
