# Running GA: data, backup, uninstall

Back to the [README](../README.md).

## Where data lives

A new install keeps your record in GA's own store, a SQLite file served by the `ga-store` service, which `./setup.sh` sets up. Installs from before December 2026 keep it in Medplum, a FHIR server with Postgres, until `ga migrate-store` moves it ([GA's own store](#gas-own-store) below); to set up a new install on Medplum anyway, run `GA_STORE=medplum ./setup.sh`. `<project>` is the install's compose project name, which `docker compose config | head -1` prints in its folder. Each store is a compose profile, named in `.env`: `COMPOSE_PROFILES=sqlite` (`ga-store` and its backup) or `COMPOSE_PROFILES=medplum` (Medplum, its Postgres and Redis, and their backup); `./setup.sh` writes the line and `ga migrate-store --yes` changes it. A Medplum install set up before these profiles existed has no such line: add it once with `printf '\nCOMPOSE_PROFILES=medplum\n' >> .env` (or re-run `./setup.sh`), otherwise a plain `docker compose up -d` leaves Medplum out.

| What | Where |
|---|---|
| GA's own store: records, stored files (PDFs, notes, export archives), access token | `.ga/store/ga.db`, `.ga/store/binary/`, `.ga/store/token` |
| Medplum installs: health records (FHIR database) | Docker volume `<project>_ga-postgres` (the first install's: `ga-server_ga-postgres`) |
| Medplum installs: stored files | Docker volume `<project>_ga-binary` (the first install's: `ga-server_ga-binary`) |
| Config (on Medplum also the admin password and client secret) | `.ga/config.json` (gitignored, mode 0600) |
| Portal signing key, client ID, sources, encrypted tokens | `.ga/smart/` |
| Shares and their encrypted link tokens | `.ga/share/` |
| Chat-app uploads (kept 24 hours) and import jobs | `.ga/gateway/uploads/`, `.ga/gateway/imports/<id>/` |
| Performance log: tool name, app, timing, size, request count and request patterns (method, resource type, parameter names) per tool call, import and hospital sync (no arguments, ids, values, file names, hospital addresses or records; 30 days; `ga perf`) | `.ga/perf.jsonl` |

Each `import_file` job (an export uploaded from a chat app) has a folder `.ga/gateway/imports/<id>/`: `job.json` (status, last batch, report) and, while the job runs, the upload and its unzipped copy (`root/`), removed when the job ends, whether done or failed. An ordinary restart of `ga-gateway` (`docker compose up -d`, a reboot) resumes a running job from its last saved batch; a job that makes no progress across 3 attempts (the gateway killed out of memory) ends failed with the message to run `ga import` on a computer with more memory. On a 512 MB server (store 150, sync 100, gateway 262 MiB) a 10-year Apple Health export and a 512 MB Epic EHI export each import in about 20 minutes (with the gateway at 192 MiB, both failed that way, as the gateway kept restarting out of memory). A done or failed job's folder (only `job.json` is left) is safe to delete. Never delete a running job's folder. A job whose `job.json` is unreadable (a power loss mid-save) is skipped and named in the `ga-gateway` log; delete its folder, which can still hold the export. Stopping a manual `ga import-job <id>` with Ctrl-C can leave the job waiting up to 2 hours: delete `.ga/gateway/imports/<id>/import.lock`, or wait.

On Linux, if your user id is not 1000, put `UID=` and `GID=` lines in `.env` with the numbers `id -u` and `id -g` print: the GA services run as that user so files under `.ga` stay yours (macOS Docker Desktop maps ownership on its own).

All ports bind to `127.0.0.1`. Nothing is reachable from the network unless you turn on Tailscale Funnel, which exposes one service, `ga-gateway` (port 8110): share links, `/callback` (where hospital sign-ins return) and, only if `GA_PUBLIC_URL` is set in `.env`, chat-app access (`/mcp`, login and upload pages; see [GA from chat apps](chat-apps.md)). GA's own store (`ga-store`, port 8120, when its profile is on), the FHIR server and the admin app are never exposed: the gateway does not pass `/fhir` through. Chat-app logins live in `.ga/` and come back with a restore.

`ga-sync` and `ga-gateway` use the time zone in `.env` (`TZ`) for dates: an import without its own zone, Apple Health daily totals, share dates and "today". `./setup.sh` writes your computer's zone there; on an older install, add it once (on a Mac, `printf '\nTZ=%s\n' "$(readlink /etc/localtime | sed 's|.*zoneinfo/||')" >> .env`, or `printf '\nTZ=America/New_York\n' >> .env` with your zone), then `docker compose up -d`. Without it the containers use UTC.

After changing `.env`, run `docker compose up -d`. The services restart on their own after a reboot or Docker restart. Share links, chat apps and daily sync work only while the computer is awake and online: on a Mac, keep it plugged in and keep it from sleeping (System Settings, Battery or Lock Screen, or run `caffeinate -s`).

## A second person

One GA install holds one person's record. For another person on the same computer, make a second copy of this folder (without `.ga/`, `backups/` and `.env`) and give it a project name and ports of its own in its `.env` before `./setup.sh`:

```sh
COMPOSE_PROJECT_NAME=ga-server-2
GA_STORE_PORT=8220
GA_GATEWAY_PORT=8210
GA_FHIR_PORT=8203
GA_APP_PORT=3100
```

`GA_STORE_PORT` is the port of GA's own store: `./setup.sh` writes it to the copy's `.ga/config.json` (`storeUrl`), so the copy's commands and agents reach its own store, never the first one on 8120. `GA_FHIR_PORT` and `GA_APP_PORT` are Medplum's (a copy set up with `GA_STORE=medplum`); a Medplum copy that later runs `ga migrate-store` needs `"storeUrl": "http://127.0.0.1:<GA_STORE_PORT>/"` in its `.ga/config.json` first.

The copy has its own record and stored files (on GA's own store, in its own `.ga/store/`; on Medplum, in the Docker volumes `ga-server-2_ga-postgres` and `ga-server-2_ga-binary`), its own `.ga/` (config, portal connections, shares) and its own backups, so the two records never mix. The copy's backup folders are named `<its COMPOSE_PROJECT_NAME>_<date_time>` (the first install's stay `<date_time>`), and each install prunes only its own, so a `GA_BACKUP_DIR` shared by both is safe. A copy set up before this naming (before 2026-12-09) keeps its older `<date_time>` folders, which no install prunes when the copy has its own backup folder: delete them by hand once its new ones exist. Before starting the copy, check with `docker compose config | head -1` in its folder that the name is the new one: without `COMPOSE_PROJECT_NAME`, Docker would treat the copy as the first install. Its admin app is at `http://localhost:<GA_APP_PORT>`. The `ga` command stays with the first install; in the copy, run `node src/cli.ts <command>` (a re-run of `ga setup` there returns to the copy's own port). An agent started in a folder talks to that folder's record. Public access (Tailscale Funnel, `GA_PUBLIC_URL`) for the copy needs its own Funnel port pointing at its gateway port; `ga notify` (texts) serves one install per computer, as its background job has one fixed name: in a copy, `notify setup` and `notify off` refuse. `ga ui` opens on port 8130; to open the copy's page while the first one is open, give it another port: `node src/cli.ts ui --port 8131`.

## Backup

A backup holds all of your health records: keep it encrypted, for example on a FileVault disk or in an encrypted disk image, never in an unencrypted cloud folder.

Every night a backup service writes one dated folder (`<date_time>`; in a second person's copy `<its COMPOSE_PROJECT_NAME>_<date_time>`) to `./backups` (or `GA_BACKUP_DIR` in `.env`), keeping this install's newest 7; on Linux run `mkdir -p backups` first (Docker would create it root-owned). Each store has its own service, and each skips the night when `.ga/config.json` names the other store:

- GA's own store: `ga-backup-store` writes `ga.db` (a consistent copy taken while GA runs, with SQLite's `VACUUM INTO`), `ga-binary.tgz` (`.ga/store/binary/`) and `dot-ga.tgz` (the rest of `.ga/`). To back up right now, run `docker compose run --rm -e RUN_ONCE=1 ga-backup-store`. Never copy `.ga/store/ga.db` with `cp` while it runs: the copy can be inconsistent.
- Medplum: `ga-backup` writes `ga-postgres.dump`, `ga-binary.tgz` (the `ga-binary` volume) and `dot-ga.tgz` (`.ga/` without `store/ga.db`). To back up right now, run `docker compose run --rm -e RUN_ONCE=1 ga-backup`.

## Restore

To restore from one of those folders, set `B=$PWD/backups/<date_time>` (a copy's: `<project name>_<date_time>`; the path must be absolute: `docker run -v` treats a relative path as a volume name). Don't run `setup.sh` first: the backup already holds your record and config. Run every step in the folder of the install you restore; for a second person's copy, first write its `.env` lines ("A second person", above), which the backup does not hold, so Docker restores into the copy and not the first install. A folder with `ga.db` is GA's own store; one with `ga-postgres.dump` is Medplum. On the same or a new Mac, after cloning the repo:

GA's own store:

```sh
mkdir -m 700 .ga && tar xzf $B/dot-ga.tgz -C .ga
mkdir -p -m 700 .ga/store/binary && cp $B/ga.db .ga/store/ga.db && tar xzf $B/ga-binary.tgz -C .ga/store/binary
npm install && npm link   # in a second person's copy: npm install only
grep -q '^COMPOSE_PROFILES=' .env 2>/dev/null || printf '\nCOMPOSE_PROFILES=sqlite\n' >> .env
docker compose up -d
```

To restore over a running install, first run `docker compose --profile sqlite stop ga-sync ga-gateway ga-store ga-backup-store`, skip the `mkdir -m 700 .ga` line, and remove `.ga/store/ga.db-wal` and `ga.db-shm` before copying.

Medplum:

```sh
mkdir -m 700 .ga && tar xzf $B/dot-ga.tgz -C .ga
npm install && npm link   # in a second person's copy: npm install only
docker compose up -d --wait medplum-server
docker compose stop medplum-server ga-sync ga-gateway
docker compose exec -T postgres sh -c 'dropdb -U medplum medplum && createdb -U medplum medplum'
docker compose exec -T postgres pg_restore -U medplum -d medplum --no-owner < $B/ga-postgres.dump
docker compose run --rm --no-deps -v "$B":/in binary-perms tar xzf /in/ga-binary.tgz -C /binary   # this install's stored-files volume
grep -q '^COMPOSE_PROFILES=' .env 2>/dev/null || printf '\nCOMPOSE_PROFILES=medplum\n' >> .env
docker compose up -d
```

### Restore from a `.gabackup` file

A `.gabackup` file (downloaded at `/backup` on a Render install) is restored with `node src/cli.ts restore <file>` (passphrase from `GA_BACKUP_PASSPHRASE` or a prompt). It restores only into an empty GA: no records and no hospital connected. It needs free disk space of twice the file's size. Then run `docker compose restart` to finish (on Render, restart the service). Share links and hospital sign-ins may need renewing. See [Deploy to Render](deploy-render.md).

## Uninstall

```sh
docker compose --profile medplum --profile sqlite down     # stops GA; your records stay
docker compose --profile medplum --profile sqlite down -v  # also DELETES Medplum's records and stored files (back up first)
npm unlink -g ga-server                # removes the ga command (skip in a second person's copy: the command is the first install's)
tailscale funnel reset                 # stops exposing GA to the internet (skip in a second person's copy: it also turns off the first install's)
```

Then delete the repo folder, which includes `.ga/` with your keys and tokens and, on GA's own store, every record (`.ga/store/`): back up first, and keep the backup encrypted. Also remove GA's access in each hospital's MyChart (or `ga disconnect <source>` first).

## Concept layer

Run `node src/cli.ts concepts apply` after an upgrade. The learned maps are in GA's record, so backup and restore cover them. Details: [One test, one name](concepts.md).

## GA's own store

GA's own store supports the full FHIR spec (checked against Medplum and the AEGIS Touchstone basic suite; docs/superpowers/specs/2026-11-08-sqlite-store-design.md, "Next phase"). You decide when to switch. First, do a dry run: `ga migrate-store` (CLI only) stops `ga-sync`, `ga-gateway` and `ga-store`, copies your record from Medplum into `.ga/store/ga.db`, checks it (every record's version and patient, every stored file, and GA's read tools answering the same on both), writes a report of counts (no record contents) to `.ga/store/migrate-report.json` and starts `ga-sync` and `ga-gateway` again, still on Medplum (if it cannot stop or start them, it prints the command; then run it with `--services-stopped`). Medplum is only read. To run it again, move `.ga/store/ga.db` (and `ga.db-wal`, `ga.db-shm`, `binary/`) aside first. When the report checks out, move those aside once more and run `ga migrate-store --yes`: it copies and checks again and, only if everything matches, switches `.ga/config.json` to the store and adds `COMPOSE_PROFILES=sqlite` to `.env`, so `docker compose up -d` starts `ga-store` and no longer Medplum (`medplum` in its `COMPOSE_PROFILES` line becomes `sqlite`; a line naming neither is left as you wrote it, and it asks you to add `sqlite` to it). Medplum keeps running, untouched, until you remove it.

**Removing Medplum after the switch.** Once GA has run well on its own store, Medplum is unused: nothing writes to it after the switch, and its backup service skips every night. Its last backup is the newest folder in `./backups` holding `ga-postgres.dump`; rename it so nightly pruning (newest 7 dated folders) never removes it: `mv backups/<date_time> backups/medplum-final-<date_time>`. That folder is your way back. Then remove Medplum's services and DELETE their volumes: `p=$(docker compose config | sed -n '1s/^name: //p') && docker compose --profile medplum rm -sf postgres redis binary-perms medplum-server medplum-app ga-backup && docker volume rm "${p}_ga-postgres" "${p}_ga-binary"` in the install's folder (`p` is its project name: in a second person's copy its own, so the first install's volumes stay). GA's own store, `.ga/` and `./backups` are untouched. To go back: restore that folder's `ga-postgres.dump` and `ga-binary.tgz` as above (skip the `.ga` line: yours is newer), set `"store": "medplum"` in `.ga/config.json` and `COMPOSE_PROFILES=medplum` in `.env`, then `docker compose up -d`; records added since the switch are only in GA's own store.

GA's own store answers the FHIR requests GA and other FHIR clients make: read, search (with includes, chains, `_filter` and terminology modifiers), create, update, patch, delete, history, batches and transactions, GraphQL, terminology operations and `Patient/$everything`. It speaks JSON only. What it leaves out, and where it differs from Medplum on purpose (a transaction is all or nothing, Binaries are files without versions), is listed in [gannet's README](https://github.com/seouri/gannet#readme); each unsupported feature gives an error, never a wrong answer.

### Touchstone run (testing the store)

AEGIS Touchstone tests the store's FHIR server from the internet, so a run puts a throwaway store with synthetic data only (never your record) behind ngrok for as long as the script runs.

1. One time: create a free ngrok account, run `ngrok config add-authtoken <token>`, and claim the free static domain in the ngrok dashboard. Create a free AEGIS Touchstone account and register a test system: FHIR R4 (4.0.1) server, base `https://<your ngrok domain>/fhir/R4`, no security.
2. Each run: `TOUCHSTONE_NGROK_DOMAIN=<your ngrok domain> node scripts/touchstone.ts`. It starts an empty store with every R4 type in a new temp folder, and ngrok adds that run's access token to each request, so Touchstone needs none.
3. In Touchstone, run the FHIR4-0-1-Basic suite (Advanced needs a paid plan; not run) against that test system. When the run finishes, press Ctrl-C: ngrok and the store stop and the folder is deleted. Anyone who learns the address during a run can write synthetic data into that throwaway store.

## Admin app (Medplum only)

The FHIR server's admin app runs at http://localhost:3000. Log in as `admin@example.com` with the `adminPassword` from `.ga/config.json`: `ga setup` replaces the seeded default with a random password and stores it there (mode 0600). Re-running setup reuses it. **Back up `.ga/config.json`**: it holds the only copy of the admin password and client secret, and losing it locks you out of the admin account.

## GA's own project (Medplum only)

On Medplum, GA keeps your record in its own Medplum project, `Guardian Angel`. Its login (`ga-server-cli`) is an ordinary member limited by an access policy to health records: it cannot read logins, secrets or other projects. The admin account is only for the admin app; choose the `Guardian Angel` project there to see your record.

Installs set up before this change kept everything in Medplum's Super Admin project, where every login is a super admin; `ga setup` then stops with "run ga migrate". To move:

1. Back up first (above), and stop the services that write to GA: `docker compose stop ga-gateway ga-sync`. Then `ga migrate` re-imports from your original files (C-CDA, EHI and Apple Health folders, which must still be where you imported them from; PDF imports come from the copies GA stored) into the new project, copies the concept maps (agents' mappings and their review history) and the share and chat-app access logs, compares counts per record type and the vaccine result, and only then switches `.ga/config.json` (the old one is kept as `.ga/config.super-admin.json`). Share links keep working. On a mismatch it stops without switching; fix what it names and re-run (re-running is safe). Differences that come from the current importers (for example older duplicates now merged) can be accepted after reviewing the table: `ga migrate --accept` switches anyway, and `ga migrate --delete-old --accept` deletes the old copy despite them. A PDF whose results all merged into hospital records is not re-stored: import it again (`/ga-import <file>`) after switching.
2. Start them again (`docker compose up -d ga-gateway ga-sync`) and check GA.
3. `ga migrate --delete-old` deletes the old copy and the old login.

Hospital portal records are not migrated: `ga migrate` stops if there are any.
