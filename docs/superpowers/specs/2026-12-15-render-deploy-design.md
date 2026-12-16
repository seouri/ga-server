# Deploy to Render: design

Status: approved decisions from the owner (2026-12-15); the rest marked as the builder's or Claude's call.
Spike: branch `render-spike`, `docs/superpowers/spikes/2026-12-15-render-one-container.md` (throwaway; this design keeps what it
proved and replaces what it left open).

## Why

The owner's goals: people run GA themselves, on their own computer or on a cloud provider of their choice, "like AWS, Google
Cloud, or app centric services", and "there is no central service that holds patient data, even temporarily". Plain cloud
machines already work (`./setup.sh` and `docker compose`). App-centric services do not: they have no `docker compose` and give
one container with one disk. Render is the first target: a "Deploy to Render" button driven by `render.yaml` in this repo, a
paid instance with a disk on the person's own Render account.

Success: a person with a Render account and no terminal clicks the button, enters a setup code and a time zone, opens GA's
address, saves a passkey, and uses GA from a chat app (connect hospitals, upload exports, ask questions), with a way to keep a
copy of their record outside Render and to restore it on any GA.

## Goals

1. One image, one container: GA's store, daily sync and gateway, the record on the disk at `/data` (as the spike).
2. `render.yaml` and a README button; a deploy guide `docs/deploy-render.md`.
3. First owner sign-up with a setup code chosen at deploy time (no secret in logs).
4. An owner-only backup download: one file, encrypted with a passphrase the owner types; a restore on any fresh GA.
5. A health page for the host.

## Non-goals

- Other providers (Railway, fly.io) now; the image and start script should not be Render-specific beyond `render.yaml` and the
  `RENDER_EXTERNAL_URL` fallback, so they can follow.
- Automatic off-site backups (to a bucket the person owns): considered, not chosen.
- Changing how computer installs run (`docker compose`, nightly backup, `ga passkey link`): they stay as they are.
- A web UI for CLI-only steps (`ga import <folder>`, `ga duplicates merge`); the guide points to Render's shell for those.

## Anti-goals (a failure even if it works)

- Any secret (setup code, enrollment link, passphrase, backup key) in a log, a URL, or on disk in readable form.
- A restore that can overwrite a record that already holds data.
- A backup file that can be read without the passphrase, or a passphrase GA keeps.
- Anything that sends the record, or the backup, anywhere but to the owner's own browser.

## Constraints (measured or documented)

- 512 MB: the spike's worst case (10-year Apple Health export imported through the gateway) peaked at 404 MiB of process memory
  with store, sync and gateway in one container. New work must not add a resident process.
- Render: a disk needs a paid plan and exactly one instance; daily disk snapshots kept 7 days, whole-disk restore, same account;
  `RENDER_EXTERNAL_URL` holds the public address; `PORT` names the port (8110); `sync: false` env vars are asked for at the
  first deploy; `autoDeployTrigger: 'off'`. Disk ownership for a non-root user is undocumented: the start script checks it and
  stops with a clear message (spike).
- Uploads: `MAX_UPLOAD` is 2 GB today (src/limits.ts); a backup of a large record can exceed it (the owner's own `.ga` is about
  525 MB). Restore uploads must take the backup's size (see Restore).
- Passkeys are bound to the web address (RP ID). A backup restored at another address cannot carry the old passkeys over.

## Approaches considered

Backups (owner chose B):
- A. Render's snapshots only: nothing to build; everything rests on one account and a 7-day window.
- B. Snapshots plus an owner-only download of an encrypted backup, with a reminder (chosen): no extra account, a copy outside
  Render; only as fresh as the last download.
- C. Nightly upload to a storage bucket the person owns: automatic, but a second account and keys at deploy, against one click.

Backup encryption (owner chose A):
- A. A passphrase the owner types at each download (chosen): opens anywhere; a forgotten passphrase loses that file.
- B. A key GA keeps: lives on the same disk, so it is lost with the account; rejected.
- C. Unencrypted archive: puts the whole record in Downloads folders and cloud sync; rejected.
- Passkey-derived key (WebAuthn PRF): asked about; rejected because a passkey works only at its original address, which is gone
  in the case the backup exists for.
- A GA-generated recovery key: offered; the owner chose a typed passphrase.

First sign-up (owner chose A):
- A. A setup code typed at deploy (Render asks for it), required by the first visit before a passkey can be saved (chosen).
- B. The spike's one-time link in Render's log: a secret in log history.

## Design

### Image and start (from the spike)

- `deploy/render/Dockerfile` (node:26.13.0-alpine, `npm ci --omit=dev`, runs as `node`), an allow-list `.dockerignore` that
  never admits `.ga` or `backups` (the spike's: package files, `src`, `config`, `vendor`, `scripts`, `deploy`, `relay`).
- `deploy/render/start.sh` as in the spike: writable-disk check, store, `ga setup` once, sync, gateway, a watchdog that exits when
  any of the three stops (busybox: poll `/proc/<pid>/stat`, gone or `Z` is stopped). It no longer prints an enrollment link.
  (A staged restore is applied by the store itself at start: Restore.)
- `render.yaml` at the repo root: `runtime: docker`, `dockerfilePath: ./deploy/render/Dockerfile`, `plan: 0.5c-512mb`,
  `numInstances: 1`, `autoDeployTrigger: 'off'`, `healthCheckPath: /healthz`, disk `ga-record` at `/data` (5 GB, can only grow),
  env `PORT=8110`, `TZ` (`sync: false`), `GA_SETUP_CODE` (`sync: false`).
- README: a "Deploy to Render" button; the guide explains the plan and disk cost (about $7 + $0.25/GB a month at the time of
  writing), the setup code, first sign-up, connecting chat apps, updating (manual deploy, since auto-deploy is off), backups,
  restore, and Render's shell for CLI-only commands.

### Health page

`GET /healthz` on the gateway: 200 `ok` when the gateway runs and the store answers its own `/healthz`; 503 otherwise. No
record data, no version or patient detail. Allowed signed-out.

### First sign-up with a setup code

- Applies only when `GA_SETUP_CODE` is set and no passkey exists. Computer installs (no code) keep `ga passkey link`.
- A signed-out visit to `/` (and the existing "No passkey yet" page) shows a form: setup code. A correct code (timing-safe
  compare against the env value; never stored, logged or echoed) leads to the existing passkey enrollment page (internally:
  an enrollment token minted for that response, valid briefly). A wrong code counts against the existing per-IP failure limit.
- Refused when shorter than 12 characters: the gateway logs "GA_SETUP_CODE is too short (at least 12 characters)" (not the
  code) and offers no sign-up until it is fixed in Render's settings.
- Once a passkey exists the code does nothing. Adding a passkey later (a second device, or after losing every passkey) stays
  `ga passkey link`, run in Render's web shell (owner's decision: no add-passkey page, no re-opening sign-up). The guide says so
  and recommends a passkey kept in a synced password manager (iCloud Keychain, Google Password Manager).
- Guessing limits behind Render's proxy (Claude's call): the plan first checks how Render fills `X-Forwarded-For` and makes
  `clientIp` (src/share/server.ts, which assumes one trusted hop for Funnel) take the client address Render reports. On top of the
  per-IP limit, setup-code attempts have a global limit (10 an hour), so rotating addresses gains nothing; a 12-character code is
  out of reach of guessing at that rate. The owner can always wait out the hour.

### Backup download

- An owner-only page `/backup` (signed-out: the existing passkey sign-in page). It says what the file holds, that GA never keeps
  the passphrase and a forgotten passphrase means the file cannot be opened, asks for a passphrase twice (at least 12
  characters), and starts the download.
- Contents: a consistent copy of the store (`VACUUM INTO`, as `scripts/backup.sh`), the stored files (`store/binary`), and the
  rest of `.ga` except this GA's own sign-in state: `gateway/` (passkeys, chat-app logins, OAuth keys, upload and import job
  folders) and temporary folders. Hospital connections (`smart/`), shares, settings and `config.json` are included.
- Format (Claude's call, to be reviewed in the plan): one file `ga-backup-<YYYY-MM-DD>.gabackup`: a small header (magic, format
  version, KDF name and parameters, salt) then the archive encrypted in chunks with AES-256-GCM under a key derived from the
  passphrase with scrypt (Node's built-in `crypto`, no new dependency); each chunk authenticated so a cut or altered file fails to
  open. Streamed: the container never holds the whole archive in memory, and the temporary snapshot on the disk is removed after
  the download, finished or not.
- Records the date of the last download (no passphrase, no key) in `.ga/`.
- Reminder: where GA's nightly backup does not run (the one-container image says so, e.g. an environment flag set by
  `start.sh`), `whats_new`'s `byTheWay` (and `health_summary`'s short view) mentions it when the last download is over 30 days
  old or there has never been one, with the `/backup` link; `postpone` "not now" holds it back like other items.

### Restore

- Only into a GA whose record is empty (Claude's call on the definition): no hospital source is connected (no Endpoint), and the
  store holds no resource other than the Patient `ga setup` made and GA's own bookkeeping that a fresh, signed-in, chat-connected
  GA writes by itself: AuditEvent (access log) and ConceptMap. Anything else, including a Basic (a reminder or follow-up the person
  wrote) or any clinical record, is refused with the reason; no `--force`. The restore discards the new GA's store, access log
  included.
- On Render (and any gateway with `GA_PUBLIC_URL`): an owner-only page `/restore` (needs this GA's own passkey, so the owner signs
  up on the new GA first). It takes the file and the passphrase, checks that the record is empty, decrypts and verifies the whole
  file into a staging folder on the disk, then restarts the container (the gateway exits; the watchdog stops the container; the
  host restarts it). A wrong passphrase or damaged file stops before anything is staged.
- Applying it (Claude's call, one path for Render and computer installs): `store-serve.ts` applies a complete stage at start,
  before it opens `ga.db`. The stage is written in full, then marked complete by an atomic rename of a marker file; the store moves
  the current `ga.db` (and `-wal`, `-shm`), `store/binary` and the replaced `.ga` files aside, moves the staged ones in, then
  removes the marker and the set-aside copy. A crash at any point is finished on the next start from the marker (the moves are
  renames on one disk). An incomplete stage (no marker) is deleted.
- Versions (Claude's call): the header carries the backup format version and the GA version that wrote it. A backup from a newer
  format than this GA reads is refused ("update GA first"). An older one restores as is, and the store opens it as it opens a
  record after any GA update.
- Space (Claude's call): `/restore` and `ga restore` require free space of at least twice the file's size before accepting it.
- The upload limit for `/restore` is the free-space rule above, not `MAX_UPLOAD`.
- On a computer: `ga restore <file>` asks for the passphrase, checks the record is empty, and stages the same way; it tells the
  person to restart GA's store (`docker compose restart ga-store`) to finish. Same format, same checks.
- What comes over: the record, stored files, hospital connections, shares, settings. What stays the new GA's own: its passkeys,
  chat-app logins and OAuth keys (they belong to its address), and its `GA_PUBLIC_URL`. Share links and hospital sign-ins that
  depend on the old address are named in the restore's result so the owner knows to renew them (builder to list which).
- `config.json` (Claude's call): keys that describe this install stay the new GA's (`store`, `storeUrl`, any address or port);
  every other key comes from the backup, including the self Patient id (the restored store holds that Patient) and settings such
  as `terminologyLookup`. `GA_PUBLIC_URL` is an environment variable, never in the backup.
- Hospital connections (Claude's call): `smart/` comes over unchanged. Refreshing a portal's tokens does not use the old address
  (Epic's per-install key signs a token request; Oracle's refresh token is the client's), and a new sign-in returns through the
  relay to the new address. After the restart GA runs one sync; a source that fails is named in the restore's result with its fix
  (`hospital_connect`), as `portalWarning` already does. Share links carry the old address: the result lists them as to renew.

## Left to the builder

- Encryption details within the stated scheme (chunk size, scrypt parameters within the 512 MB budget, header layout), with a
  test that a changed byte, a cut file and a wrong passphrase each fail.
- Page wording and layout (plain, like the existing confirm and upload pages; strict CSP with a nonce as those).
- Where the last-download date and the one-container flag live.
- Tests: the setup-code flow (short code, wrong code counted, used once a passkey exists), backup round trip (download then
  restore on an empty store gives the same records and files), restore refused on a non-empty record, the health page, and the
  image build excluding `.ga`.

## Open, owner's

- A real deploy on the owner's Render account (about $8.25 a month for the plan and a 5 GB disk) before the button is
  advertised: it settles disk ownership, the health check and the button itself.
- The button needs the repository readable by Render: public, or private and connected to the person's Render account.
