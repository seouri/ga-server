# Touchstone run 3 (FHIR4-0-1-Basic, JSON only)

Run 2026-11-13 after the run 2 fix (`meta.compartment`), the 151 JSON scripts: 1056 tests, 833 passed (78%), 223 failed; 32 scripts failed. Read from the owner's PDF export of the failures (summary and per-script counts only, no assertion messages): the Touchstone account was deactivated before the API could be read.

| # | Group | Scripts | Cause | Ruling |
|---|---|---|---|---|
| 6 | Binary client id | 1 | As run 2 | Not applicable (owner reviews with the final list) |
| 7 | 0 of 7, one stretch | 31 | Every script 0 of 7 in about 2 s each, one contiguous run of start times (08:29:07 to 08:30:14) and of types (ExplanationOfBenefit to MedicationStatement); the scripts before and after passed. Same shape as run 2's group 5 (dropped connections): the setup step never reached the store | Unconfirmed without the assertion messages: the ngrok log in the owner's terminal for that minute decides it |

No failure of groups 1, 2 or 4 remains: every script that failed for those in runs 1 and 2 and ran over a working connection passed.

Group 7 against run 2's recorded exchanges (run 2 reached the store for these types): 12 scripts (Group, GuidanceResponse, Library, Location, Measure, MeasureReport) passed in run 2; 17 (ExplanationOfBenefit server id, FamilyMemberHistory, Flag, Goal, ImagingStudy, Immunization, List, MedicationAdministration, MedicationStatement) failed in run 2 with Account's pattern (setup passed, every status as expected, the `meta.compartment` validation failures and their follow-ons), and Account passed in run 3; ExplanationOfBenefit client id dropped in both runs, so never ran clean; the last 2 of the 31 are not in the PDF.
