# Merge duplicates: design

Date: 2026-12-15. Status: approach chosen by the owner (A); design for review.

## Why

GA stores one real result twice when two sources describe it with different identifiers and slightly different times. Seen on the owner's record: 33 lab results from one hospital, once from its EHI export and once from its portal sync. Each pair has the same test, value and day; the portal gives the collection time and the export the result time, hours later. GA's import merges only on an exact effective time, so both copies were created and flagged `possible-duplicate`. Every reader then shows the result twice (`lab_results` returns two rows of the same LDL), and each further export or sync of that hospital adds more pairs.

Success: one record per real result, carrying every source's identifiers, so later imports and syncs link to it instead of adding a copy; flagged pairs that are not safe to merge automatically can be merged by the person after a preview.

## Goals

1. **Automatic rule (at import)**: a lab result that matches a stored lab result from another source on test, value and day (any time of day) is the same result: it links to the stored record (the engine's existing merge path), instead of being created and flagged.
2. **Merge of stored records**: one function, `mergeRecords(keep, drop)`, that turns two stored records into one. Used by:
   - `ga duplicates merge [--yes]` (CLI only): finds stored flagged pairs that meet the automatic rule and merges them; without `--yes` it is a dry run that lists the pairs.
   - `ga merge <Type>/<id> <Type>/<id> [--yes]` (CLI only): merges one pair the person chooses; without `--yes`, a preview.
   - A chat tool `merge_records` (stdio and remote): two-step confirm like `record_followup` (stdio: preview then `confirm` code; remote: `confirmUrl` page).
3. **A log**: every merge leaves a record of what was merged, when and by whom, holding the full content of the deleted copy, so a mistaken merge can be restored by hand.

## Non-goals

- Merging anything but two records of one resource type.
- Automatic merging outside lab results (vitals, notes, reports, medications, encounters). These stay flagged; the person can merge them by hand.
- An undo command. The log keeps what is needed to restore; a command can come later if merges go wrong in practice.
- Changing which records get flagged as possible duplicates.

## Anti-goals (failure even if it works)

- Merging records that are different results: separate panels of one draw (different tests), repeated readings minutes apart from one source, Apple readings. The automatic rule must never merge two records from the same source.
- A dangling pointer: a report, observation, follow-up or provenance pointing at a deleted record.
- A merged copy that comes back on the next import or sync.
- A merge that stops halfway and leaves both copies broken.
- A merge the person did not confirm (manual merges always preview first).
- Running it on the owner's live record without the owner asking.

## Constraints

- Works on both stores through GA's client (SQLite `gannet`, the default, and Medplum for older installs).
- Takes the import lock (`withImportLock`, `src/lock.ts`) for the whole merge: the `ga-sync` container may be syncing at the same time.
- `Basic`, `Provenance`, `AuditEvent` and the like are never merged.
- A record a person or agent wrote or edited (`writer-agent`, `person-edited`; `agentOrShielded` in the engine) is never dropped by the automatic rule. A manual merge may drop it only if the person confirms; its content is kept in the log.
- No PHI in tests, fixtures or commits; tests never write to the real patient.

## Approaches considered

- **A. At import, plus one merge function for stored records (chosen).** The engine's exact-time merge widens to same-day for lab results from another source, so the second copy is never created; `mergeRecords` handles what is already stored and manual merges. Each later sync stays a no-op for these results.
- **B. A clean-up pass after every import and sync.** The engine keeps creating copies; a pass merges safe pairs afterwards. One code path, but every sync would create, rewire and delete records: more writes and more ways to stop halfway. Rejected.
- **Hide the copy instead of deleting it.** Rejected by the owner: every reader, share and the timeline would have to skip it, and a missed reader shows the duplicate again.

## The automatic rule

Two Observations are the same lab result when all of these hold:

- both have category `laboratory` (the incoming record and the stored one);
- they share the code the engine already matches on (`contentMatches`, `src/engine.ts:534`);
- both have a numeric `valueQuantity` with the same number and unit (owner decision: text and coded results such as "Negative" never merge automatically);
- same calendar day (the engine's `sameDay`), at any time of day;
- both come from hospital feeds: portal sync (`smart`), EHI export, FHIR export, C-CDA, or an Apple Health clinical copy of a hospital record. Never a PDF or other agent-extracted record (`writer-agent`), never an Apple reading, never a person-edited record (owner decision);
- they come from different feeds: the stored record carries no identifier in the incoming record's stable identifier system;
- exactly one stored record qualifies (two or more: flag as today).

At import this takes the existing `same` branch (`src/engine.ts:671-689`), which links or updates by the existing rules (newer source date wins the body; `fillOnly` and agent protections apply), with one exception below.

**Time of a merged lab result (owner decision):** it keeps the earlier of the two effective times, which is the collection time. This holds at import, in `mergeRecords`, and on every later import or sync of either source, so the shown time never flips between collection and result time. Every other field follows the usual newer-source rule. A record carries more than one source's identifier once merged; the builder decides how the engine recognises a merged lab so later syncs keep the earlier time (for example: the stored time is kept whenever the incoming time is later on the same day).

## `mergeRecords(keep, drop)`

Order matters: nothing is deleted until everything else is written.

1. Refuse if the types differ, either record is missing, `keep` and `drop` are one record, or the type is one that is never merged.
2. Build the kept record: `keep`'s body, plus the fields it lacks from `drop` (the engine's `fillFrom`), plus every identifier of `drop` not already on it. When `drop` has the newer source date, its body wins instead, as at import (builder: reuse `decide` and `mergeCopies`, don't write a third merge rule).
3. Remove pointers between the two from `possible-duplicate-of`; remove the `possible-duplicate` tag from `keep` when no pointers remain. Records that pointed at `drop` as a possible duplicate point at `keep` instead (they stay flagged, `keep` links back to them, no link is listed twice, `keep` never links to itself).
4. Repoint every stored reference to `drop` to `keep`: at least `DiagnosticReport.result`, `Observation.hasMember` and `derivedFrom`, `Basic` follow-ups (`documentRef`), `Provenance.target` and `entity`, `possible-duplicate-of`. Builder: find them with a reference search over the types GA stores, not a hand list that goes stale.
5. Write the log (below). It is written first, before the kept record is stored, so it holds `keep` as it was and a rerun finds it.
6. Delete `drop`.

A failure before step 6 leaves `drop` in place and `keep` already holding its identifiers. That is safe: readers see two copies, as before, and running the merge again completes it.

## The log

One `Provenance` per merge: target the kept record, activity `merge` (code system `urn:ga-server:merge`), recorded time, agent (`ga-server-cli`, or the chat app), and the full JSON of the deleted record in an extension. Provenance is never shared, so the deleted content stays local. CLI `ga merge --log` lists past merges (date, type, the two ids, test name, who).

## Commands and tool

- `ga duplicates merge`: dry run listing each pair the automatic rule would merge (date, test, value, the two sources) and the count; `--yes` merges them. Pairs that don't meet the rule are counted, not listed.
- `ga merge A B`: preview (both records side by side: date, name, value, source, which one is kept and why); `--yes` merges. The second argument is the one dropped, unless the rule's "newer body wins" picks the other way, which the preview shows.
- `merge_records {keep, drop}`: same preview; stdio confirm code or remote `confirmUrl`; added to `remoteTools`, and to the texts allowlist only if the owner asks.
- AGENTS.md and `instructions.ts`: say what a merge does, that the person confirms, and that `possible-duplicate` pairs can now be merged.
- docs/import-guide.md: a lesson for this case (provenance: EHI export vs portal sync of one hospital; data type: lab Observation; collection vs result time), and how to judge whether a flagged pair should be merged by hand.

## Left to the builder

- Where the reference search lives, and how it works on each store.
- The exact extension URL for the deleted record's JSON.
- Which id the bulk command keeps (the merge rule decides the body; the kept id is the builder's call), and groups of three or more flagged copies (merge pairwise only when each pair meets the rule).
- Test layout. One test per anti-goal at least: same-source pair not merged at import, different-test pair not merged, two candidates not merged, a text result ("Negative") not merged, a PDF-extracted value not merged, a report pointing at the dropped copy repointed, a merged copy not recreated by re-importing either source, the earlier time kept when a newer source with the later time re-imports, a merge stopped before the delete safely completed by a second run.

## Calls made while writing (not owner decisions; check them)

- Lab results only for the automatic rule; other types merge only by hand.
- Manual merge may drop an agent-written or person-edited record only after the person confirms; its content goes to the log.
- The log is a `Provenance` holding the deleted record's JSON, listed by `ga merge --log`; no undo command.
- `merge_records` is not on the texts allowlist unless the owner asks.
- Re-importing does not rebuild a wrongly merged copy (the kept record holds both sources' identifiers); restoring is by hand from the log.
