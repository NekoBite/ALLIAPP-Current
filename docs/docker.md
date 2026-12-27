# Running ALLI APP in Docker

**Not in use yet: the live site still runs on PM2 and is deployed with `scripts/deploy.sh`.** Merging this changes nothing on the
server. The switch happens only when a person follows B3.

One image, three containers: `alliapp-web`, `alliapp-deposits` and `alliapp-payouts`. Only `alliapp-payouts` can see `.env.payout`.
MariaDB stays on the server. Every run that changes something is written to `$HOME/allirun-backups/deploy.log`.

The person in charge of the server runs these steps. Stop at the first result that looks wrong.

### B1. Look first (changes nothing)

```bash
cat /etc/os-release | head -3; free -h; df -h /; docker version; docker compose version; pm2 list; ls -l /home/allirun.allicoin.io/app/.env*
```

- Docker missing: install it with the official steps for this system on docs.docker.com. Docker adds its own firewall rules, so open alliapp.io, trilumi.xyz and academy.trilumi.xyz right after.
- The three containers may use up to 2 GB of memory together. If less than that is free, lower `mem_limit` in `docker/compose.yaml` first.

### B2. Try it with test money

Use the testnet copy (README, "Testnet dry run"), in its own folder with its own database and wallets. Stop its PM2 processes, check out the pull request's branch there, then:

```bash
ALLI_NAME=alliapp-test DEPLOY_BRANCH=<branch> scripts/deploy-docker.sh
```

Make one deposit and one withdrawal. Both must arrive once, and only once. Then merge the pull request.

### B3. Switch the live site

Pick a quiet hour. The site is offline from the `pm2 delete` line until the last command finishes.

```bash
cd /home/allirun.allicoin.io/app
```
```bash
scripts/deploy.sh
```
The normal update, one last time. It brings the new files.
```bash
scripts/deploy-docker.sh
```
This builds the image and then **must stop** with "ALLI is still running outside Docker". Nothing has changed yet.
```bash
cp ~/.pm2/dump.pm2 ~/.pm2/dump.pm2.before-docker
```
```bash
pm2 delete allirun-web allirun-deposits allirun-payouts && pm2 save --force
```
```bash
scripts/deploy-docker.sh
```

It backs up the database, starts the three containers and checks each one. **Good:** the last line says `Running` and a version. Then check:

```bash
curl -s -o /dev/null -w "%{http_code}\n" https://alliapp.io/; curl -s -o /dev/null -w "%{http_code}\n" https://alliapp.io/admin/; curl -s -o /dev/null -w "%{http_code}\n" https://admin.allicoin.io/admin/
```

It must print `200`, `404`, `200`. In the back office, look at the Dashboard, System Wallet & Gas and Error Logs. Then make one small real deposit and one small real withdrawal.

### B4. Go back to PM2

Stop the containers first. Never start PM2 while `alliapp-payouts` exists.

```bash
docker stop alliapp-web alliapp-deposits alliapp-payouts && docker rm alliapp-web alliapp-deposits alliapp-payouts
```
```bash
cd /home/allirun.allicoin.io/app && npm ci --omit=dev
```
```bash
pm2 start src/server.js --name allirun-web && pm2 start src/workers/deposits.js --name allirun-deposits && pm2 start src/workers/payouts.js --name allirun-payouts --node-args="--env-file=.env.payout" && pm2 save
```

### B5. Every day after the switch

| What | Command |
|---|---|
| What is running, and who did what | `scripts/deploy-docker.sh --status` |
| See what an update would bring | `scripts/deploy-docker.sh --dry-run` |
| Update | `scripts/deploy-docker.sh` |
| Go back to an earlier version | `scripts/deploy-docker.sh --rollback <version>` |
| After editing `.env` | `scripts/deploy-docker.sh --restart` |
| Read a log | `docker logs alliapp-deposits --tail 30` |
| The commands that were `npm run <name> -- <options>` | `docker exec alliapp-web node scripts/<file>.js <options>` (the file is in `package.json`) |

`npm run hot-wallet -- new` is the exception: it writes `.env.payout`, so it still runs in the app folder, followed by `--restart`. The old `scripts/deploy.sh` stops by itself after the switch, because PM2 no longer lists the app.
