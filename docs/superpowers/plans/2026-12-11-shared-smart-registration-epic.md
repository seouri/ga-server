# Shared SMART registrations, part 1: verification and Epic — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A GA user connects an Epic hospital through an operator's shared registration and relay page, with no app registration of their own, while the owner's existing install and its connected hospitals keep syncing unchanged.

**Architecture:** An operator file (`config/operator.json` default, pinned copy in `.ga/smart/operator.json`) names a relay and a client ID per vendor and environment. `ga connect` runs the standard SMART flow as a public client through the relay (`state` carries the user's own callback), then on Epic registers a per-install key with the hospital (dynamic client registration) and later gets tokens with a signed JWT. Each source records which registration it uses; a source without one is the legacy own registration (`app.json`, `private_key_jwt`).

**Tech Stack:** Node 26 TypeScript (no build step), `openid-client`, `jose`, vitest; relay is a static HTML page plus a plain browser module (no build, no dependencies), like `src/ui/web/`.

**Spec:** `docs/superpowers/specs/2026-12-11-shared-smart-registration-design.md`

## Global Constraints

- No central service holds patient data, even temporarily: the relay stores nothing, sends nothing anywhere but the destination, loads nothing from elsewhere, no analytics.
- Scopes stay read-only.
- The owner's live install keeps working: sources connected through `.ga/smart/app.json` keep `private_key_jwt` and their tokens, untouched. Never touch `.ga/` of the live install in tests or spikes; never run tests against the real record.
- An install's chosen registration: pinned operator file if present; else `app.json` with a `clientId` (operator of one); else the shipped default `config/operator.json`.
- Tokens, refresh tokens and per-install private keys are stored only with `saveSecret` (AES-GCM, `.ga/smart/tokens/`). Never in an error message, log or test snapshot.
- No PHI anywhere; spikes use Epic's sandbox test patients only.
- Keep hospital and personal names, the ngrok domain and the org name out of docs and commits. No attribution lines in commits. Don't push unless the owner asks.
- Steps marked **Owner** need the owner (accounts, passkeys, public hosting); stop and ask, never do them yourself.

## Review Focus

1. A relay forward with a tampered `state` (destination not http(s), `javascript:`, data:, missing dot, non-base64) must show an error and never navigate. → Task 4 tests.
2. `ga connect` on the owner's install (has `app.json`, no pinned operator) must still use the own registration and `private_key_jwt`. → Task 6 test.
3. A source connected through dynamic registration whose JWT-bearer grant fails with `invalid_client` / `invalid_grant` must surface `invalid_grant` (so status says "sign in again"), never loop or delete the key. → Task 5 test.
4. `ga operator update` with a changed relay must not apply without `--yes`, and must name the relay change on its own line. → Task 3 test.
5. Two concurrent token requests for one dynamic source must not both sign fresh assertions racing a single-use `jti`: reuse `withLock`. → Task 5 test.

---

### Task 1 (Owner): register the default operator's Epic app

**Files:** none.

- [ ] **Step 1: Owner registers a new app at fhir.epic.com.** Values: Application Audience **Patients**; Automatic Client Distribution **USCDI v3**; Incoming APIs: the same read-only R4 list as `docs/epic-setup.md`; **Can Register Dynamic Clients: on**; **Is Confidential Client: off**; Endpoint URIs: `http://localhost:8765/callback` (sandbox spike) and the planned relay URL (Task 8; e.g. `https://<owner>.github.io/ga-server/relay/`). If Epic's form refuses a combination (e.g. DCR requires a JWK Set URL or confidential on), record exactly what it required.
- [ ] **Step 2: Owner gives the Client ID and Non-Production Client ID.** Expected: two IDs; both are public values (they will be in `config/operator.json`).

### Task 2: Epic sandbox spike (dynamic registration)

**Files:**
- Create: `docs/superpowers/spikes/2026-12-11-epic-dcr.md`
- Scratch only (not committed): a script in the session scratchpad.

- [ ] **Step 1: Run the flow against Epic's sandbox** with the Non-Production Client ID, a sandbox test patient, PKCE, public client, `redirect_uri` `http://localhost:8765/callback`. Then: read `registration_endpoint` from the sandbox `.well-known/smart-configuration`; generate an RS384 key; POST `{ software_id: <parent client id>, jwks: { keys: [<public jwk>] } }` with the access token as Bearer; then request a token with `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer` and an assertion signed by the new key (`iss` = `sub` = the returned client id, `aud` = token endpoint, `jti`, `exp` ≤ 5 min).
Expected: a registration response with a `client_id`, and a token response with an `access_token` and `patient`.
- [ ] **Step 2: Write the spike note.** Record: whether a refresh token was issued to the public client; the exact registration request and response fields; the jwt-bearer grant's required parameters (`client_id`? `scope`?) and response fields (is `patient` present?); access token lifetime; any documented lifetime of the dynamic client; what Epic's form required in Task 1; whether production accepts the relay URL.
- [ ] **Step 3: Gate.** If any finding contradicts Tasks 5–6 (no `registration_endpoint`, a different grant, no `patient` on the jwt-bearer response with no way to keep it from the first token, confidential parent required), stop and bring it to the owner before Task 5. Otherwise record `Spike: consistent with plan` in the ledger.
- [ ] **Step 4: Commit** `docs(spike): Epic dynamic client registration in the sandbox`.

### Task 3: Operator file and `ga operator`

**Files:**
- Create: `src/smart/operator.ts`, `config/operator.json`, `tests/smart-operator.test.ts`
- Modify: `src/smart/cli.ts` (new `operator` command, usage), `src/cli.ts` usage line

**Interfaces:**
- Produces:
  - `type Vendor = 'epic'` (string union, widened by later plans); `type Environment = 'sandbox' | 'production'`
  - `type Registration = { vendor: Vendor; environment: Environment; clientId: string; dynamicRegistration?: boolean; scopes?: string }`
  - `type Operator = { name: string; relay: string; registrations: Registration[]; from?: string }` (`from`: where the pinned copy came from)
  - `parseOperator(json: unknown): Operator` — throws `GaError` naming the first bad field; `relay` must be `https://` (or loopback http for tests); `clientId` non-empty; no duplicate vendor+environment.
  - `chosenRegistration(dir: string, vendor: Vendor, env: Environment): { kind: 'operator'; operator: Operator; registration: Registration } | { kind: 'own'; clientId: string; redirectUri?: string } | undefined` — the rule in Global Constraints.
  - `useOperator(dir: string, from: string): Promise<Operator>` (path or https URL; validates; pins to `operator.json` in `dir` with `from`)
  - `operatorChanges(a: Operator, b: Operator): string[]` (one line per change; a relay change is its own line starting `relay:`)
- CLI: `ga operator show | use <path|url|default> | update [--yes] | check [<path|url>]`. `check`: schema and relay reachable (GET returns 200); per-vendor client checks print `not checked` in this plan.

- [ ] **Step 1: Write failing tests** in `tests/smart-operator.test.ts`:
  - `parseOperator` rejects: missing relay; `relay: "http://example.org/"`; empty clientId; duplicate `epic`/`production`. Accepts the shipped `config/operator.json`.
  - `chosenRegistration`: (a) temp dir with only `app.json {clientId:"own"}` → `{kind:'own', clientId:'own'}`; (b) pinned operator present → `kind:'operator'` even with `app.json`; (c) neither → shipped default; (d) operator without that vendor+env → `undefined`.
  - `operatorChanges` with only `relay` changed → `['relay: https://a.example/ → https://b.example/']`.
  - `ga operator update` without `--yes` and a changed relay leaves the pinned file unchanged and prints the `relay:` line (drive through the CLI function with a local file `from`).
- [ ] **Step 2: Run** `npx vitest run tests/smart-operator.test.ts` — Expected: FAIL (module missing).
- [ ] **Step 3: Implement** `src/smart/operator.ts`, CLI wiring, and `config/operator.json` with the owner's name, the planned relay URL and the two client IDs from Task 1 (`dynamicRegistration: true`, no `scopes`: GA's `SCOPE` is Epic's default).
- [ ] **Step 4: Run** the test file, then `npm test` and `npm run typecheck` — Expected: PASS.
- [ ] **Step 5: Commit** `feat(smart): operator files: a relay and client IDs per vendor; ga operator`.

### Task 4: Relay page

**Files:**
- Create: `relay/index.html`, `relay/relay.js`, `tests/relay.test.ts`

**Interfaces:**
- Produces (`relay/relay.js`, ES module, browser and Node): 
  - `encodeState(random: string, destination: string): string` → `<random>.<base64url(destination)>`
  - `destinationOf(state: string): string | null` — `null` unless the decoded value is an `http:` URL on `127.0.0.1`/`localhost` or an `https:` URL, path ending `/callback`, no fragment.
  - `forwardUrl(destination: string, search: string): string` — the destination with the received query (code, state, or error fields) replaced in full.
- Page behaviour: read `location.search`; `destinationOf(state)`; null → show "This sign-in link is not valid" and stop. Else show the full destination prominently and buttons **Send** and **Always send to this address** (stores the destination in `localStorage` key `ga-relay-trusted`, a JSON array); a trusted destination forwards with `location.replace` without asking. Optional `allow.json` beside the page (`{ "patterns": ["https://*.example.org/callback"] }`): if present, a destination matching none is refused. No other network request; a CSP meta tag `default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'`.

- [ ] **Step 1: Write failing tests** in `tests/relay.test.ts`: `encodeState`/`destinationOf` round trip for `http://127.0.0.1:8765/callback` and `https://ga.example.net/callback`; `destinationOf` returns null for: `javascript:alert(1)`, `data:text/html,x`, `http://evil.example/callback`, `https://x.example/other`, `https://x.example/callback#f`, a state with no dot, invalid base64; `forwardUrl('https://ga.example.net/callback', '?code=c&state=s')` → `https://ga.example.net/callback?code=c&state=s`; error query (`?error=access_denied&state=s`) forwarded unchanged.
- [ ] **Step 2: Run** `npx vitest run tests/relay.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement** `relay/relay.js` and `relay/index.html`.
- [ ] **Step 4: Run** the test file and `npm test` — Expected: PASS. Open `relay/index.html?state=<encoded>&code=x` from a local static server in a browser and check the prompt shows the destination and Send navigates.
- [ ] **Step 5: Commit** `feat(relay): static sign-in relay page; confirms the destination before forwarding`.

### Task 5: Public and dynamically registered clients in the SMART auth code

**Files:**
- Modify: `src/smart/auth.ts`, `src/smart/store.ts` (`SourceRec`), `src/smart/sync.ts:200-205`, `tests/smart/mock-server.ts`
- Test: `tests/smart-auth.test.ts` (new describe blocks)

**Interfaces:**
- Consumes: `encodeState` from `relay/relay.js` (Task 4); `Registration` (Task 3).
- Produces:
  - `SourceRec.registration?: { kind: 'public' | 'dynamic'; clientId: string; operator: string }` — absent = legacy own registration (`app.json`, `private_key_jwt`). For `dynamic`, `clientId` is the hospital-issued client id; the per-install private JWK is secret `dcr-<source key>`.
  - `type Client = { kind: 'own'; clientId: string } | { kind: 'operator'; clientId: string; operator: string; dynamicRegistration: boolean }`
  - `connect(dir, fhirBase, client: Client, open, opts: { name?; port?; relay?: string })` — with `relay`, `redirect_uri` = relay and `state` = `encodeState(random, 'http://127.0.0.1:<port>/callback')`.
  - `startLogin(dir, fhirBase, client: Client, redirectUri: string, name?, destination?: string)` — with `destination`, state is `encodeState(random, destination)` and `redirectUri` is the relay. `Pending` stores `client` instead of `clientId`.
  - `accessToken(dir: string, src: SourceRec): Promise<string>` — resolves the client from `src.registration`, else `readApp(dir).clientId` (`no_client_id` if none).
- Behaviour: `kind: 'operator'` uses `oidc.None()` client auth. After the code exchange, when `dynamicRegistration` and the server's smart-configuration has `registration_endpoint`: generate an RS384 key, register as in Task 2, save `dcr-<key>`, record `registration: {kind:'dynamic', ...}`; registration failing → keep the public client with its refresh token if any (`kind:'public'`), and `connect`/`finishLogin` return `{ ...source, warning: 'dynamic registration failed: <OAuth error code>' }` (`SourceRec.warning?: string`, not persisted) for the caller to print. Refresh: `public` → `refresh_token` grant without client auth; `dynamic` → jwt-bearer grant inside `withLock`; `invalid_client`/`invalid_grant` → `GaError('invalid_grant')`, key kept.

- [ ] **Step 1: Extend the mock** (`tests/smart/mock-server.ts`): `MockOpts.publicClient?: boolean` (token endpoint accepts `client_id` with no assertion), `MockOpts.dcr?: boolean` (smart-configuration lists `registration_endpoint`; POST `/oauth2/register` with Bearer returns `{client_id: 'dyn-1'}` and stores the jwks; token endpoint accepts `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer` with an assertion verified against that jwks, `iss`=`sub`=`dyn-1`, rejects a reused `jti`), plus `stats.registrations`, `stats.jwtBearer`. Match field names to Task 2's spike note.
- [ ] **Step 2: Write failing tests:**
  - public client through a relay: `connect(..., {kind:'operator', clientId:'pub', operator:'test', dynamicRegistration:false}, browser, {relay: <a test relay URL served by the mock that 302s to destinationOf(state)>, port: 0})` → source saved with `registration.kind === 'public'`; the authorize request's `redirect_uri` is the relay; `accessToken` after expiry uses the refresh token without an assertion.
  - dynamic: with `dcr: true` → `registration.kind === 'dynamic'`, `clientId === 'dyn-1'`, secret `dcr-<key>` exists; after expiry `accessToken` returns a new token and `stats.jwtBearer === 1`; two concurrent `accessToken` calls → `stats.jwtBearer === 1` and no `jti` reuse.
  - dynamic with the mock rejecting jwt-bearer (`invalid_client`) → rejects with `invalid_grant`; `dcr-<key>` still exists.
  - legacy: a source without `registration` and `app.json {clientId}` refreshes with `private_key_jwt` exactly as before (existing tests keep passing unchanged apart from the `connect` signature).
  - `startLogin` with `destination` → pending holds `client`; `finishLogin` completes through the same relay.
- [ ] **Step 3: Run** `npx vitest run tests/smart-auth.test.ts` — Expected: the new tests FAIL.
- [ ] **Step 4: Implement** in `src/smart/auth.ts`; update `sync.ts` to `accessToken(dir, src)`; update every `connect`/`startLogin` caller to pass a `Client` (`{kind:'own', clientId}` where they pass a string today).
- [ ] **Step 5: Run** `npm test` and `npm run typecheck` — Expected: PASS.
- [ ] **Step 6: Commit** `feat(smart): public clients through a relay, and Epic dynamic client registration per install`.

### Task 6: Connect through the chosen registration (CLI and chat)

**Files:**
- Rename: `config/epic-endpoints.json` → `config/endpoints.json` (entries gain `"vendor": "epic"`); `scripts/epic-endpoints.ts` writes the new file and field
- Modify: `src/smart/orgs.ts` (`Org` gains `vendor`), `src/smart/cli.ts` (connect), `src/tools/hospitals.ts` (`hospital_connect`), `src/smart/actions.ts` if it passes a client id
- Test: `tests/smart-orgs.test.ts`, `tests/smart-cli-connect.test.ts`, hospital tool test if present

**Interfaces:**
- Consumes: `chosenRegistration` (Task 3), `Client`, `connect`, `startLogin` (Task 5).
- Produces: `vendorOf(fhirBase: string, org?: Org): Promise<Vendor | undefined>` in `src/smart/orgs.ts` — the directory entry's vendor, else `GET <base>/metadata` `software.name` containing `Epic` (case-insensitive) → `'epic'`; `environmentOf(fhirBase): Environment` — host `fhir.epic.com` → `'sandbox'`, else `'production'`.
- CLI rules: `--client-id` (and `--redirect-uri`) keep today's own-registration path exactly. Without them: `chosenRegistration`; `own` → today's path; `operator` → laptop: `connect` with `relay`; with `GA_PUBLIC_URL` set and the gateway running, `startLogin` with destination `<GA_PUBLIC_URL>/callback` (same choice rule as today's `redirectUri`); `undefined` → `GaError('<operator name> has no registration for <vendor> (<environment>): register your own app (docs/epic-setup.md) and run ga connect <address> --client-id <id>')`. Chat `hospital_connect`: same rule, destination `<GA_PUBLIC_URL>/callback`; the own-registration branch keeps today's check.

- [ ] **Step 1: Write failing tests:** `vendorOf` from a directory entry and from a mock `/metadata` with `software.name: "Epic"`; `environmentOf('https://fhir.epic.com/interconnect-fhir-oauth/api/FHIR/R4') === 'sandbox'`; CLI connect in a temp `.ga/smart` with only `app.json` uses `kind:'own'` (Review Focus 2); with a pinned test operator uses the relay; with an operator lacking the vendor prints the error above; `hospital_connect` with a pinned operator returns a URL whose `redirect_uri` is the relay and whose `state` decodes to `<GA_PUBLIC_URL>/callback`.
- [ ] **Step 2: Run** the test files — Expected: FAIL.
- [ ] **Step 3: Implement**; rename the endpoints file (`git mv`) and update `scripts/epic-endpoints.ts`.
- [ ] **Step 4: Run** `npm test` and `npm run typecheck` — Expected: PASS.
- [ ] **Step 5: Commit** `feat(smart): ga connect and hospital_connect use the install's operator; directory entries name their vendor`.

### Task 7: Docs

**Files:**
- Create: `docs/operators.md`
- Modify: `docs/hospital-portals.md`, `docs/epic-setup.md`, `docs/chat-apps.md`, `AGENTS.md` (Hospital portals section, Chat apps "Connecting a hospital"), `README.md` if it mentions registering
- Test: `tests/instructions.test.ts`

- [ ] **Step 1: Write** `docs/operators.md`: what an operator is; register with Epic (Task 1's field values, DCR on, public); deploy `relay/` to a static host (GitHub Pages via Actions; any static host); optional `allow.json`; write and publish the operator file; `ga operator check`; that the relay's host logs may hold one-time codes and why that is harmless; the forwarding-abuse risk and the confirm step.
- [ ] **Step 2: Update** `hospital-portals.md` so the default path is `ga connect "<hospital>"` with no registration, and move own registration to an "Optional: your own app registration" section pointing to `epic-setup.md` (which gains a first line saying it is optional). Update AGENTS.md and chat-apps.md to match (chat connect needs `GA_PUBLIC_URL`, no client id).
- [ ] **Step 3: Run** `npx vitest run tests/instructions.test.ts` and `npm test` — Expected: PASS (update the instruction test's expectations only where they quote changed text).
- [ ] **Step 4: Commit** `docs: connecting hospitals needs no app registration; operators.md`.

### Task 8 (Owner + end to end): deploy the relay and test in Epic's sandbox

**Files:**
- Create: `.github/workflows/relay-pages.yml` (deploys `relay/` to GitHub Pages on push to main when `relay/**` changes)

- [ ] **Step 1: Write** the workflow. **Owner:** approves enabling GitHub Pages for the repo (Settings → Pages → GitHub Actions) and the push. Expected: the relay URL in `config/operator.json` serves `relay/index.html`.
- [ ] **Step 2: End to end on a throwaway install** (scratchpad copy, own compose project and ports, `GA_STORE=sqlite`, never the live `.ga/`): `ga operator use default`, `ga connect https://fhir.epic.com/interconnect-fhir-oauth/api/FHIR/R4`, **Owner** signs in with an Epic sandbox test patient and presses Send on the relay. Expected: dry run prints counts; `.ga/smart/sources.json` in the throwaway shows `registration.kind: "dynamic"`; after setting the token's `expires_at` in the past (test helper), `ga sync` succeeds through the jwt-bearer grant.
- [ ] **Step 3: Confirm the live install is untouched:** `git status` clean of `.ga/`; the owner's `ga status` still shows each source's last success advancing on the next daily sync.
- [ ] **Step 4: Delete** the throwaway install; record results in the spike note; commit `docs(spike): end-to-end connect through the relay in Epic's sandbox`.
