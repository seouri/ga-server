# Oracle Health Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A person connects an Oracle Health (Millennium) hospital with `ga connect <name or address>` through the shipped operator, with no app registration of their own, and GA keeps syncing with the refresh token.

**Architecture:** The Epic work left the seams vendor-neutral: a public client with a refresh token already works (`accessToken`'s refresh branch, `toTokens` keeping the patient). This plan adds the `oracle` vendor (detection, environment), binds a person's own `app.json` to its vendor, requests only the scopes a server advertises, adds Oracle's published endpoints to the directory, and ships the sandbox registration.

**Tech Stack:** TypeScript on Node (no build step), vitest, `openid-client`.

**Spec:** docs/superpowers/specs/2026-12-11-shared-smart-registration-design.md (delivery step 3). Findings: docs/superpowers/spikes/2026-12-12-oracle-health.md.

## Global Constraints

- No PHI, hospital names from the owner's own care, or personal names in code, fixtures, docs or commits. Tests never touch the live `.ga/` or the real patient.
- Hospital scopes are read-only.
- Oracle sandbox: FHIR base `https://fhir-myrecord.cerner.com/r4/ec2458f2-1e24-41c8-b71b-0e701af7583d`; operator client ID `1d773079-e620-4250-adba-93df4ba99bbb` (public, offline, redirect = the operator's relay `https://seouri.github.io/ga-server/relay/`).
- Oracle endpoint list: `https://raw.githubusercontent.com/oracle-samples/ignite-endpoints/main/oracle_health_fhir_endpoints/millennium_patient_r4_endpoints.json` (a Bundle of Endpoint and Organization pairs, every address on host `fhir-myrecord.cerner.com`).
- Oracle `/metadata`: `publisher` "Oracle Health", no `software` element.
- Owner decision 2026-12-14: build now; the consent screen says "Unknown Application" until the owner verifies a domain in Code Console. Docs say so.
- Ruling: the operator file gets the Oracle **sandbox** registration only. The production entry is added after the owner signs in at one real Oracle tenant (spike open item 4); until then `ga connect` to an Oracle production hospital says the operator has no registration, as for any unregistered vendor.

## Review Focus

1. The owner's install has an Epic `app.json`: connecting an Oracle hospital must use the operator's Oracle registration, never the Epic client ID (Task 2 test).
2. Two Oracle hospitals on one install share a host: they must get two source keys and two sources (Task 4 test, through `keyFor`).
3. A server that advertises no `patient/` scopes (Epic) must still get GA's full scope list (Task 3 test).
4. A refresh reply without `patient` keeps the saved patient (Task 3 test against the mock server).
5. An Oracle list that times out (the sandbox's Condition search returned 504) is skipped and the other types still sync (Task 6, end to end).

---

### Task 1: The `oracle` vendor

**Files:**
- Modify: `src/smart/operator.ts` (`Vendor`, `VENDORS`)
- Modify: `src/smart/orgs.ts` (`vendorOf`, `environmentOf`)
- Test: `tests/smart-orgs.test.ts`, `tests/smart-operator.test.ts`

**Interfaces:**
- Produces: `type Vendor = 'epic' | 'oracle'`; `vendorOf(fhirBase, org?)` returns `'oracle'` for host `fhir-myrecord.cerner.com` without a request, and for `/metadata` `publisher` matching `/oracle health|cerner/i`; `environmentOf(fhirBase)` returns `'sandbox'` for `fhir.epic.com` and for the Oracle sandbox tenant base (compare with `sameBase`), else `'production'`.

- [ ] **Step 1: Failing tests.** In `tests/smart-orgs.test.ts` `describe('vendorOf, environmentOf')`: `vendorOf('https://fhir-myrecord.cerner.com/r4/abc/')` is `'oracle'` with `fetch` stubbed to throw (no request); a stubbed `/metadata` `{ resourceType: 'CapabilityStatement', publisher: 'Oracle Health' }` gives `'oracle'`; `environmentOf` of the sandbox base (with and without trailing slash) is `'sandbox'`, of `https://fhir-myrecord.cerner.com/r4/abc` is `'production'`. In `tests/smart-operator.test.ts`: `parseOperator` accepts a registration with `vendor: 'oracle'` and still rejects `vendor: 'cerner'`.
- [ ] **Step 2:** `npx vitest run tests/smart-orgs.test.ts tests/smart-operator.test.ts` → the new cases FAIL.
- [ ] **Step 3:** Implement. The Oracle sandbox base is a named constant in `orgs.ts`.
- [ ] **Step 4:** Same command → PASS.
- [ ] **Step 5:** Commit `feat(smart): oracle vendor detection and sandbox environment`.

### Task 2: A person's own app belongs to its vendor

**Files:**
- Modify: `src/smart/store.ts` (app type: optional `vendor`), `src/smart/operator.ts` (`chosenRegistration`), `src/smart/orgs.ts` (`clientFor`)
- Test: `tests/smart-orgs.test.ts`

**Interfaces:**
- Consumes: Task 1's `vendorOf`, `Vendor`.
- Produces: `app.json` may carry `"vendor"`; absent means `'epic'` (every own registration so far is Epic). `chosenRegistration(dir, vendor, env)` returns `kind: 'own'` only when `(app.vendor ?? 'epic') === vendor`; otherwise it falls through to the pinned or shipped operator.

- [ ] **Step 1: Failing tests.** (a) `app.json` `{ clientId: 'own-epic' }`, no pinned operator, a shipped operator with an `oracle/sandbox` registration: `clientFor(dir, <Oracle sandbox base>)` returns `{ client: { kind: 'operator', clientId: <that registration's id>, dynamicRegistration: false }, relay }`. (b) Replace the test "own registration and no pinned operator: returned before any network request" with: for a base listed in the directory as Epic, the own client comes back with `fetch` stubbed to throw (the directory, not the network, names the vendor). (c) `app.json` `{ clientId: 'own-oracle', vendor: 'oracle' }` connecting the Oracle sandbox returns `kind: 'own'`.
- [ ] **Step 2:** `npx vitest run tests/smart-orgs.test.ts` → (a) and (c) FAIL.
- [ ] **Step 3:** Implement: `clientFor` drops its early own return; it resolves the vendor first (directory, else `/metadata`), then asks `chosenRegistration`. An unknown vendor with an own `app.json` and no pinned operator keeps today's behaviour (own), so an own registration at a vendor GA cannot name still works.
- [ ] **Step 4:** `npm test` → all PASS.
- [ ] **Step 5:** Commit `fix(smart): a person's own app.json applies to its own vendor only`.

### Task 3: Request only the scopes a server advertises

**Files:**
- Modify: `src/smart/auth.ts` (`authUrl`, new `scopeFor`)
- Modify: `tests/smart/mock-server.ts` (option `scopesSupported?: string[]`, option to omit `patient` from refresh replies)
- Test: `tests/smart-auth.test.ts`

**Interfaces:**
- Produces: `export function scopeFor(smart: { scopes_supported?: unknown }): string`: GA's `SCOPE`, minus each `patient/<Type>.read` absent from `scopes_supported`, but only when `scopes_supported` holds at least one `patient/` scope (Epic advertises none and gets the full list). `offline_access` and `launch/patient` are always kept.

- [ ] **Step 1: Failing tests.** `scopeFor({ scopes_supported: ['fhirUser', 'launch', 'openid'] })` equals `SCOPE`; `scopeFor({ scopes_supported: ['patient/Observation.read', 'patient/Patient.read'] })` equals `'offline_access launch/patient patient/Observation.read patient/Patient.read'`; `scopeFor({})` equals `SCOPE`. Against the mock server with `scopesSupported` lacking `patient/Location.read`: the authorize URL's `scope` has no `patient/Location.read`. Against the mock server whose refresh reply omits `patient`: after expiry, `accessToken` returns the new token and the saved tokens keep the first patient.
- [ ] **Step 2:** `npx vitest run tests/smart-auth.test.ts` → the scope cases FAIL (the patient case may already pass: keep it as the pin).
- [ ] **Step 3:** Implement; `authUrl` takes the `smart` metadata `discover` already returns.
- [ ] **Step 4:** `npm test` → all PASS.
- [ ] **Step 5:** Commit `feat(smart): request only the patient scopes a server advertises`.

### Task 4: Oracle hospitals in the directory

**Files:**
- Create: `scripts/endpoints.ts` (replaces `scripts/epic-endpoints.ts`, deleted)
- Modify: `config/endpoints.json` (regenerated), `src/smart/orgs.ts` (messages), comments that name `epic-endpoints.ts`
- Test: `tests/smart-orgs.test.ts`, `tests/smart-auth.test.ts` (`keyFor`)

**Interfaces:**
- Produces: `config/endpoints.json` = `{ sources: string[], fetched: 'YYYY-MM-DD', organizations: Org[] }` with Epic and Oracle entries; Oracle `fhirBase` has its trailing slash trimmed. `resolveFhirBase` messages say "organization" without "Epic": `no organization matches "<arg>": try another part of its name, or give its FHIR address` and `<n> organizations match "<arg>"; ...`.

- [ ] **Step 1: Failing tests.** `findOrgs` over a list holding one Epic and one Oracle entry finds the Oracle one by name and returns `vendor: 'oracle'`; the no-match message has no "Epic"; `keyFor` of two different `fhir-myrecord.cerner.com/r4/<tenant>` bases, the first already saved, returns two different keys; `loadOrgs()` holds at least 500 entries of each vendor.
- [ ] **Step 2:** `npx vitest run tests/smart-orgs.test.ts tests/smart-auth.test.ts` → FAIL.
- [ ] **Step 3:** Write `scripts/endpoints.ts`: the Epic part as `epic-endpoints.ts` does it today (same dedupe and sort rules), plus Oracle from the Global Constraints URL (Organization `name`, `address[0].state`, `endpoint` → Endpoint `address`); refuse to write when either vendor yields fewer than 500. Run `node scripts/endpoints.ts`.
- [ ] **Step 4:** `npm test` → all PASS.
- [ ] **Step 5:** Commit `feat(smart): Oracle Health hospitals in the directory`.

### Task 5: Ship the Oracle sandbox registration; docs

**Files:**
- Modify: `config/operator.json` (add `{ "vendor": "oracle", "environment": "sandbox", "clientId": "1d773079-e620-4250-adba-93df4ba99bbb" }`)
- Modify: `docs/operators.md` (an Oracle Health section: Code Console field by field, as in the instructions given to the owner: Patient, Offline, Public, redirect = the relay URL with its trailing slash, Millennium, R4, the patient read scopes Oracle offers; the consent screen shows "Unknown Application" until the app's website domain is verified with Oracle's DNS TXT record), `docs/hospital-portals.md` (Oracle hospitals connect the same way; what the person sees), `AGENTS.md` ("Hospital portals (SMART)": `ga connect` finds Epic and Oracle Health organizations; `config/endpoints.json` built by `scripts/endpoints.ts`), `docs/epic-setup.md` (an own `app.json` applies to Epic only unless it names `"vendor"`)
- Add: `docs/superpowers/spikes/2026-12-12-oracle-health.md` (already written, uncommitted)
- Test: `tests/smart-operator.test.ts` (the shipped file parses and has `oracle/sandbox`)

- [ ] **Step 1:** Failing test: `loadDefaultOperator().registrations` has an `oracle/sandbox` entry with that client ID and no `dynamicRegistration`.
- [ ] **Step 2:** `npx vitest run tests/smart-operator.test.ts` → FAIL.
- [ ] **Step 3:** Edit the files above. No hospital or personal names.
- [ ] **Step 4:** `npm test` and `npx tsc --noEmit -p .` → PASS, exit 0.
- [ ] **Step 5:** Commit `feat(smart): ship the Oracle Health sandbox registration; docs`.

### Task 6: End to end in the Oracle sandbox (owner signs in)

No code unless it finds a bug (then a failing test first, in the task that owns the code).

- [ ] **Step 1:** A throwaway install in the scratchpad (its own `.ga/`, its own store port), never the live install, as in the Epic end-to-end test (docs/superpowers/spikes/2026-12-11-epic-dcr.md, "End to end through the relay").
- [ ] **Step 2:** `node src/cli.ts connect https://fhir-myrecord.cerner.com/r4/ec2458f2-1e24-41c8-b71b-0e701af7583d` with that install's config; the owner signs in as a sandbox test patient and presses Send at the relay. Expected: the source saved with `registration.kind: "public"`, the dry run lists record types.
- [ ] **Step 3:** `ga sync --enable Observation,Condition,AllergyIntolerance` for that source. Expected: created records; a type that times out appears as skipped, the others sync, status active.
- [ ] **Step 4:** Expire the saved access token (`expires_at: 0` in the throwaway install's secret) and sync again. Expected: refresh succeeds; status active.
- [ ] **Step 5:** Append the results to the spike note; delete the throwaway install; commit `docs: Oracle Health end to end in the sandbox`.
