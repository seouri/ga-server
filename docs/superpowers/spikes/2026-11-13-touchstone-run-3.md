# Touchstone run 3 (FHIR4-0-1-Basic, JSON only)

Run 2026-11-13 after the run 2 fix (`meta.compartment`), the 151 JSON scripts: 1056 tests, 833 passed (78%), 223 failed; 32 scripts failed. Read from the owner's PDF export of the failures (summary and per-script counts only, no assertion messages): the Touchstone account was deactivated before the API could be read.

| # | Group | Scripts | Cause | Ruling |
|---|---|---|---|---|
| 6 | Binary client id | 1 | As run 2 | Not applicable (owner reviews with the final list) |
| 7 | 0 of 7, one stretch | 31 | Every script 0 of 7 in about 2 s each, one contiguous run of start times (08:29:07 to 08:30:14) and of types (ExplanationOfBenefit to MedicationStatement); the scripts before and after passed. Same shape as run 2's group 5 (dropped connections): the setup step never reached the store | Unconfirmed without the assertion messages: the ngrok log in the owner's terminal for that minute decides it |

No failure of groups 1, 2 or 4 remains: every script that failed for those in runs 1 and 2 and ran over a working connection passed.
