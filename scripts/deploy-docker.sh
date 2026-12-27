#!/usr/bin/env bash
# Runs ALLI APP in Docker: one image, three containers (web, deposits, payouts). MariaDB stays on the server.
# A person runs this on the server, as root, from the app folder:
#
#   scripts/deploy-docker.sh --dry-run        show what would change, touch nothing
#   scripts/deploy-docker.sh                  build, back up, migrate, start, check; go back if a check fails
#   scripts/deploy-docker.sh --rollback TAG   start an earlier version again (the database is not changed)
#   scripts/deploy-docker.sh --restart        restart the running version, for example after editing .env
#   scripts/deploy-docker.sh --backup         only back up the database (for the daily job)
#   scripts/deploy-docker.sh --status         what is running, and the last 10 lines of the log
#
# Every run that changes something is written to BACKUP_DIR/deploy.log: when, who, from which address, what, result.
#
# Two payout workers must never run at once: they share one hot wallet. So this script refuses to start while a copy
# outside Docker is running, or while PM2 could bring one back after a reboot.
#
# Settings (environment variables, optional):
#   DEPLOY_BRANCH  default main
#   ALLI_NAME      default alliapp. Use alliapp-test for the testnet copy in its own folder.
#   BACKUP_DIR     default $HOME/allirun-backups
{
set -Eeuo pipefail

BRANCH="${DEPLOY_BRANCH:-main}"
export ALLI_NAME="${ALLI_NAME:-alliapp}"
BACKUP_DIR="${BACKUP_DIR:-$HOME/allirun-backups}"
KEEP_IMAGES=5

MODE=deploy TARGET=""
case "${1:-}" in
  "") ;;
  --dry-run|--restart|--backup|--status) MODE="${1#--}" ;;
  --rollback) MODE=rollback; TARGET="${2:?which version? See: docker images alliapp}" ;;
  *) sed -n '2,/^{/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'; exit 2 ;;
esac

cd "$(dirname "${BASH_SOURCE[0]}")/.."
ALLI_DIR="$(pwd -P)"; export ALLI_DIR
LOG="$BACKUP_DIR/deploy.log"
WHO="${SUDO_USER:-$(id -un)} from ${SSH_CONNECTION:-this machine}"

say()    { printf '\n==> %s\n' "$*"; }
note()   { printf '    %s\n' "$*"; }
record() { printf '%s | %s | %s | %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$ALLI_NAME" "$WHO" "$*" >> "$LOG"; }
die()    { printf '\nSTOPPED: %s\n' "$*" >&2; exit 1; }

for tool in git docker curl flock pgrep; do command -v "$tool" >/dev/null || die "'$tool' is not installed"; done
docker compose version >/dev/null 2>&1 || die "Docker Compose v2 is not installed"
[ -f .env ] && [ -f .env.payout ] || die ".env and .env.payout must both be in $ALLI_DIR"

umask 077
mkdir -p .tmp "$BACKUP_DIR"
exec 9>.tmp/deploy.lock
flock -n 9 || die "another deploy is already running"

running_tag() { docker inspect -f '{{.Config.Image}}' "$ALLI_NAME-web" 2>/dev/null | sed 's/^alliapp://' || true; }

# Each version keeps the compose file it was built with, so going back also brings the old settings back.
# --env-file /dev/null: otherwise Compose would try to read the app's own .env as its settings.
compose() { local tag="$1"; shift; ALLI_TAG="$tag" docker compose --env-file /dev/null -f ".tmp/compose-$tag.yaml" "$@" 9>&-; }
in_app()  { local tag="$1"; shift; compose "$tag" run --rm --no-deps -T web "$@"; }

# 61001 is the containers' user. 61002 is a group that only the payouts container is in.
set_permissions() { chgrp 61001 .env; chgrp 61002 .env.payout; chmod 640 .env .env.payout; }

outside_docker() {
  local p
  for p in $(pgrep -f 'src/(server|workers/deposits|workers/payouts)\.js' || true); do
    grep -qE 'docker|containerd' "/proc/$p/cgroup" 2>/dev/null && continue
    [ "$(readlink "/proc/$p/cwd" 2>/dev/null || true)" = "$ALLI_DIR" ] && echo "process $p"
  done
  if [ "$ALLI_NAME" = alliapp ] && command -v pm2 >/dev/null; then
    for p in allirun-web allirun-deposits allirun-payouts; do
      pm2 describe "$p" >/dev/null 2>&1 9>&- && echo "PM2 still lists $p"
      grep -q "\"$p\"" "${PM2_HOME:-$HOME/.pm2}/dump.pm2" 2>/dev/null && echo "PM2 would start $p after a reboot (run: pm2 save --force)"
    done
  fi
  return 0
}
refuse_if_outside() {
  local found; found="$(outside_docker)"
  [ -z "$found" ] || die "$1
$found"
}

backup() {
  local tag="$1" cnf db file dump
  dump="$(command -v mariadb-dump || command -v mysqldump)" || die "mysqldump is not installed on the server"
  say "Backing up the database"
  cnf="$(mktemp)"
  # The login goes through a private file, never the command line.
  # Newer dump tools insist on TLS. A database on this same machine usually has none, and nothing leaves the machine.
  in_app "$tag" node -e '
    require("dotenv").config({ quiet: true });
    const e = process.env, q = (v) => "\"" + String(v).replace(/\\/g, "\\\\").replace(/"/g, "\\\"") + "\"";
    console.log(["[client]", "user=" + q(e.DB_USER), "password=" + q(e.DB_PASSWORD || ""), "host=" + q(e.DB_HOST || "127.0.0.1"), "port=" + (e.DB_PORT || 3306),
      ...(["127.0.0.1", "localhost"].includes(e.DB_HOST || "127.0.0.1") ? ["loose-skip-ssl"] : [])].join("\n"));' > "$cnf" \
    || { rm -f "$cnf"; die "could not read the database login"; }
  db="$(in_app "$tag" node -e 'require("dotenv").config({ quiet: true }); process.stdout.write(process.env.DB_NAME || "")')"
  [ -n "$db" ] || { rm -f "$cnf"; die "DB_NAME is not set in .env"; }
  file="$BACKUP_DIR/$db-$(date -u +%Y%m%dT%H%M%SZ).sql.gz"
  if ! "$dump" --defaults-file="$cnf" --single-transaction --routines --triggers "$db" | gzip > "$file"; then
    rm -f "$cnf" "$file"; die "the backup failed, so nothing was changed"
  fi
  rm -f "$cnf"
  note "saved $file ($(du -h "$file" | cut -f1))"
}

start() {
  local tag="$1"
  set_permissions
  # The old payout worker is fully stopped before a new one can start.
  docker stop "$ALLI_NAME-payouts" >/dev/null 2>&1 || true
  compose "$tag" up -d --force-recreate --remove-orphans
}

healthy() {
  local tag="$1" since="$2" port i s c
  port="$(docker exec "$ALLI_NAME-web" node -e 'require("dotenv").config({ quiet: true }); process.stdout.write(process.env.PORT || "3000")' 2>/dev/null || echo 3000)"
  for ((i = 0; ; i++)); do
    # This page reads its settings from the database, so it proves that code and database agree.
    curl -fsS --max-time 5 "http://127.0.0.1:$port/api/public/info" 2>/dev/null | grep -q '"membershipPrice"' && break
    [ "$i" -lt 30 ] || { note "the website does not answer"; return 1; }
    sleep 1
  done
  note "the website answers"
  sleep 10
  for s in web deposits payouts; do
    c="$(docker inspect -f '{{.State.Running}} {{.RestartCount}} {{.Config.Image}}' "$ALLI_NAME-$s" 2>/dev/null || true)"
    [ "$c" = "true 0 alliapp:$tag" ] || { note "$s is not stable ($c)"; docker logs --tail 15 "$ALLI_NAME-$s" 2>&1 | sed 's/^/    | /'; return 1; }
    note "$s is up"
  done
  for ((i = 0; i < 45; i++)); do
    c="$(docker exec "$ALLI_NAME-deposits" node --input-type=module -e '
      import { loadConfig } from "./src/config.js"; import { createPool } from "./src/db.js";
      const db = createPool(loadConfig().db);
      const [[r]] = await db.query("SELECT value FROM worker_state WHERE name = ?", ["deposits.status"]);
      await db.end();
      const s = r && JSON.parse(r.value);
      if (s && Date.parse(s.at) >= Number(process.argv[1])) console.log("watching " + (s.tokens || []).join(" and ") + (s.error ? ". WARNING, last error: " + s.error : ""));' "$since" 2>/dev/null || true)"
    [ -z "$c" ] || { note "deposits: $c"; return 0; }
    sleep 1
  done
  note "the deposit watcher has not reported"; return 1
}

OLD="$(running_tag)"

case "$MODE" in
status)
  docker ps -a --filter "name=^$ALLI_NAME-(web|deposits|payouts)$" --format '{{.Names}}  {{.Image}}  {{.Status}}'
  [ ! -f "$LOG" ] || tail -n 10 "$LOG"
  exit 0 ;;
backup)
  [ -n "$OLD" ] || die "nothing is running in Docker yet"
  backup "$OLD"
  exit 0 ;;
restart|rollback)
  TAG="${TARGET:-$OLD}"
  [ -n "$TAG" ] || die "nothing is running in Docker yet"
  docker image inspect "alliapp:$TAG" >/dev/null 2>&1 && [ -f ".tmp/compose-$TAG.yaml" ] || die "version $TAG is not on this server"
  refuse_if_outside "ALLI is also running outside Docker:"
  record "$MODE $OLD -> $TAG: started"
  SINCE=$(( $(date +%s) * 1000 ))
  start "$TAG"
  if healthy "$TAG" "$SINCE"; then record "$MODE $OLD -> $TAG: ok"; say "Running $TAG"; exit 0; fi
  record "$MODE $OLD -> $TAG: FAILED"
  die "$TAG is not healthy. Look at: docker logs $ALLI_NAME-web --tail 50" ;;
esac

say "Checking the code"
CHANGED="$(git status --porcelain --untracked-files=no)" || die "git cannot read the code in $ALLI_DIR"
[ -z "$CHANGED" ] || die "the code on the server was changed by hand:
$CHANGED"
git fetch --quiet origin "$BRANCH"
HEAD_NOW="$(git rev-parse HEAD)" NEW="$(git rev-parse "origin/$BRANCH")"
git merge-base --is-ancestor "$HEAD_NOW" "$NEW" || die "the code on the server is not an older version of $BRANCH. Look at it by hand."
TAG="$(git rev-parse --short=12 "$NEW")"
note "running : ${OLD:-nothing in Docker yet}"
note "latest  : $TAG $(git log -1 --format=%s "$NEW")"
if git cat-file -e "${OLD:-none}^{commit}" 2>/dev/null; then
  git log --format='    %h %an: %s' "$OLD..$NEW"
  git diff --name-only --diff-filter=A "$OLD" "$NEW" -- migrations/ | sed 's/^/    new database change: /'
fi
[ "$MODE" != dry-run ] || { say "Dry run: nothing was changed."; exit 0; }
[ "$OLD" != "$TAG" ] || { say "Already running the latest version."; exit 0; }

say "Building version $TAG (the running app is not touched)"
# Only committed files go in, so a secret or a stray file on the server cannot end up in the image.
git archive "$NEW" | docker build -f docker/Dockerfile -t "alliapp:$TAG" - 9>&-
git show "$NEW:docker/compose.yaml" > ".tmp/compose-$TAG.yaml"

refuse_if_outside "the image is ready, but ALLI is still running outside Docker. Stop that first (see docs/docker.md), then run this again:"

record "deploy ${OLD:-PM2} -> $TAG: started"
set_permissions
backup "$TAG"
say "Running database migrations"
in_app "$TAG" node src/migrate.js || { record "deploy -> $TAG: FAILED in a migration"; die "a migration failed and may be half applied. The old version was not touched."; }

say "Starting version $TAG"
SINCE=$(( $(date +%s) * 1000 ))
if start "$TAG" && healthy "$TAG" "$SINCE"; then
  git merge --ff-only --quiet "$NEW"
  record "deploy ${OLD:-PM2} -> $TAG: ok"
  docker images alliapp --format '{{.Tag}}' | tail -n +$((KEEP_IMAGES + 1)) | while read -r t; do
    [ "$t" = "$OLD" ] || docker rmi "alliapp:$t" >/dev/null 2>&1 || true
  done
  say "Running $TAG"
  [ -z "$OLD" ] || note "to go back: scripts/deploy-docker.sh --rollback $OLD"
  exit 0
fi

record "deploy ${OLD:-PM2} -> $TAG: FAILED"
if [ -n "$OLD" ]; then
  say "Going back to $OLD"
  SINCE=$(( $(date +%s) * 1000 ))
  if start "$OLD" && healthy "$OLD" "$SINCE"; then record "went back to $OLD: ok"; die "$TAG failed. $OLD is running again. The database was not rolled back."; fi
  record "went back to $OLD: FAILED"
  die "$TAG failed and $OLD is not healthy either. THE SITE MAY BE DOWN."
fi
compose "$TAG" down
die "$TAG failed and its containers were stopped. THE SITE IS DOWN: start PM2 again (docs/docker.md, Go back to PM2)."
}
