# Store parity, plan 4 of 4: Touchstone and the switch gate — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** GA's SQLite store passes AEGIS Touchstone's FHIR R4 (4.0.1) Basic server suite (stage 2; Advanced dropped 2026-11-12, see the spec). Every failure is either fixed or recorded as not applicable, with the owner reviewing that list. Then `SWITCH_READY` turns true in a commit that cites the stage 1 and stage 2 results.

**Architecture:**
- **One script per run:** `scripts/touchstone.ts` starts a throwaway store with every R4 type in a new temp folder, with no data until Touchstone writes its own synthetic fixtures. It runs `ngrok http` in front of the store, on the owner's free static ngrok domain. ngrok adds the run's bearer token to each request, so Touchstone needs no credentials. Ctrl-C, or either process exiting, stops both and deletes the folder.
- **Two small store changes the run needs:**
  - a `publicBase` serve option, so links and `fullUrl`s say `https://<domain>/` instead of the `http://` the store builds from the Host header;
  - loud refusals of XML: 406 for an XML response, 415 for an XML body.
- **Failures become store unit tests:** each Touchstone failure becomes one store unit test that sends the same request, and then a fix. The parity suite (stage 1) must stay green.
- **The owner's steps:** running Touchstone (an AEGIS web account), reviewing lists and the final switch are the owner's. Every step that waits on the owner says so.

**Tech Stack:** Node 26 (strip-only TypeScript), `node:sqlite`, `@medplum/core` 5.2.14, vitest 5.1.0, ngrok (installed at `/opt/homebrew/bin/ngrok`, version 3).

**Spec:** `docs/superpowers/specs/2026-11-09-full-fhir-store-design.md`. Earlier plans:
- plan 1: `docs/superpowers/plans/2026-11-09-store-parity-search.md`
- plan 2: `docs/superpowers/plans/2026-11-11-store-parity-terminology.md`
- plan 3: `docs/superpowers/plans/2026-11-11-store-parity-graphql.md`

## Global Constraints

Every constraint of plans 1–3 still applies:
- **Store boundary:** `src/store` imports only `node:*`, `@medplum/core`, `@medplum/fhirtypes`, `@medplum/definitions`, `graphql` and its own files, and says nothing about GA. The boundary test stays green.
- **Unsupported is loud:** anything unsupported answers 4xx with an OperationOutcome that names it.
- **The spec wins:** FHIR R4 wins over Medplum and over Touchstone. A deliberate difference gets a README bullet plus a `differs on purpose: …` parity test.
- **Never the owner's record:** tests and runs never touch it. The Medplum side writes only in `ga-test-parity`, and Touchstone runs only ever reach the throwaway store (spec, "Touchstone exposure").
- **No PHI:** no hospital or personal names in the repo, logs or run reports. A Touchstone report is copied into the repo only as test names, results and our triage notes.
- **No slower searches:** no existing search gets slower (`src/store/test/perf.test.ts`).
- **No new npm dependency.** ngrok is a command-line tool, not a package dependency.
- **Commits:** conventional, with no attribution lines and no push.
- **Never on the internet without the owner:** the agent never starts `scripts/touchstone.ts` with ngrok live. The owner runs it, or approves each run (an outward-facing action). Never Tailscale Funnel.

Rulings (recorded 2026-11-12; the owner can override them):

- **R1, exposure (owner's decision, 2026-11-12):**
  - ngrok runs per run on the owner's free static domain, given in `TOUCHSTONE_NGROK_DOMAIN`. With that, the Touchstone test system is registered once.
  - ngrok injects the token with `--request-header-add "Authorization: Bearer <token>"`. The token is new for each run, and the store keeps its normal bearer check.
  - Anyone who learns the URL during a run can write synthetic data into a store that is deleted afterwards. This is accepted, because the store holds no real data.
- **R2, no seed data.** Touchstone's Basic and Advanced scripts create their own fixtures. If a script needs data already on the server, add a synthetic fixture file under `tests/fixtures/touchstone/` for that script only, and name the script.
- **R3, the skips plan 1 left for plan 4.** The 368 inventory rows noted `decide in plan 4` stay `skipped`. Their note becomes final:
  - **Operation rows** (`Appointment/$find|$book|$hold|$reschedule|$confirm|$cancel`, `PlanDefinition/$apply`, `$match`, `$export`, `Group/$export`, `Claim/$export`, `$health-card-issue`, `$graph`, `$extract`, `Claim/$submit`, `CoverageEligibilityRequest/$submit`, `$expunge`, `$summary`, `$jsonschema`, `$expand-profile`, `$csv`, `Measure/$evaluate-measure`, `ChargeItemDefinition/$apply`, `$refresh-reference-display`, `$ccda-export`): note `Medplum workflow or platform operation; not a record-store feature (spec non-goals)`.
  - **The 3 rows "Binary as FHIR JSON"** and **the 1 row on Binary versions:** note `the store keeps Binaries as files, with no versions or JSON form (README, Deliberate differences)`, and add that bullet to the README if it is not there.
  - An unknown operation keeps answering loudly (404 with an OperationOutcome), which existing tests already pin.
- **R4, XML.** The store speaks JSON only, which FHIR R4 allows (a server supports at least one of JSON or XML).
  - A request whose `_format` or `Accept` asks only for XML (`xml`, `text/xml`, `application/xml`, `application/fhir+xml`) gets 406.
  - A request whose body is `Content-Type` XML gets 415.
  - Each answer carries an OperationOutcome `not-supported`: "XML is not supported; use JSON".
  - An `Accept` that also allows JSON (`*/*`, `application/fhir+json`, `application/json`, or none) is served JSON as today.
  - Touchstone's XML variants are recorded as not applicable, "JSON-only server (FHIR R4 allows one format)".
- **R5, `publicBase`.**
  - `ServeOptions.publicBase?: string` is an absolute `http(s)` URL ending in `/`. When set, it replaces the Host-derived `base` in `src/store/server.ts:125` for every link, `fullUrl` and `Location`.
  - `runStore` refuses a value that is not such a URL, with the error message `publicBase must be an absolute http(s) URL ending in /`.
  - GA's own `ga-store` does not set it.
- **R6, how failures are triaged.** Each run gets one report, `docs/superpowers/spikes/2026-11-12-touchstone-run-<n>.md` (later runs use their own date). It has one row per failed or skipped test script: `script | result | cause | action`. The action is one of three:
  - `fixed in <commit>`;
  - `not applicable: <reason>`;
  - `Touchstone bug: <evidence from the R4 spec>`.

  "Not applicable" reasons are limited to the spec's non-goals (security/SMART/OAuth, Subscriptions, Bulk Data, versions other than R4) and R4 above. Anything else gets a fix.
- **R7, the switch commit.**
  - `SWITCH_READY = true`, and its message cites:
    - the parity run (the vitest summary line and the inventory counts);
    - the final Touchstone report path (with its Basic and Advanced pass counts).
  - `SWITCH_REFUSED`, `allowSwitch` and the refusal test are deleted, not kept for later.
  - Docs that say "not yet for use" now say the store is ready and the switch is the owner's step. Those docs are:
    - the `AGENTS.md` store line;
    - `docs/operations.md` (lines 7, 14 and 70–72);
    - the "Next phase" section of `src/store/README.md`;
    - the store spec's "Next phase".
  - The migration itself (dry run, report, `--yes`) is NOT part of this plan. It is the owner's step after it.

## Review Focus

1. **Next links behind ngrok:** a search whose results run over a page, read through `publicBase`, must return a `next` link starting `https://<domain>/` and still answer. Task 2 pins this.
2. **`Accept: */*`:** this, and `Accept: application/fhir+json; fhirVersion=4.0`, must still get JSON. Only XML-only requests get 406. Task 2 pins this.
3. **Cleanup on crash:** if ngrok exits first (bad token, domain taken), the store closes and the temp folder is deleted, with a non-zero exit and ngrok's last stderr line printed. Task 3 pins this.
4. **The owner's store is never the target:** the script refuses to run if `GA_CONFIG` or `GA_STORE` is set, so it never inherits GA's file, token or port. It always uses `mkdtemp` and never accepts a path argument. Task 3 pins this.
5. **Stage 1 must not regress while Touchstone failures are fixed:** every fix commit runs the parity suite and `perf.test.ts`. Task 5's loop requires this.

---

### Task 1: Stage 1 gate and plan 1's leftover skips

**Files:**
- Modify: `tests/integration/parity/INVENTORY.md` (368 notes, per R3)
- Modify: `src/store/README.md` ("Deliberate differences", the Binary bullet if missing)

**Interfaces:** none (docs and inventory only).

- [ ] **Step 1:** Rewrite the notes per R3. Afterwards `grep -c "decide in plan 4" tests/integration/parity/INVENTORY.md` prints `0`.
- [ ] **Step 2:** Run `npx vitest run --project unit tests/parity-inventory.test.ts`. Expected: PASS.
- [ ] **Step 3:** Run the parity suite: `GA_CONFIG=<live config> npx vitest run --project integration tests/integration/parity`. Expected: every test passes, with 0 failures. Save the summary line and the inventory counts by status to `docs/superpowers/spikes/2026-11-12-stage1-result.md`. Task 6 cites this file.
- [ ] **Step 4 (owner):** Ask the owner to review the README's "Deliberate differences from Medplum": 48 bullets, plus any from R3. This review is the spec's "owner reviews the full list at the end of stage 1". Use one AskUserQuestion with these options:
  - approve all;
  - name the bullets to revisit.

  Each bullet named becomes a fix task in this plan before Task 4.
- [ ] **Step 5:** Commit: `docs(store): stage 1 result; plan 1's leftover operation skips are final (record-store non-goals)`.

### Task 2: Store options a public run needs (`publicBase`, JSON-only refusals)

**Files:**
- Modify: `src/store/server.ts` (`ServeOptions`; `base` at line 125; a format check before dispatch)
- Modify: `src/store/serve.ts` (`runStore` validates `publicBase`)
- Modify: `src/store/README.md` ("Running it" and "HTTP surface": `publicBase`, JSON only)
- Test: `src/store/test/public-base.test.ts`

**Interfaces:**
- Produces: `ServeOptions.publicBase?: string`, used by Task 3.

- [ ] **Step 1: Write the failing tests** in `src/store/test/public-base.test.ts`. Each test starts `serveStore` on port 0 in a temp folder.
  - `publicBase replaces the Host-derived base in links, fullUrl and Location`:
    - with `publicBase: 'https://example.test/'`, create 3 Patients;
    - `GET /Patient?_count=1` → `link.find(l => l.relation === 'next').url` starts `https://example.test/Patient?`, and `entry[0].fullUrl` starts `https://example.test/Patient/`;
    - a POST's `Location` header starts `https://example.test/Patient/`;
    - following the next link's path and query on the local port returns 200 with 1 entry.
  - `runStore refuses a publicBase that is not an absolute http(s) URL ending in /`: `'example.test'` and `'https://example.test'` both reject with `publicBase must be an absolute http(s) URL ending in /`.
  - `XML is refused loudly, JSON clients unchanged`:
    - `GET /Patient` with `Accept: application/fhir+xml` → 406;
    - `GET /Patient?_format=xml` → 406;
    - `POST /Patient` with `Content-Type: application/fhir+xml` → 415;
    - each body is an OperationOutcome with `issue[0].code === 'not-supported'` and diagnostics or details text `XML is not supported; use JSON`;
    - `Accept: */*`, `Accept: application/fhir+json; fhirVersion=4.0` and no Accept each → 200 JSON.
- [ ] **Step 2:** Run `npx vitest run --project unit src/store/test/public-base.test.ts`. Expected: FAIL (the base is `http://127.0.0.1:<port>/`, and XML gets 200 or 400).
- [ ] **Step 3:** Implement, per R4 and R5. The format check runs after the token check and before dispatch, and applies to every route except `/healthz`. A Binary read with an explicit non-FHIR `Accept` (a file download) is not affected: only `_format`, and an `Accept` whose types are all XML.
- [ ] **Step 4:** Run `npx vitest run --project unit src/store/test`. Expected: PASS, boundary and perf included.
- [ ] **Step 5:** Commit: `feat(store): publicBase serve option; XML requests refused with 406/415 (JSON-only server)`.

### Task 3: The run script

**Files:**
- Create: `scripts/touchstone.ts`
- Test: `tests/touchstone-script.test.ts`
- Modify: `docs/operations.md` (a "Touchstone run" section of about 10 lines: the owner's one-time ngrok setup with `ngrok config add-authtoken`, claiming the free static domain, registering the Touchstone test system at `https://<domain>/`, then `TOUCHSTONE_NGROK_DOMAIN=<domain> node scripts/touchstone.ts`)

**Interfaces:**
- Consumes: `serveStore(opts: ServeOptions): Promise<Server>` and `storeToken(file)` from `src/store/server.ts`; `publicBase` from Task 2.
- Produces: `node scripts/touchstone.ts`.
  - Environment: `TOUCHSTONE_NGROK_DOMAIN` (required); `NGROK_BIN` (default `ngrok`, so tests can pass a fake).
  - Prints `Touchstone base: https://<domain>/`.
  - Exits 0 on SIGINT or SIGTERM, and 1 when ngrok exits on its own.

- [ ] **Step 1: Write the failing tests** in `tests/touchstone-script.test.ts`. Each runs the script as a child process with `NGROK_BIN` pointing at a fake ngrok, a small node script written to the test's temp folder.
  - **The fake ngrok:**
    - writes its argv to a file;
    - forwards nothing;
    - prints `started tunnel`;
    - stays alive until killed, or exits with code 1 when `FAKE_NGROK_FAIL=1`, after printing `ERR_NGROK_TEST bad domain` to stderr.
  - `starts an all-types store on a temp folder and ngrok with the run's token header and domain`:
    - the argv file holds `http`, `<port>`, `--url`, `<domain>`, `--request-header-add`, and `Authorization: Bearer <token>`;
    - `GET http://127.0.0.1:<port>/metadata` with that token → 200, and the CapabilityStatement lists `Medication` (a type GA's own store does not keep: all 147 types);
    - SIGINT → exit 0, and the temp folder named in the output line `store folder: <path>` no longer exists.
  - `ngrok failing stops the store, deletes the folder, exits 1 and prints ngrok's last stderr line`: with `FAKE_NGROK_FAIL=1`, exit 1, stdout or stderr contains `ERR_NGROK_TEST bad domain`, and the folder is gone.
  - `refuses without a domain, and when GA_CONFIG or GA_STORE is set`: each exits 1 with no folder created. The messages are `TOUCHSTONE_NGROK_DOMAIN is required` and `refusing to run with GA_CONFIG/GA_STORE set: this script never uses GA's store`.
- [ ] **Step 2:** Run `npx vitest run --project unit tests/touchstone-script.test.ts`. Expected: FAIL (no script).
- [ ] **Step 3:** Implement `scripts/touchstone.ts`:
  - `mkdtemp` under `os.tmpdir()`;
  - `serveStore` with `{ file: <dir>/store.db, port: 0, tokenFile: <dir>/token, publicBase: 'https://<domain>/', graphqlIntrospection: true }` and `types` left unset (all types);
  - spawn `NGROK_BIN` with the argv above and `stdio: ['ignore', 'inherit', 'pipe']`, keeping the last stderr line;
  - one `stop(code)` function that does the following, then exits: kill the child; close the server; `rmSync(dir, {recursive: true, force: true})`.
- [ ] **Step 4:** Run `npx vitest run --project unit tests/touchstone-script.test.ts`. Expected: PASS.
- [ ] **Step 5:** Commit: `feat(scripts): touchstone.ts, a throwaway all-types store behind ngrok for one Touchstone run`.

### Task 4 (owner): Touchstone run 1

- [ ] **Step 1 (owner, one time):**
  - Create the AEGIS Touchstone account.
  - Do the ngrok setup in `docs/operations.md`.
  - Register the test system: FHIR R4 4.0.1 server, base `https://<domain>/`, no security.
- [ ] **Step 2 (owner):**
  - Run `TOUCHSTONE_NGROK_DOMAIN=<domain> node scripts/touchstone.ts`.
  - In Touchstone, run the suites `FHIR4-0-1-Basic` and `FHIR4-0-1-Advanced` against that test system.
  - Stop the script with Ctrl-C when the runs finish.
- [ ] **Step 3 (owner):** Give the agent the results, either as Touchstone's exported result files or as each failed test script's name with the failed request, expected and actual values. The data is synthetic, so the files can be read in full. Copy only what R6's table needs into the repo.
- [ ] **Step 4:** Write `docs/superpowers/spikes/2026-11-12-touchstone-run-1.md` per R6. Give every failure an action: a task `Task 5.<k>`, or "not applicable" with an R6 reason. Commit: `docs(store): Touchstone run 1 triage`.

### Task 5.k: Fix one Touchstone failure (one task per failure group)

One task per root cause; several scripts that fail for the same reason share one task.

**Files:** as the cause needs, in `src/store`. Test: `src/store/test/touchstone.test.ts`, one `describe` per Touchstone script.

- [ ] **Step 1:** Write a failing test that sends Touchstone's request: method, path, headers and body as in the result, with any synthetic values. Assert what the test script asserts (status, headers, body fields), unless the R4 spec says otherwise. In that case, write the triage row as `Touchstone bug: <spec section>` and assert the spec instead.
- [ ] **Step 2:** Run it. Expected: FAIL with the same difference Touchstone reported.
- [ ] **Step 3:** Fix it in the store.
- [ ] **Step 4:** Run:
  - `npx vitest run --project unit src/store/test` (PASS, perf included);
  - the parity suite (PASS).
- [ ] **Step 5:** Commit as `fix(store): <what Touchstone found>`. Set the triage row to `fixed in <commit>`.

Then:
- Repeat Task 4, Steps 2–4, as run 2, run 3 and so on, until every row is passed, not applicable, or a Touchstone bug.
- Show the owner the final not-applicable and Touchstone-bug list in one AskUserQuestion: approve, or name rows to fix. Each named row becomes a Task 5.k.

### Task 6: The switch gate

**Files:**
- Modify: `src/migrate-store.ts` (`SWITCH_READY = true`; delete `SWITCH_REFUSED`, `allowSwitch` and the guard at line 163)
- Modify: `tests/migrate-store.test.ts` (delete the refusal test at lines 189–206; drop `allowSwitch: true` from other tests)
- Modify: `tests/integration/migrate-store.test.ts` (drop `allowSwitch` if used)
- Modify: `AGENTS.md` (store line), `docs/operations.md` (lines 7, 14, 70–72), `src/store/README.md` ("Next phase" → done, linking both results), `docs/superpowers/specs/2026-11-08-sqlite-store-design.md` ("Next phase" → done)

- [ ] **Step 1:** Run `grep -rn "SWITCH_REFUSED\|allowSwitch\|not yet for use" src tests docs AGENTS.md`. Expected after the edits: nothing outside dated plan and spike files.
- [ ] **Step 2:** Run `npm test`, `npm run test:int` and `npm run typecheck`. Expected: all PASS.
- [ ] **Step 3:** Commit: `feat(migrate-store): the SQLite store is ready to switch (stage 1: <summary>, docs/superpowers/spikes/2026-11-12-stage1-result.md; stage 2: Touchstone Basic <n>/<n>, Advanced <n>/<n>, <final report path>)`.
- [ ] **Step 4:** Tell the owner the switch is now theirs, and that nothing has been migrated:
  - stop services as `ga migrate-store` prints;
  - run `ga migrate-store` (dry run) and read its report;
  - then run `ga migrate-store --yes`.
