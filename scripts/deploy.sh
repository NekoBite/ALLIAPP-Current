#!/usr/bin/env bash
# Updates the running ALLI Run app on the server: back up the database, pull the new code, install,
# migrate, restart the web process, check it works, and put the old code back if it does not.
#
# Run it on the server, from anywhere, as the user that owns the app and runs PM2:
#
#   scripts/deploy.sh --dry-run     show what would change, touch nothing
#   scripts/deploy.sh               deploy
#
# Options:
#   --dry-run       fetch and show the incoming commits, changed files and new migrations. Changes nothing.
#   --workers       also restart the deposit watcher and the payout worker (see "Workers" below).
#   --no-backup     skip the database backup (not recommended).
#   --force         run the steps even when nothing looks out of date (for example to re-run a migration that failed
#                   and was fixed by hand).
#
# Do NOT run `git pull` by hand first: the script fetches and updates the code itself. If you did pull by hand, a plain run
# still finishes the job. When the code on disk is already the latest, it looks for migrations the database has not applied
# and for files newer than the running web process, and only says "Already up to date" if there are none.
#   -h, --help      this text.
#
# Settings (environment variables, all optional):
#   DEPLOY_BRANCH   branch to deploy                     default: main
#   PM2_WEB         PM2 name of the web process          default: allirun-web
#   PM2_DEPOSITS    PM2 name of the deposit watcher      default: allirun-deposits
#   PM2_PAYOUTS     PM2 name of the payout worker        default: allirun-payouts
#   BACKUP_DIR      where database backups are written   default: $HOME/allirun-backups
#
# What it does, in order. It stops at the first problem.
#   1. Refuses to run if the code on the server has local changes, or is not a plain fast-forward of the branch.
#   2. Dumps the database to BACKUP_DIR (a gzip file only the owner can read).
#   3. Pulls the new code, runs `npm ci --omit=dev`, then `npm run migrate`.
#   4. Restarts the web process and checks that it answers AND can read its settings from the database.
#   5. If ADMIN_HOST is set, checks that the back office answers only on that host.
#
# If step 3 or 4 fails, the code is put back to the commit that was running, and the web process is restarted
# on it if it had already been restarted. DATABASE CHANGES ARE NOT UNDONE: MariaDB cannot roll back a migration,
# and a failed one can be half applied. Migrations are written to be additive so the previous code keeps working
# after them; if a migration itself fails, fix it by hand or restore the backup this script names.
#
# Workers: the deposit watcher and the payout worker are NOT restarted unless you pass --workers, because a restart
# is only needed when the code they load changed. The script tells you when it did. The payout worker saves each
# signed transaction before broadcasting it, so restarting it between sends is safe.

set -Eeuo pipefail

BRANCH="${DEPLOY_BRANCH:-main}"
PM2_WEB="${PM2_WEB:-allirun-web}"
PM2_DEPOSITS="${PM2_DEPOSITS:-allirun-deposits}"
PM2_PAYOUTS="${PM2_PAYOUTS:-allirun-payouts}"
BACKUP_DIR="${BACKUP_DIR:-$HOME/allirun-backups}"

DRY_RUN=0 WORKERS=0 BACKUP=1 FORCE=0
for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=1 ;;
    --workers) WORKERS=1 ;;
    --no-backup) BACKUP=0 ;;
    --force) FORCE=1 ;;
    -h|--help) sed -n '2,/^set -E/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "Unknown option: $arg (try --help)" >&2; exit 2 ;;
  esac
done

say()  { printf '\n\033[1m==> %s\033[0m\n' "$*"; }
note() { printf '    %s\n' "$*"; }
warn() { printf '\033[33mWARNING: %s\033[0m\n' "$*" >&2; WARNINGS=$((WARNINGS + 1)); }
advise() { printf '\033[33mNOTE: %s\033[0m\n' "$*"; }
die()  { printf '\n\033[31mDEPLOY STOPPED: %s\033[0m\n' "$*" >&2; exit 1; }
WARNINGS=0

cd "$(dirname "${BASH_SOURCE[0]}")/.."
APP_DIR="$(pwd)"

for tool in git node npm curl pm2; do
  command -v "$tool" >/dev/null 2>&1 || die "'$tool' is not installed or not on PATH"
done
[ -f .env ] || die "$APP_DIR/.env not found. Run this from the app directory on the server."

# One deploy at a time.
mkdir -p .tmp
exec 9>.tmp/deploy.lock
flock -n 9 || die "another deploy is already running"

# Every PM2 call closes the lock's file descriptor (9>&-). Otherwise a PM2 daemon or app process started from here
# would inherit it and keep the lock held after this script has finished.
pm2c() { pm2 "$@" 9>&-; }

# Read one value from .env (the same file the app reads). Prints nothing if it is not set.
envval() { node -e "require('dotenv').config({ quiet: true }); process.stdout.write(process.env[process.argv[1]] || '')" "$1"; }

DB_HOST="$(envval DB_HOST)"; DB_HOST="${DB_HOST:-127.0.0.1}"
DB_PORT="$(envval DB_PORT)"; DB_PORT="${DB_PORT:-3306}"
DB_NAME="$(envval DB_NAME)"
DB_USER="$(envval DB_USER)"
DB_PASSWORD="$(envval DB_PASSWORD)"
APP_PORT="$(envval PORT)"; APP_PORT="${APP_PORT:-3000}"
ADMIN_HOST="$(envval ADMIN_HOST)"
[ -n "$DB_NAME" ] && [ -n "$DB_USER" ] || die "DB_NAME and DB_USER must be set in .env"
BASE_URL="http://127.0.0.1:$APP_PORT"

pm2c describe "$PM2_WEB" >/dev/null 2>&1 || die "no PM2 process named '$PM2_WEB' (set PM2_WEB, or see 'pm2 ls')"

# "<status> <start time in ms>" for the web process, as PM2 reports it. "unknown 0" if PM2's output can't be read.
web_state() {
  pm2c jlist 2>/dev/null | node -e '
    let s = ""; process.stdin.on("data", (d) => { s += d; }).on("end", () => {
      try {
        const p = JSON.parse(s.slice(s.indexOf("["))).find((x) => x.name === process.argv[1]);
        console.log(p ? `${p.pm2_env.status} ${p.pm2_env.pm_uptime}` : "missing 0");
      } catch { console.log("unknown 0"); }
    });' "$PM2_WEB"
}

# wait_healthy <restart time in ms> <seconds>: true once PM2 reports the web process online, started after the restart,
# AND it answers with the live settings. Without the "started after" part a failed restart could look healthy because
# the previous process still answers. /api/public/info reads the settings from the database, so it also proves that
# code, database and migrations agree.
wait_healthy() {
  local since="$1" seconds="$2" state started i
  for ((i = 0; i < seconds; i++)); do
    read -r state started < <(web_state)
    if [ "$state" = unknown ]; then
      [ -n "${PM2_UNREADABLE_WARNED:-}" ] || { warn "could not read PM2's process status, so only the HTTP check is used"; PM2_UNREADABLE_WARNED=1; }
      state=online; started="$since"
    fi
    if [ "$state" = online ] && [ "$started" -ge "$since" ] \
       && curl -fsS --max-time 5 "$BASE_URL/api/public/info" 2>/dev/null | grep -q '"membershipPrice"'; then return 0; fi
    sleep 1
  done
  return 1
}

# Prints the migrations/*.sql files the database has not applied yet, one per line. Fails (and says why) if the database
# cannot be read. Reads the same .env as the app.
pending_migrations() {
  node -e '
    require("dotenv").config({ quiet: true });
    const fs = require("node:fs"), mysql = require("mysql2/promise");
    (async () => {
      const e = process.env;
      const c = await mysql.createConnection({ host: e.DB_HOST || "127.0.0.1", port: Number(e.DB_PORT) || 3306, user: e.DB_USER || "allirun", password: e.DB_PASSWORD || "", database: e.DB_NAME || "allirun_dev" });
      let done = new Set();
      try { done = new Set((await c.query("SELECT name FROM schema_migrations"))[0].map((r) => r.name)); }
      catch (err) { if (err.code !== "ER_NO_SUCH_TABLE") throw err; } // no table yet: nothing has been applied
      await c.end();
      for (const f of fs.readdirSync("migrations").filter((f) => f.endsWith(".sql")).sort()) if (!done.has(f)) console.log(f);
    })().catch((err) => { console.error(err.message); process.exit(1); });
  '
}

# ---------------------------------------------------------------- 1. what is changing
say "Checking the code on the server"
if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
  git status --short --untracked-files=no >&2
  die "the code on the server has local changes (listed above). Commit or discard them first."
fi
git fetch --quiet origin "$BRANCH"
PREV="$(git rev-parse HEAD)"
NEW="$(git rev-parse "origin/$BRANCH")"
note "running now : $(git log -1 --format='%h %s' "$PREV")"
note "latest      : $(git log -1 --format='%h %s' "$NEW")"

AUTO_FORCED=0
PENDING="" PENDING_OK=0
if [ "$PREV" = "$NEW" ]; then
  if PENDING="$(pending_migrations 2>&1)"; then PENDING_OK=1; fi
fi
if [ "$PREV" = "$NEW" ] && [ "$FORCE" = 0 ]; then
  # The code on disk being the latest does not mean the running app is. After a `git pull` by hand the files are new
  # while the database can still lack the migrations and the web process can still run the old code. So look for those
  # before saying there is nothing to do.
  REASONS=()
  if [ "$PENDING_OK" = 1 ]; then
    [ -z "$PENDING" ] || REASONS+=("database migrations not applied yet: $(tr '\n' ' ' <<<"$PENDING")")
  else
    warn "could not check the database for pending migrations ($PENDING)"
  fi
  read -r web_status web_started < <(web_state)
  if [ "$web_status" = unknown ]; then
    warn "could not read PM2's process status, so cannot tell whether the running app is older than the files"
  else
    [ "$web_status" = online ] || REASONS+=("the web process is not online (PM2 says: $web_status)")
    # 2 seconds of margin: PM2 and the filesystem round their times differently.
    newer="$(find src public migrations -type f -newermt "@$(( web_started / 1000 + 2 ))" -print -quit 2>/dev/null || true)"
    [ -z "$newer" ] || REASONS+=("files changed after the web process started (for example $newer), so it is running older code")
  fi
  if [ "${#REASONS[@]}" -eq 0 ]; then
    say "Already up to date. Nothing to deploy (use --force to run the steps anyway)."
    exit 0
  fi
  say "The code on disk is already the latest, but the running app is not up to date"
  for r in "${REASONS[@]}"; do note "- $r"; done
  note "Carrying on as with --force. The code was already updated by hand, so there is no earlier version to roll back to if a step fails."
  AUTO_FORCED=1
fi
git merge-base --is-ancestor "$PREV" "$NEW" \
  || die "the server's code is not an ancestor of origin/$BRANCH, so this would not be a plain update. Look at it by hand."

CHANGED="$(git diff --name-only "$PREV" "$NEW")"
NEW_MIGRATIONS="$(git diff --name-only --diff-filter=A "$PREV" "$NEW" -- migrations/ || true)"

say "Incoming commits"
git log --format='    %h %s' "$PREV..$NEW"
say "New database migrations"
if [ "$PREV" = "$NEW" ]; then
  if [ "$PENDING_OK" = 1 ] && [ -n "$PENDING" ]; then printf '%s\n' "$PENDING" | sed 's/^/    /'
  elif [ "$PENDING_OK" = 1 ]; then note "none pending"
  else note "could not check ($PENDING). The migrate step below applies any that are pending."; fi
elif [ -n "$NEW_MIGRATIONS" ]; then printf '%s\n' "$NEW_MIGRATIONS" | sed 's/^/    /'
else note "none"; fi
if grep -qE '^package(-lock)?\.json$' <<<"$CHANGED"; then note "package.json / package-lock.json changed: dependencies will be reinstalled"; fi

NEED_WORKERS=0
# (here-string, not a pipe: `grep -q` exits early and a pipe would then fail under pipefail)
if grep -qE '^src/(workers/|lib/|db\.js|config\.js|services/(deposits|withdrawals|payouts|ledger|treasury|settings|audit)\.js)' <<<"$CHANGED"; then NEED_WORKERS=1; fi

# Code updated by hand: the workers may be running older code too.
[ "$AUTO_FORCED" = 1 ] && NEED_WORKERS=1

if [ "$DRY_RUN" = 1 ]; then
  say "Dry run: nothing was changed."
  [ "$NEED_WORKERS" = 1 ] && note "Code the workers load changes, so a real deploy would suggest --workers."
  exit 0
fi

# ---------------------------------------------------------------- 2. backup
BACKUP_FILE=""
DUMP_CNF=""
cleanup() { [ -z "$DUMP_CNF" ] || rm -f "$DUMP_CNF"; }
trap cleanup EXIT
if [ "$BACKUP" = 1 ]; then
  command -v mysqldump >/dev/null 2>&1 || die "'mysqldump' not found. Install the MariaDB client, or pass --no-backup to skip the backup."
  say "Backing up the database"
  umask 077
  mkdir -p "$BACKUP_DIR"
  BACKUP_FILE="$BACKUP_DIR/${DB_NAME}-$(date -u +%Y%m%dT%H%M%SZ)-before-${NEW:0:7}.sql.gz"
  # The login goes in a private temporary file that mysqldump reads with --defaults-file. That makes it ignore every
  # other option file on the machine (such as /root/.my.cnf or /etc/my.cnf, whose `password=` would otherwise win over
  # an environment variable), and it keeps the password off the command line and out of `ps`.
  # Values are written inside double quotes, where a backslash and a double quote must be escaped.
  oq() { local v="${1//\\/\\\\}"; printf '"%s"' "${v//\"/\\\"}"; }
  DUMP_CNF="$(mktemp)"
  {
    printf '[client]\n'
    printf 'user=%s\n' "$(oq "$DB_USER")"
    printf 'password=%s\n' "$(oq "$DB_PASSWORD")"
    printf 'host=%s\n' "$(oq "$DB_HOST")"
    printf 'port=%s\n' "$DB_PORT"
  } > "$DUMP_CNF"
  if ! mysqldump --defaults-file="$DUMP_CNF" --single-transaction --routines --triggers "$DB_NAME" | gzip > "$BACKUP_FILE"; then
    rm -f "$BACKUP_FILE"
    die "the database backup failed, so nothing was changed. It logs in with DB_USER, DB_PASSWORD, DB_HOST and DB_PORT from .env (the same login the app uses): check the error above."
  fi
  rm -f "$DUMP_CNF"; DUMP_CNF=""
  [ -s "$BACKUP_FILE" ] || { rm -f "$BACKUP_FILE"; die "the database backup came out empty, so nothing was changed"; }
  note "saved $BACKUP_FILE ($(du -h "$BACKUP_FILE" | cut -f1))"
else
  warn "skipping the database backup (--no-backup)"
fi

# ---------------------------------------------------------------- put the old code back
WEB_RESTARTED=0
rollback() {
  local why="$1"
  if [ "$PREV" = "$NEW" ]; then say "Reinstalling (the code on disk was already this version, so there is no earlier version to go back to)"
  else say "Putting the previous code back ($(git log -1 --format='%h' "$PREV"))"; fi
  git reset --hard "$PREV" >/dev/null
  npm ci --omit=dev --no-audit --no-fund >/dev/null || warn "reinstalling the previous dependencies failed; run 'npm ci --omit=dev' by hand"
  if [ "$WEB_RESTARTED" = 1 ]; then
    local since=$(( $(date +%s) * 1000 ))
    if pm2c restart "$PM2_WEB" >/dev/null && wait_healthy "$since" 30; then
      note "the previous version is running and answering again"
    else
      printf '\n\033[31mTHE SITE MAY BE DOWN: the previous code was put back but the web process is not answering.\033[0m\n' >&2
      printf '    Look at: pm2 logs %s --lines 50\n' "$PM2_WEB" >&2
    fi
  else
    note "the web process was never restarted, so it is still running the previous code"
  fi
  printf '\n\033[31mDEPLOY FAILED: %s\033[0m\n' "$why" >&2
  note "The database was NOT rolled back. Migrations that already ran stay applied."
  [ -n "$BACKUP_FILE" ] && note "Backup from before this deploy: $BACKUP_FILE"
  exit 1
}

# ---------------------------------------------------------------- 3. code, dependencies, migrations
say "Updating the code"
git merge --ff-only --quiet "origin/$BRANCH"
note "now at $(git log -1 --format='%h %s')"

say "Installing dependencies"
npm ci --omit=dev --no-audit --no-fund >/dev/null || rollback "npm ci failed"

say "Running migrations"
if ! npm run --silent migrate; then
  rollback "a migration failed. It may be partly applied: check the error above before running the deploy again."
fi

# ---------------------------------------------------------------- 4. restart and check
say "Restarting the web process ($PM2_WEB)"
WEB_RESTARTED=1
RESTART_MS=$(( $(date +%s) * 1000 ))
pm2c restart "$PM2_WEB" >/dev/null || rollback "pm2 could not restart '$PM2_WEB'"

say "Checking the new version answers and can read its settings"
if wait_healthy "$RESTART_MS" 30; then OK=1; else OK=0; fi
[ "$OK" = 1 ] || { pm2c logs "$PM2_WEB" --lines 20 --nostream 2>&1 | sed 's/^/    | /' >&2 || true; rollback "the new web process was not online and answering within 30 seconds (last log lines above)"; }
note "answering on $BASE_URL"

# ---------------------------------------------------------------- 5. back-office isolation
if [ -n "$ADMIN_HOST" ]; then
  say "Checking the back office answers only on $ADMIN_HOST"
  on_admin="$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 -H "Host: $ADMIN_HOST" "$BASE_URL/admin/" || true)"
  on_member="$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 -H "Host: member.invalid" "$BASE_URL/admin/" || true)"
  [ "$on_admin" = 200 ] && note "$ADMIN_HOST/admin/ -> 200 (expected)" || warn "$ADMIN_HOST/admin/ returned $on_admin, expected 200"
  [ "$on_member" = 404 ] && note "any other host /admin/ -> 404 (expected)" || warn "/admin/ on another host returned $on_member, expected 404"
fi

# ---------------------------------------------------------------- workers
if [ "$WORKERS" = 1 ]; then
  say "Restarting the workers"
  for p in "$PM2_DEPOSITS" "$PM2_PAYOUTS"; do
    if pm2c describe "$p" >/dev/null 2>&1; then pm2c restart "$p" >/dev/null && note "restarted $p"; else warn "no PM2 process named '$p', skipped"; fi
  done
elif [ "$NEED_WORKERS" = 1 ]; then
  advise "code the workers load changed (src/workers, src/lib, db, config or a shared service) but they were not restarted. When convenient run: pm2 restart $PM2_DEPOSITS $PM2_PAYOUTS   (or deploy with --workers)"
fi

say "Deployed $(git log -1 --format='%h %s')"
if [ "$PREV" = "$NEW" ]; then note "the code on disk was already this version before this deploy, so there is no earlier version to go back to"
else note "previous version was ${PREV:0:7}. To go back by hand: git reset --hard ${PREV:0:7} && npm ci --omit=dev && pm2 restart $PM2_WEB"; fi
[ -n "$BACKUP_FILE" ] && note "database backup: $BACKUP_FILE"
[ "$WARNINGS" -gt 0 ] && note "finished with $WARNINGS warning(s), see above"
exit 0
