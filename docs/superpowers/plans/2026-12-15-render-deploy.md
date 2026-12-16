# Deploy to Render Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A "Deploy to Render" button that runs a person's own GA in one container on their Render account, with a setup code for the first sign-up, a health page, and a passphrase-encrypted backup download that restores on any fresh GA.

**Architecture:** One image runs GA's store, daily sync and gateway (`deploy/render/start.sh`, from the spike) with `.ga` on the disk at `/data`. The gateway gains `/healthz`, a setup-code sign-up, and owner-only `/backup` and `/restore` pages. A new `src/backup/` module writes and reads the encrypted backup (Node `crypto`, no dependency) and stages a restore that the store applies at start.

**Tech Stack:** Node 26 (TypeScript run directly), node:sqlite, node:crypto (scrypt, AES-256-GCM), the gateway's existing passkey pages, vitest, Docker.

**Spec:** `docs/superpowers/specs/2026-12-15-render-deploy-design.md` (approved). Spike reference: branch `render-spike` (`git show render-spike:<path>`), results in `docs/superpowers/spikes/2026-12-15-render-one-container.md` (on that branch).

## Global Constraints

- No secret (setup code, enrollment token, passphrase, derived key) in any log line, URL, error message, or readable file.
- A restore never touches a record that is not empty (definition in Task 6); no `--force`.
- A backup file is unreadable without the passphrase; GA never stores the passphrase.
- No new npm dependency. No new resident process (512 MB: the spike's worst case peaked at 404 MiB).
- Computer installs keep working exactly as today (`docker compose`, nightly backup, `ga passkey link`); everything new is inert unless `GA_SETUP_CODE`, `GA_ONE_CONTAINER` or the new pages are used.
- Owner pages follow the existing ones: `isOwner` cookie, `signInPage` when signed out, nonce'd script with `scriptCsp`, every interpolated value through `esc`.
- Setup code and backup passphrase: at least 12 characters.
- Setup-code attempts: at most 10 an hour in total (all addresses together), plus the existing per-IP failure limit. Render does not document how it fills `X-Forwarded-For`, so `clientIp` stays as it is (Ruling in Task 3).
- Tests never touch the owner's `.ga/`, never run real `docker compose`, never take the import lock in the real `.ga/`.
- Commits: `git -c user.email=seouri@gmail.com commit`, no attribution lines.

## Review Focus

1. An interrupted download (browser closed mid-file): the temporary snapshot is removed and the last-download date is not recorded. Test in Task 7.
2. A restore upload cut off, or a crash mid-apply: nothing half-applied; an incomplete stage is deleted, a complete one finishes on the next start. Tests in Task 6.
3. A backup taken while sync or an import writes: the copy is consistent (snapshot first, stored files after, as `scripts/backup.sh`). Test in Task 5 (rows present in the snapshot have their binary files).
4. A restored GA at a new address: its own passkeys, chat-app logins and store token stay, so the owner still signs in and the services still reach the store. Test in Task 6.
5. A backup larger than 2 GB or a disk without room: refused before anything is written, with the reason. Test in Task 6 (`ga restore`) and Task 7 (`/restore`).

---

### Task 1: One-container image and blueprint

**Files:**
- Create: `deploy/render/Dockerfile`, `deploy/render/start.sh`, `.dockerignore`, `render.yaml` (start from `git show render-spike:<same path>`)
- Test: `tests/deploy-render.test.ts`

**Interfaces:**
- Produces: the image runs with `GA_DATA=/data` and exports `GA_ONE_CONTAINER=1` to its three processes (Task 7 and Task 8 read it).

Changes from the spike: `start.sh` no longer prints an enrollment link (the setup code replaces it, Task 3) and exports `GA_ONE_CONTAINER=1`; `render.yaml` adds `healthCheckPath: /healthz` and env `GA_SETUP_CODE` with `sync: false` (comment: "at least 12 characters; the first visit asks for it before saving a passkey"). Keep everything else the spike proved (allow-list `.dockerignore` including `relay`, writable-disk check, `/proc` watchdog, `trap`).

- [ ] **Step 1: Write the failing test** `tests/deploy-render.test.ts`:
  - `test('the image takes no record, backups or secrets')`: `.dockerignore`'s first rule is `*`; its `!` entries are exactly `['package.json', 'package-lock.json', 'src', 'config', 'vendor', 'scripts', 'deploy', 'relay']`.
  - `test('the blueprint asks for a setup code and a time zone and checks health')`: parse `render.yaml` with a small line reader (no YAML dependency): contains `healthCheckPath: /healthz`, `numInstances: 1`, `autoDeployTrigger: 'off'`, `key: GA_SETUP_CODE` followed by `sync: false`, `key: TZ` followed by `sync: false`, `mountPath: /data`.
  - `test('start.sh prints no enrollment link and marks one container')`: the file does not contain `passkey link`; it contains `GA_ONE_CONTAINER=1`.
- [ ] **Step 2: Run** `npx vitest run tests/deploy-render.test.ts` — Expected: FAIL (files missing).
- [ ] **Step 3: Create the four files** from the spike with the changes above.
- [ ] **Step 4: Run** the test — Expected: PASS. If Docker is available: `docker build -f deploy/render/Dockerfile -t ga-render-test .` and `docker run --rm --entrypoint sh ga-render-test -c 'test ! -e /ga/.ga && echo clean'` — Expected: `clean`. Remove the image after.
- [ ] **Step 5: Commit** `feat(deploy): one-container image and Render blueprint`.

### Task 2: Health page

**Files:**
- Modify: `src/gateway/server.ts` (`GatewayDeps`, `handle`, `serveGateway`)
- Test: `tests/gateway.test.ts`

**Interfaces:**
- Produces: `GatewayDeps.storeHealthy?: () => Promise<boolean>`; `GET /healthz`.

- [ ] **Step 1: Failing tests** in `tests/gateway.test.ts` (extend `start()` to pass `storeHealthy: async () => storeUp`, a test-level `let storeUp = true`):
  - `GET /healthz` → 200, body `ok`, content type text/plain.
  - with `storeUp = false` → 503, body `store not answering`.
  - with `start(null)` (no public URL) → still 200 (handled before the `!provider` 404).
  - `HEAD`/`POST /healthz` → 405.
- [ ] **Step 2: Run** `npx vitest run tests/gateway.test.ts -t healthz` — Expected: FAIL (404).
- [ ] **Step 3: Implement** the route before `if (!provider)`. Default `storeHealthy` in `serveGateway`: `fetch(new URL('healthz', storeUrl(loadConfig-or-env)), { signal: AbortSignal.timeout(2000) }).then((r) => r.ok, () => false)` (`storeUrl` from `src/config.ts`; on Medplum installs a missing store answers false, which is fine: Render is SQLite only). No other detail in the body.
- [ ] **Step 4: Run** the tests — Expected: PASS.
- [ ] **Step 5: Commit** `feat(gateway): /healthz for the host`.

### Task 3: First sign-up with a setup code

**Files:**
- Modify: `src/gateway/server.ts`, `src/gateway/pages.ts`
- Test: `tests/gateway.test.ts`

**Interfaces:**
- Consumes: `enrollLink(dir, publicUrl)` (src/gateway/passkey.ts) to mint the enrollment token.
- Produces: `GatewayDeps.setupCode?: string` (serveGateway passes `process.env.GA_SETUP_CODE`); routes `GET /` and `POST /setup`; pages `setupPage(nonce)`, `setupUnavailable()`.

Behaviour (spec "First sign-up with a setup code"):
- Active only when `setupCode` is set and `passkeys.json` is empty. Otherwise `GET /` is the existing 404 page and `POST /setup` is 404.
- `setupCode` shorter than 12 characters: `GET /` shows `setupUnavailable()` ("GA's setup code is too short. Set GA_SETUP_CODE to at least 12 characters in Render's settings, then restart."); `serveGateway` logs `GA_SETUP_CODE is too short (at least 12 characters)` once at start. Never the code.
- `POST /setup` body JSON `{ code }`: global limiter (`failLimiter`, 10 per hour, key `'setup'`) checked first → 429; compare with `timingSafeEqual` on SHA-256 digests; wrong → counts on the per-IP `fails` and the global limiter, reply 400 `{ done: 'That setup code is not right.' }`; right → `{ redirect: '/enroll/<token>' }` with the token from `enrollLink` (take the path part only; never echoed in logs).
- `noPasskey()` page, when `setupCode` is active, links to `/` instead of naming `ga passkey link`.

- [ ] **Step 1: Failing tests** (a `setupCode` option on `start()`):
  - code set, no passkey: `GET /` 200 contains `Setup code`; `POST /setup {code: right}` → 200 JSON `redirect` matching `^/enroll/[A-Za-z0-9_-]+$`, and `GET` of that path → 200 (the enroll page).
  - wrong code → 400 `That setup code is not right.`; the 11th attempt in an hour (any mix of IPs via `X-Forwarded-For`) → 429 even with the right code.
  - code `'short'` → `GET /` contains `too short`; `POST /setup {code:'short'}` → 404.
  - a passkey exists (write `passkeys.json` with one entry) → `GET /` 404, `POST /setup` 404.
  - no `setupCode` → `GET /` 404 (computer installs unchanged).
  - the right code never appears in any captured `console.log`/`console.error` output during the test.
- [ ] **Step 2: Run** `npx vitest run tests/gateway.test.ts -t setup` — Expected: FAIL.
- [ ] **Step 3: Implement** routes and pages (page: one field, a button, the nonce'd script posting JSON and following `redirect`, as `ceremony` does).
- [ ] **Step 4: Run** — Expected: PASS.
- [ ] **Step 5: Commit** `feat(gateway): first sign-up with a setup code`.

Ruling recorded for the reviewer: `clientIp` is unchanged because Render does not document its `X-Forwarded-For` behaviour; the global 10-an-hour limit protects the code whatever address Render reports. The real deploy checks the header (the guide's check, Task 9).

### Task 4: Encrypted backup format

**Files:**
- Create: `src/backup/format.ts`
- Test: `tests/backup-format.test.ts`

**Interfaces:**
- Produces:
  - `export class BackupError extends GaError {}` (messages are shown to the owner).
  - `export function encryptStream(passphrase: string, gaVersion: string): Transform`
  - `export function decryptStream(passphrase: string): Transform` — emits `'header'` with `{ format: number; gaVersion: string }` before data.
  - `export const BACKUP_FORMAT = 1`.

Format (spec: chunked AES-256-GCM under a scrypt key; values pinned here):
- Header: ASCII `GABACKUP`, u8 format (1), u8 log2(N)=15, u8 r=8, u8 p=1, 16-byte random salt, 8-byte random nonce prefix, u8 length + UTF-8 GA version (`package.json` version).
- Body: plaintext in 64 KiB chunks. Each chunk: u32 BE ciphertext length, 16-byte tag, ciphertext. Nonce (12 bytes): the header's 8-byte prefix + u32 BE chunk index. AAD: u32 BE index + u8 final flag (1 on the last chunk), and for chunk 0 also the whole header. The writer always ends with a final chunk (possibly empty).
- Reader errors (BackupError, exact texts): bad magic → `not a GA backup file`; format > 1 → `this backup was made by a newer GA: update GA first`; tag failure on chunk 0 → `wrong passphrase, or the file is damaged`; later tag failure → `the file is damaged`; end of input before a final chunk → `the file is incomplete`; bytes after the final chunk → `the file is damaged`.
- scrypt `maxmem` 64 MiB.

- [ ] **Step 1: Failing tests:** round trip of 0 bytes, 1 byte, 64 KiB exactly, 1 MiB + 7 bytes (random data) returns equal bytes and header `{ format: 1, gaVersion }`; wrong passphrase → `wrong passphrase, or the file is damaged`; one flipped byte in a middle chunk → `the file is damaged`; the file cut at the last chunk boundary → `the file is incomplete`; `GABACKUP` with format 2 → `update GA first`; random bytes → `not a GA backup file`; two encryptions of the same input differ (salt).
- [ ] **Step 2: Run** `npx vitest run tests/backup-format.test.ts` — Expected: FAIL (module missing).
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** — Expected: PASS.
- [ ] **Step 5: Commit** `feat(backup): passphrase-encrypted backup format`.

### Task 5: Backup contents

**Files:**
- Create: `src/backup/archive.ts`
- Test: `tests/backup-archive.test.ts`

**Interfaces:**
- Consumes: nothing from Task 4 (plain streams).
- Produces:
  - `export async function writeArchive(gaDir: string, out: Writable): Promise<void>`
  - `export async function readArchive(input: Readable, into: string): Promise<{ files: number }>`
  - `export const EXCLUDED: string[]` — `['gateway', 'tmp', 'notify', 'restore-stage', 'restore-old', 'store/token', 'store/ga.db', 'store/ga.db-wal', 'store/ga.db-shm', 'backup.json']` (relative to `.ga`; `notify` is the iMessage bridge of one computer; `backup.json` is this GA's last-download date).

Archive stream (own minimal format, no tar dependency): repeated entries `u32 BE path length, UTF-8 relative path, u64 BE size, bytes`, ending with a zero-length path. Order: `store/ga.db` first (from a snapshot), then `store/binary/**`, then every other file under `.ga` not in `EXCLUDED` (directories recursively, sorted). Snapshot: `node:sqlite` `VACUUM INTO` of `store/ga.db` into `tmp/backup-<random>.db` with `busy_timeout` 5000 (as `scripts/backup.sh`), removed in `finally` whatever happens. `readArchive` refuses absolute paths, `..` segments, and paths in `EXCLUDED` (`BackupError('the file is damaged')`), creating directories as needed.

- [ ] **Step 1: Failing tests** (a temp `.ga` with a real store from `tests/temp-store.ts` holding a Patient and one Binary, plus `config.json`, `smart/x.json`, `gateway/passkeys.json`, `store/token`, `notify/a`, `tmp/junk`):
  - round trip into a new dir gives `store/ga.db` (opens with node:sqlite, has the Patient), the binary file, `config.json`, `smart/x.json`; and none of `gateway/`, `store/token`, `notify/`, `tmp/`.
  - after `writeArchive`, `tmp/` holds no `backup-*.db`, including when `out` errors midway (a Writable that fails after 1 KiB) — Review Focus 1.
  - every Binary row in the snapshot has its file in the archive (write a Binary while the snapshot is taken: start `writeArchive`, create a Binary before it resolves) — Review Focus 3.
  - `readArchive` of an entry `../evil` or `/etc/x` or `gateway/passkeys.json` → `the file is damaged`.
- [ ] **Step 2: Run** `npx vitest run tests/backup-archive.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** — Expected: PASS.
- [ ] **Step 5: Commit** `feat(backup): backup contents`.

### Task 6: Restore: empty check, staging, apply at store start, `ga restore`

**Files:**
- Create: `src/backup/restore.ts`
- Modify: `src/store-serve.ts` (call `applyStagedRestore` before `runStore`), `src/cli.ts` (`ga restore <file>`, usage line)
- Test: `tests/backup-restore.test.ts`

**Interfaces:**
- Consumes: `decryptStream` (Task 4), `readArchive`, `EXCLUDED` (Task 5).
- Produces:
  - `export async function recordIsEmpty(client: MedplumClient, patientId: string): Promise<{ empty: true } | { empty: false; reason: string }>`
  - `export function roomFor(gaDir: string, bytes: number): boolean` — `statfsSync` free bytes ≥ 2 × `bytes`.
  - `export async function stageRestore(gaDir: string, input: Readable, passphrase: string): Promise<{ gaVersion: string }>`
  - `export function applyStagedRestore(gaDir: string): 'none' | 'applied' | 'discarded'`
  - `export const INSTALL_KEYS = ['store', 'storeUrl', 'baseUrl', 'clientId', 'clientSecret', 'projectId', 'adminPassword']` (every `GaConfig` key that describes this install's store or server; the others, `patientId` and `terminologyLookup`, come from the backup).

Rules (spec "Restore", Claude's calls):
- Empty: no `Endpoint`; and every type in `GA_STORE_TYPES` except `Patient`, `AuditEvent`, `ConceptMap`, `Endpoint` has `_summary=count` total 0; and `Patient` total is 1 and it is `patientId`. Reason names the first type found, e.g. `this GA already holds records (Observation): restore only into a new, empty GA`; an Endpoint → `this GA has a hospital connected: restore only into a new, empty GA`.
- Staging: into `<gaDir>/restore-stage/` (deleted first if present), decrypt → readArchive; only after the whole stream verified, write `READY` via write-temp-then-rename. Any error removes `restore-stage/` and rethrows.
- Apply (store process, before opening `ga.db`): no stage → `'none'`; stage without `READY` → delete it, `'discarded'`; with `READY`: for each top-level entry in the stage (and `store/ga.db`, `store/binary` individually), move the current one into `<gaDir>/restore-old/` unless already there, then move the staged one in; delete current `store/ga.db-wal`/`-shm`; merge `config.json` (backup's keys, then `INSTALL_KEYS` from the set-aside current config); remove `READY`, then `restore-old/` and `restore-stage/`. Every step is a rename or is repeatable, so a crash anywhere finishes on the next call (spec).
- `ga restore <file>`: the passphrase comes from `GA_BACKUP_PASSPHRASE` if set (scripts; never logged), else a prompt on the terminal that does not echo what is typed (`node:readline` with output muted); no terminal and no variable → refused with `set GA_BACKUP_PASSPHRASE or run in a terminal`. Checks `roomFor` (file size), `recordIsEmpty`, stages, prints `Restore staged. Restart GA's store to finish: docker compose restart ga-store` (or, when `GA_ONE_CONTAINER=1`, `restart this service`).

- [ ] **Step 1: Failing tests:**
  - `recordIsEmpty`: fresh store with only the self Patient and an AuditEvent → empty; plus an Observation → not empty naming Observation; plus an Endpoint → not empty with the hospital reason; plus a Basic → not empty.
  - stage + apply round trip: back up GA A (store with records, `smart/s.json`, `config.json` `{patientId: A, store: 'sqlite', storeUrl: 'http://a/'}`), restore into GA B (empty, its own `gateway/passkeys.json`, `store/token`, `config.json` `{patientId: B, store: 'sqlite', storeUrl: 'http://b/'}`): after `applyStagedRestore`, B's store holds A's records, `smart/s.json` is A's, `config.json` has `patientId: A` and `storeUrl: 'http://b/'`, and B's `gateway/passkeys.json` and `store/token` are unchanged — Review Focus 4.
  - wrong passphrase → throws, no `restore-stage/` left, B untouched.
  - stage without `READY` (simulate a cut upload) → apply returns `'discarded'`, B untouched — Review Focus 2.
  - crash mid-apply: run apply with a fault injected after the first move (an injectable `rename` in an internal `deps` parameter), then call apply again → `'applied'`, same end state as the clean run — Review Focus 2.
  - `roomFor(dir, Number.MAX_SAFE_INTEGER)` → false; `ga restore` with that → exits non-zero with `not enough free space` before reading the file — Review Focus 5.
  - `ga restore` into a non-empty GA → message from `recordIsEmpty`, nothing staged.
- [ ] **Step 2: Run** `npx vitest run tests/backup-restore.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement**; in `storeServe()` call `applyStagedRestore(dirname(storeServeOptions().file) + '/..')` (the `.ga` dir) and log only `restore applied` / `restore discarded (incomplete)`.
- [ ] **Step 4: Run** the new tests and `npx vitest run tests/store*.test.ts` — Expected: PASS.
- [ ] **Step 5: Commit** `feat(backup): restore into an empty GA`.

### Task 7: Owner pages `/backup` and `/restore`

**Files:**
- Modify: `src/gateway/server.ts`, `src/gateway/pages.ts`
- Test: `tests/gateway-backup.test.ts`

**Interfaces:**
- Consumes: `writeArchive` (Task 5), `encryptStream` (Task 4), `recordIsEmpty`, `roomFor`, `stageRestore` (Task 6).
- Produces: `GatewayDeps.backup?: { gaDir: string; empty: () => Promise<{ empty: true } | { empty: false; reason: string }>; restart: () => void; gaVersion: string }` (serveGateway wires it: `gaDir` = dirname of the config, `empty` via the store client and `recordIsEmpty`, `restart` = `process.exit(0)` when `GA_ONE_CONTAINER=1` else a no-op, `gaVersion` from package.json); `<gaDir>/backup.json` `{ lastDownload: ISO date }` (Task 8 reads it).

Behaviour:
- `GET /backup`: owner → `backupPage(nonce)` (what the file holds, "GA never keeps your passphrase. If you forget it, this file cannot be opened.", passphrase twice, a submit button); signed out → `signInPage(res, 'backup')`; `POST /backup/login` → `signIn(..., 'backup', '/backup')`.
- `POST /backup` (an HTML form post, `application/x-www-form-urlencoded`, fields `p1`, `p2`): owner required (403 otherwise); `Origin` header must equal the public URL's origin (403 otherwise); `p1 === p2` and ≥ 12 characters, else the page again with the reason. Streams `writeArchive → encryptStream` to the response with `Content-Type: application/octet-stream`, `Content-Disposition: attachment; filename="ga-backup-<YYYY-MM-DD>.gabackup"`, `Cache-Control: no-store`. Writes `backup.json` only after the response `finish`es; a closed connection (`close` before `finish`) destroys the pipeline (writeArchive's `finally` removes the snapshot) and records nothing.
- `GET /restore`: owner → `restorePage(nonce)` (file picker, passphrase, button; script POSTs the file as the body with header `X-GA-Passphrase`); signed out → sign-in as above.
- `POST /restore`: owner and `Origin` as above; then, in order: `empty()` false → 409 with its reason; `roomFor(gaDir, content-length)` false → 413 `not enough free space on GA's disk for this backup`; missing content-length → 411; then the body timeout is swapped for the idle timeout (as `upload`), `stageRestore(gaDir, req, passphrase)`; a `BackupError` → 400 with its message; success → 200 `{ done }` where done says `Restored. GA restarts now; sign in again in a minute.` (one container) or `Restore staged. Restart GA's store to finish: docker compose restart ga-store`, then `restart()` after the response finishes.
- Not limited by `MAX_UPLOAD`.

- [ ] **Step 1: Failing tests** (gateway harness with a temp `gaDir` holding a real store from `tests/temp-store.ts`, `passkeyOk` sign-in to get the owner cookie):
  - signed out `GET /backup` → the sign-in page; owner → 200 containing `cannot be opened`.
  - `POST /backup` without cookie → 403; with cookie but `Origin: https://evil.example` → 403; mismatched passphrases → 200 page containing `do not match`, no download.
  - owner download → 200 attachment; decrypting the body with the passphrase and `readArchive` gives the store; `backup.json` written.
  - client aborts after the first chunk → no `backup.json`, no `tmp/backup-*.db` (poll up to 2 s) — Review Focus 1.
  - `POST /restore` into a non-empty record → 409 with the reason; into an empty one with header `content-length: 9007199254740991` and no body → 413 `not enough free space` before any body is read — Review Focus 5.
  - wrong passphrase → 400 `wrong passphrase, or the file is damaged`, `restart` not called.
  - good restore into an empty GA → 200, `restore-stage/READY` exists, `restart` called once after the response.
- [ ] **Step 2: Run** `npx vitest run tests/gateway-backup.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** it and `npx vitest run tests/gateway.test.ts` — Expected: PASS.
- [ ] **Step 5: Commit** `feat(gateway): owner backup download and restore pages`.

### Task 8: Backup reminder

**Files:**
- Create: `src/backup/reminder.ts`
- Modify: `src/whats-new.ts` (`byTheWay`), `src/health.ts` (maintenance short view `byTheWay`), `src/tools/maintenance.ts` (`postpone` accepts topic `backup`), `src/mcp.ts` / `src/instructions.ts` tool descriptions (one clause each)
- Test: `tests/backup-reminder.test.ts`

**Interfaces:**
- Consumes: `<gaDir>/backup.json` (Task 7); `GA_ONE_CONTAINER` (Task 1).
- Produces: `export async function backupReminder(client: MedplumClient, patientId: string, gaDir: string, publicUrl: string | undefined, now: Date, env = process.env): Promise<{ line: string; topic: 'backup' } | undefined>`.

Rules: only when `env.GA_ONE_CONTAINER === '1'`; due when `backup.json` is missing or `lastDownload` is more than 30 days before `now`; held back for 14 days after a `postpone` not-now (or until its `until`) on topic `backup` (the same `Basic` reminder records `postpone` writes, code system `urn:ga-server:reminder`). Lines (exact): never → `By the way, you haven't saved a backup of your GA record outside Render yet. Want to download one now? <publicUrl>/backup`; older → `By the way, your last GA backup download was <N> days ago. Want to download a fresh one? <publicUrl>/backup`. In `whats_new` and `health_summary`, `byTheWay` is the maintenance one when present, else this. `postpone {topic: 'backup'}` accepts not-now and `until` only (dismiss and done refused: `backups can be postponed, not dismissed`).

- [ ] **Step 1: Failing tests:** no flag → undefined; flag and no `backup.json` → the "never" line with the URL; 31 days → `31 days ago`; 29 days → undefined; a not-now Basic 5 days ago → undefined, 15 days ago → line; `whatsNew` with no maintenance item and the flag set → `byTheWay.topic === 'backup'`; `postpone {topic:'backup', dismiss:true}` → refused with the text above.
- [ ] **Step 2: Run** `npx vitest run tests/backup-reminder.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** it plus `npx vitest run tests/whats-new*.test.ts tests/health*.test.ts tests/tools-maintenance*.test.ts` — Expected: PASS.
- [ ] **Step 5: Commit** `feat(backup): reminder to download a backup`.

### Task 9: Deploy guide, README button, agent notes

**Files:**
- Create: `docs/deploy-render.md`
- Modify: `README.md` (button), `AGENTS.md` (a short "Deploying to Render" paragraph and `/backup`, `/restore`, `ga restore`), `docs/operations.md` (restore section: `ga restore`, the empty rule)
- Test: none (docs); run the whole unit suite.

Guide contents (spec "Image and start"): what it costs (plan `0.5c-512mb` about $7/month and the disk $0.25/GB/month, "at the time of writing", 5 GB default, grows but never shrinks); the button; the two questions at deploy (setup code ≥ 12 characters, kept somewhere safe until the first sign-up; time zone); first visit (setup code, save a passkey, ideally in a synced password manager); a second passkey or a lost one: Render's web shell, `node src/cli.ts passkey link` with `GA_CONFIG=/data/config.json`; connecting chat apps (link to docs/chat-apps.md, the public address is Render's); hospitals via `hospital_connect`; updates (auto-deploy is off: Manual Deploy in Render); backups (Render's daily snapshots, 7 days, whole disk; plus `/backup`, the passphrase warning; the reminder); restore (a new deploy, sign up, then `/restore` before connecting anything); CLI-only commands in Render's shell (`GA_CONFIG=/data/config.json node src/cli.ts <command>`); a note that setup-code tries are limited to 10 an hour in total. Button markdown: `[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/seouri/ga-server)`. No hospital or personal names.

- [ ] **Step 1: Write the docs.**
- [ ] **Step 2: Run** `npm test` and `npx tsc --noEmit` — Expected: all pass, tsc clean.
- [ ] **Step 3: Commit** `docs: deploy to Render`.
