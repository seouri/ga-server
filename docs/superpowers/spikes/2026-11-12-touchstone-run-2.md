# Touchstone run 2 (FHIR4-0-1-Basic, JSON only)

Run 2026-11-12 after the run 1 fixes, the 151 JSON scripts only: 1056 tests, 469 passed, 587 failed; 60 scripts passed, 91 failed. Read through Touchstone's API as in run 1.

| # | Group | Scripts | Cause | Ruling |
|---|---|---|---|---|
| 4 | `meta.compartment` | 62 | Every response carried Medplum's `meta.compartment`, not an R4 element; Touchstone's validator refuses the create response, so steps 2-7 had no created record | Fixed, owner's call: left out of responses by default; `serveStore({ metaCompartment: true })` keeps it, and GA's store sets it because sharing checks it (`src/share/scope.ts`). Touchstone tests the default. |
| 5 | Connection dropped | 28 | "Remote host terminated the handshake" on setup requests, one contiguous stretch (Composition to ExplanationOfBenefit): ngrok or the network, before the store | Rerun |
| 6 | Binary client id | 1 | The script treats Binary as a versioned resource: create by PUT, then `_history` and a vread of `meta.versionId`. The store keeps Binary as bytes without versions (capability: `no-version`, `readHistory: false`) | Not applicable (owner reviews with the final list): versioned Binary is a storage redesign for one script; GA never reads a Binary's history |
