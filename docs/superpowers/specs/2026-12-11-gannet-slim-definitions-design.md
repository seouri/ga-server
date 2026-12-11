# gannet: trimmed FHIR definitions at startup (short design)

Round 2 of [exports import within 512 MB](2026-11-09-import-512mb-design.md), step 1. Owner chose option 1 on 2026-12-11.

## Why

On the 512 MB server the store's share is set by its startup peak (211 MiB, Task 7 boot probes), not by its running size
(130-168). That share leaves the gateway 192 MiB, and the 2 GB Apple import dies at batch 102 of 146 at 173 of 192
([spike](../spikes/2026-11-09-import-memory.md), Task 7). Lowering the store's startup peak frees memory for the gateway.

## What causes the peak [measured 2026-12-11, node:26.13.0-alpine, empty temp store]

gannet's `loadDefinitions` (`definitions.ts`) reads and parses `@medplum/definitions`' `profiles-types.json` and
`profiles-resources.json` (35 MB) whole. With GA's types, startup memory: after the import of gannet 84 MiB RSS, after definitions
153 MiB RSS with a 252 MiB peak. Indexing all base StructureDefinitions, full files: 263 MiB peak and 195 MiB after; a trimmed copy
(7.4 MB: only base definitions, without narrative, differential, mappings, contact/publisher or element comment/requirements/
alias/example; `description` and element `definition` kept): 119 MiB peak and 119 MiB after (118 without those two: they cost about 1 MiB). GA's store does not seed terminology (no CodeSystem or ValueSet in `GA_STORE_TYPES`).

## Goals

- The store's startup peak, with GA's options, drops by about 80 MiB (target: at or under 140 MiB, measured like the Task 7 boot probe).
- Same behaviour: every answer the store gives (validation, search, compartments, GraphQL, `$expand` etc.) is the same as with the
  full files. gannet's 440 tests pass unchanged.
- Released as gannet 0.4.0 and bumped in GA, as with 0.2.0 and 0.3.0.

Non-goals: the gateway's or sync's memory, the Apple and EHI importers, `health_summary`, the 512 MB split itself (next steps,
after re-measuring with this in place). Terminology seeding's memory (GA doesn't seed).

## Approaches

1. **Ship the trimmed definitions in the package (chosen).** gannet's build writes the trimmed files from the pinned
   `@medplum/definitions` into the package; `loadDefinitions` reads them. No full-size read at any start, first or later.
2. Trim on first start and cache next to the database: the first start after an install or upgrade still peaks at about 263 MiB,
   which is when a 512 MB server would fail.
3. Only re-split the 512 MB: frees nothing; the store needs its peak whatever its share.

## Design

- A build step in gannet (`npm run build`, so also `prepare` and CI) writes the trimmed `profiles-types.json` and
  `profiles-resources.json` into `dist/` from `@medplum/definitions` as installed (pinned version). The kept fields are a list
  in that script; everything else is dropped. Base definitions only (`url` = `http://hl7.org/fhir/StructureDefinition/<type>`), as
  `loadDefinitions` filters today.
- `loadDefinitions` reads the trimmed files. The search-parameter files and the compartment definition stay as they are (small).
- Index format: the `meta` `index` marker names the definitions version; the trimmed files come from that same version and give
  the same index rows, so no re-index. If a dropped field turns out to change an index row, add the marker instead (`rows 3`).
- Proof of sameness: a test that loads the full and trimmed StructureDefinitions and compares what `@medplum/core` keeps from them
  for every stored type (its indexed type schemas), plus the existing suite on the trimmed files.
- Measure the startup peak before and after in `node:26.13.0-alpine` with GA's options, and record it in the spike doc.

## Left to the builder

- The exact dropped-field list, as long as the sameness test passes and the general-use rule below holds.
- Where the build script lives and its name.
- Whether the full-file path stays as a fallback (prefer not: one path).

## General use (owner question 2026-12-11)

gannet is a general FHIR store, not GA's: the trim must not narrow it. Rule: keep every field the store reads or exposes, drop only
what a store never uses (narrative, differential, mappings, contact/publisher, element comment/requirements/alias/example).
`description` (StructureDefinition) and element `definition` stay: gannet's GraphQL schema takes its type and field descriptions from
them (`graphql-types.ts`), so introspection keeps its documentation. Nothing in the trim depends on GA's type list (that stays the
caller's `types` option). gannet serves no base StructureDefinitions as resources and has no custom-profile validation, so no
feature loses the dropped text; if one is added later (serving base definitions in full), it loads the full files on its own,
on request. The sameness test also compares the GraphQL schema built from both.

The gap is gannet's, not the trim's: Medplum and HAPI FHIR serve base StructureDefinitions (narrative, differential, mappings
included) and validate against custom profiles (`meta.profile`; HAPI also `$validate` with a profile and `$snapshot`). gannet does
none of these, before or after this change. This change adds them to `docs/not-supported.md`, with the note that a future
implementation reads full definitions per type (one file per type, all fields, written by the same build step) on the request that
needs them, never all of them at startup or on a first request (owner 2026-12-11).
