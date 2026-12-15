# Merge Duplicates Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** One record per real lab result across hospital feeds: the import links same-test, same-number, same-day lab results from another hospital feed instead of flagging them, and stored duplicate pairs can be merged (automatically safe pairs in bulk, any pair by hand after a preview).

**Architecture:** One predicate `sameLabResult(a, b)` in `src/engine.ts` decides the automatic case, used at import and by the bulk command. One function `mergeRecords` in a new `src/merge.ts` turns two stored records into one (identifiers, body, repointed references, a Provenance log holding the deleted copy, then the delete), used by the CLI (`src/merge-cli.ts`) and the `merge_records` tool (`src/tools/merge.ts`).

**Tech Stack:** TypeScript on Node (run directly, no build), vitest, `@medplum/core` client against the `gannet` store (`tests/temp-store.ts` `onStore` for tests), MCP SDK.

**Spec:** `docs/superpowers/specs/2026-12-15-merge-duplicates-design.md`

## Global Constraints

- Automatic merge only for lab results: category `laboratory` on both, numeric `valueQuantity` with the same number and unit, same calendar day (`sameDay`), both from hospital feeds (portal `smart`, EHI, FHIR export, C-CDA, Apple clinical copy of a hospital record), never `writer-agent`, never person-edited/shielded, never an Apple reading, from different feeds (no shared `urn:ga-server:id:*` stable identifier system), and exactly one candidate.
- A merged lab result keeps the earlier of the two effective times, at import, in `mergeRecords`, and on every later import or sync of either source.
- `mergeRecords` order: build and write the kept record, repoint references, write the log, delete last. A run stopped before the delete is completed by running it again.
- Every merge holds the import lock (`withImportLock`, `src/lock.ts`).
- Never merged: `Basic`, `Provenance`, `AuditEvent`, `Endpoint`, `Patient`.
- Manual merges always preview first: CLI without `--yes`; stdio tool with a `confirm` code; remote tool through `previewLink`.
- Log: one `Provenance` per merge, activity code system `urn:ga-server:merge` code `merge`, target the kept record, the deleted record's full JSON in extension `urn:ga-server:ext:merged-record` (`valueString`).
- No PHI in tests, fixtures or commits; tests use synthetic records on a temp store or fake clients; never the real `.ga/`.
- Commits: `git -c user.email=seouri@gmail.com commit`, no attribution lines.

## Review Focus

1. A flagged pair where one copy is referenced by a report and the other by a follow-up `Basic`: after the merge both point at the kept record (Task 2 test `repoints references held in fields and in extensions`).
2. Re-syncing the portal after a merge, with the result time newer in source date: the record keeps the collection time and the sync reports skipped, not updated (Task 1 test `a later sync keeps the earlier time`).
3. Three copies of one result on one day (two feeds plus a C-CDA): the import flags instead of merging, since two candidates qualify (Task 1 test `two candidates still flag`).
4. A merge where the drop is already gone (a second run after a completed merge): refused with a clear message, nothing written (Task 2 test `refuses a missing record`).
5. A pair whose drop is the record the person's `whats_new` or a share already showed: the kept id is the earlier-arrived record so existing links keep working (Task 3 test `keeps the earlier-arrived record`).

---

### Task 1: The automatic rule at import, and the earlier time

**Files:**
- Modify: `src/engine.ts` (export `sameLabResult`; use it next to the exact-time `same` lookup at `src/engine.ts:671`; keep the earlier time where `filled` is built in the `existing` branch at `:631` and the `same` branch at `:676`)
- Test: `tests/engine.test.ts` (fake-client style of the test at `:282`)
- Modify: `docs/import-guide.md` (new lesson after the last one)

**Interfaces:**
- Produces: `export function sameLabResult(a: Resource, b: Resource): boolean` in `src/engine.ts` — true when every Global Constraints automatic-merge condition holds for the pair except "exactly one candidate" (the caller counts). Feeds are read from identifiers: hospital feed = an identifier whose system starts with `urn:ga-server:id:smart:`, `urn:ga-server:id:ehi:` or is `urn:ga-server:id:ccda`; two records share a feed when they hold an identifier in the same such system (ehi and smart compare by full system string).
- Produces: `export function keepEarlierTime<T extends Resource>(stored: Resource, next: T): T` in `src/engine.ts` — when both are laboratory Observations with the same numeric value on the same day and `next`'s effective time is later, returns `next` with `stored`'s `effectiveDateTime`; otherwise `next` unchanged.

- [ ] **Step 1: Write the failing tests** in `tests/engine.test.ts`, reusing the fake client of the test at `:282` (stored record returned for Observation searches). A helper `lab(id, at, value, ids, tags?)` builds a `laboratory` Observation (LOINC 2093-3, mg/dL). Sources: portal `{ kind: 'smart', ... }` with identifier `urn:ga-server:id:smart:h1|Observation/x`; EHI stored record with `urn:ga-server:id:ehi:h1|ORDER_RESULTS|1`.

```ts
test('a lab from another hospital feed with the same number on the same day links, keeping the earlier time', ...)
  // stored EHI copy at 2026-11-03T17:05:03Z, incoming portal copy at 2026-11-03T13:58:00Z, both 268 mg/dL
  // expect report toMatchObject({ merged: 1, created: 0, possibleDuplicates: 0 })
  // expect the written record's effectiveDateTime === '2026-11-03T13:58:00Z' and it holds both identifiers
test('same feed, a text result, an agent copy or an Apple reading still flag', ...)
  // each case: report toMatchObject({ possibleDuplicates: 1, merged: 0 })
  // same feed: both ids in urn:ga-server:id:ccda; text: valueString 'Negative'; agent: stored tagged writer-agent; Apple: stored with the APPLE identifier
test('two candidates still flag', ...)
  // searchResources returns two stored copies (EHI and C-CDA feeds): possibleDuplicates 1
test('a later sync keeps the earlier time', ...)
  // stored merged record (both ids, time 13:58Z, older source date); incoming EHI copy found by stable id, time 17:05Z, newer source date, same value
  // expect report skipped: 1 (no write that changes effectiveDateTime)
test('sameLabResult', ...) // direct cases: true for the EHI/portal pair; false for different unit, next day, a vital-signs category
```

- [ ] **Step 2: Run them to see them fail**

Run: `npx vitest run tests/engine.test.ts`
Expected: the new tests FAIL (`sameLabResult` is not exported; the pair is flagged, `possibleDuplicates: 1`). Existing tests pass.

- [ ] **Step 3: Implement `sameLabResult` and `keepEarlierTime`, and use them**: in the `same` lookup, when no exact-time match exists, take the single `contentMatches` element for which `sameLabResult(m, coded)` holds (none or several: unchanged path). Apply `keepEarlierTime(stored, filled)` before `decide` in both branches so an unchanged body decides `skip`.

- [ ] **Step 4: Run the engine tests and the duplicate suites**

Run: `npx vitest run tests/engine.test.ts tests/labs.test.ts tests/ehi-map.test.ts && npx tsc --noEmit`
Expected: PASS, tsc clean. The existing integration tests in `tests/integration/engine.test.ts` that expect `possibleDuplicates: 1` use two C-CDA imports (same feed), so they keep passing; if the test Medplum is available, run `npx vitest run tests/integration/engine.test.ts tests/integration/ehi.test.ts` too, else note it was not run.

- [ ] **Step 5: Add the import-guide lesson** (next number): provenance EHI export vs portal sync of one hospital; data type lab Observation; symptom: same test and value twice on one day, hours apart; cause: collection time vs result time, different identifiers; what to do: GA now links these at import and keeps the collection time; older pairs: `ga duplicates merge`; status: fixed.

- [ ] **Step 6: Commit**

```bash
git add src/engine.ts tests/engine.test.ts docs/import-guide.md
git -c user.email=seouri@gmail.com commit -m "feat(engine): link a lab result from another hospital feed with the same number on the same day, keeping the earlier time"
```

### Task 2: `mergeRecords`

**Files:**
- Create: `src/merge.ts`
- Test: `tests/merge.test.ts` (on `onStore` from `tests/temp-store.ts`)

**Interfaces:**
- Consumes: `keepEarlierTime` (Task 1); `DUP_OF` from `src/engine.ts`; `SRC_DATE`, `LAST_SEEN`, `ARRIVED`, `TAG` from `src/identity.ts`; `GA_STORE_TYPES` from `src/store-serve.ts`; `withImportLock` from `src/lock.ts`.
- Produces:
  - `export type MergeResult = { kept: string; dropped: string; repointed: string[] }` (references as `Type/id`; `repointed` lists the records rewritten).
  - `export async function planMerge(client: MedplumClient, keep: string, drop: string): Promise<{ keep: Resource; drop: Resource; merged: Resource }>` — reads both, refuses (`GaError`) when either is missing, they are the same record, the types differ, or the type is never merged; returns the merged record without writing.
  - `export async function mergeRecords(client: MedplumClient, keep: string, drop: string, by: string, opts?: { lockDir?: string }): Promise<MergeResult>` — under `withImportLock`, writes in the Global Constraints order. `by`: `ga-server-cli` or the chat app's name (Provenance agent display).
  - `export async function mergeLog(client: MedplumClient): Promise<{ date: string; kept: string; dropped: string; name?: string; by: string }[]>` — newest first.

Merged body: the record with the newer `SRC_DATE` gives the body (ties: `keep`); top-level fields it lacks come from the other; identifiers unioned; extensions by url (newer wins, `LAST_SEEN` latest, `ARRIVED` from `keep`, `DUP_OF` pointers between the two removed); `meta.tag` unioned, `possible-duplicate` removed when no `DUP_OF` remains; then `keepEarlierTime`. The kept id is always `keep`.

References: scan every type in `GA_STORE_TYPES` (`searchResourcePages`, `_count` 1000) and rewrite any record whose JSON contains the string `"<Type>/<dropId>"` in a `reference` field, anywhere (fields and extensions). A record left with a `DUP_OF` pointer to the dropped id loses it (and its `possible-duplicate` tag when it was the last).

- [ ] **Step 1: Write the failing tests** in `tests/merge.test.ts`, each on its own `onStore`, with synthetic records:

```ts
test('merges two lab copies into one: both identifiers, the earlier time, no flag, the drop deleted', ...)
test('repoints references held in fields and in extensions', ...)
  // a DiagnosticReport.result -> drop; a Basic with extension valueReference -> drop; afterwards both -> keep
test('writes a Provenance holding the deleted record, listed by mergeLog', ...)
  // JSON.parse of the urn:ga-server:ext:merged-record extension equals the drop as read before the merge
test('refuses a missing record, the same record twice, two types, and a Provenance', ...)
  // each rejects with GaError; no record changed (compare versionIds before and after)
test('re-importing the dropped copy links to the kept record instead of creating it again', ...)
  // importResources with the drop's original body and its source (kind 'ehi'): report created 0; one record of that code on that day
test('a run stopped before the delete completes on the next run', ...)
  // make client.deleteResource throw once; first call rejects; second call resolves; drop gone, keep has both ids once
```

- [ ] **Step 2: Run them to see them fail**

Run: `npx vitest run tests/merge.test.ts`
Expected: FAIL (cannot import `../src/merge.ts`).

- [ ] **Step 3: Implement `src/merge.ts`** with the interfaces above.

- [ ] **Step 4: Run them to see them pass**

Run: `npx vitest run tests/merge.test.ts && npx tsc --noEmit`
Expected: PASS, tsc clean.

- [ ] **Step 5: Commit**

```bash
git add src/merge.ts tests/merge.test.ts
git -c user.email=seouri@gmail.com commit -m "feat: mergeRecords turns two stored records into one, with references moved and a log"
```

### Task 3: CLI: `ga duplicates merge`, `ga merge`, `ga merge --log`

**Files:**
- Create: `src/merge-cli.ts`
- Modify: `src/cli.ts` (dispatch, in the `whats-new` style of strict argv patterns; usage line)
- Test: `tests/merge-cli.test.ts` (on `onStore`)

**Interfaces:**
- Consumes: `sameLabResult` (Task 1); `planMerge`, `mergeRecords`, `mergeLog` (Task 2).
- Produces:
  - `export async function safePairs(client: MedplumClient): Promise<{ keep: string; drop: string; date: string; name: string; value: string }[]>` — stored records tagged `possible-duplicate` whose `DUP_OF` partner satisfies `sameLabResult`, each pair once, only where that partner is the record's only `sameLabResult` partner; `keep` is the one with the earlier `ARRIVED`.
  - `export async function mergeCommand(client: MedplumClient, argv: string[], out: (line: string) => void): Promise<void>` — argv after `ga`: `['duplicates', 'merge']`, `['duplicates', 'merge', '--yes']`, `['merge', A, B]`, `['merge', A, B, '--yes']`, `['merge', '--log']`.

Output lines (exact):
- dry run: one line per pair `<date>  <name>  <value>  keep <keep>  drop <drop>`, then `<n> pairs to merge; run with --yes to merge them` (`no pairs to merge` when none).
- `--yes`: `merged <n> pairs`.
- `ga merge A B`: preview lines `keep <A>: <date> <name> <value> (<source>)`, `drop <B>: ...`, `result: <date> <value>`, then `run with --yes to merge`; with `--yes`: `merged <B> into <A>`.
- `--log`: `<date>  <name>  kept <kept>  dropped <dropped>  by <by>` per merge, newest first.

- [ ] **Step 1: Write the failing tests**:

```ts
test('duplicates merge lists safe pairs without --yes and merges them with it', ...)
  // store: one EHI/portal lab pair flagged (safe), one same-feed pair flagged (not safe)
  // dry run: exactly 1 pair line + '1 pairs to merge; run with --yes to merge them'; nothing deleted
  // --yes: 'merged 1 pairs'; the unsafe pair still both present and flagged
test('keeps the earlier-arrived record', ...)
test('merge A B previews, then merges with --yes; --log lists it', ...)
test('refuses unknown arguments with the usage line', ...)
```

- [ ] **Step 2: Run them to see them fail**

Run: `npx vitest run tests/merge-cli.test.ts`
Expected: FAIL (cannot import `../src/merge-cli.ts`).

- [ ] **Step 3: Implement `src/merge-cli.ts` and the `src/cli.ts` dispatch** (`by` = `ga-server-cli`).

- [ ] **Step 4: Run them to see them pass**

Run: `npx vitest run tests/merge-cli.test.ts tests/cli.test.ts && npx tsc --noEmit`
Expected: PASS, tsc clean.

- [ ] **Step 5: Commit**

```bash
git add src/merge-cli.ts src/cli.ts tests/merge-cli.test.ts
git -c user.email=seouri@gmail.com commit -m "feat(cli): ga duplicates merge, ga merge and ga merge --log"
```

### Task 4: The `merge_records` tool and the docs

**Files:**
- Create: `src/tools/merge.ts`
- Modify: `src/confirm.ts` (add `'merge'` to `Kind`), `src/mcp.ts:542` (register next to `registerMaintenanceTools`), `src/instructions.ts`, `AGENTS.md` (tool list line and a short "Merging duplicates" paragraph), `docs/import-guide.md` section 5 (how to judge a flagged pair for a manual merge)
- Test: `tests/tools-merge.test.ts` (style of `tests/tools-maintenance.test.ts`, with an `onStore` client)

**Interfaces:**
- Consumes: `planMerge`, `mergeRecords` (Task 2); `preview`, `takeConfirmed`, `previewLink`, `CONFIRM_ON_PAGE` from `src/confirm.ts`; `ToolDeps` from `src/mcp.ts`.
- Produces: `export function registerMergeTools(server: McpServer, deps: ToolDeps): void` registering `merge_records` with input `{ keep: string, drop: string, confirm?: string }` (`confirm` only over stdio; both refs match `^[A-Z][A-Za-z]+\/[\w.-]+$`), `destructiveHint: true`. Preview view: `{ keep: {ref, date, name, value, source}, drop: {...}, result: {date, value} }`. Stdio: preview plus `preview('merge', {keep, drop})`; confirm checks the arguments are unchanged (as `record_followup`) then merges with `by` = `ga-server`. Remote: `previewLink` page `Merge two copies of one record` whose `run` merges with `by` = `remote.clientName` and returns `{ done: 'Merged <drop> into <keep>.' }`. Not added to the texts allowlist (`src/notify/reply.ts`).

- [ ] **Step 1: Write the failing tests**:

```ts
test('stdio: preview, then confirm merges; changed arguments are refused', ...)
test('remote: preview returns a confirmUrl and its page merges', ...) // takeConfirmPage(code).run()
test('a missing record is an error result, nothing written', ...)
test('texts cannot call merge_records', ...) // ALLOWED in src/notify/reply.ts does not include it
```

- [ ] **Step 2: Run them to see them fail**

Run: `npx vitest run tests/tools-merge.test.ts`
Expected: FAIL (cannot import `../src/tools/merge.ts`).

- [ ] **Step 3: Implement the tool, the registration and the docs.** Docs say: what a merge does (one record, both sources, references moved, the deleted copy kept in a log), that the person confirms each manual merge, that GA merges same-number lab results from two hospital feeds itself, and `ga duplicates merge` / `ga merge` / `ga merge --log` are CLI only.

- [ ] **Step 4: Run the tool tests, the instruction tests and the full suite**

Run: `npx vitest run tests/tools-merge.test.ts tests/mcp*.test.ts && npx tsc --noEmit && npx vitest run > .superpowers/full-suite.log 2>&1; tail -5 .superpowers/full-suite.log`
Expected: PASS; full suite green (timeouts under heavy machine load are re-run alone before being reported).

- [ ] **Step 5: Commit**

```bash
git add src/tools/merge.ts src/confirm.ts src/mcp.ts src/instructions.ts AGENTS.md docs/import-guide.md tests/tools-merge.test.ts
git -c user.email=seouri@gmail.com commit -m "feat(mcp): merge_records with a preview and confirm; docs"
```
