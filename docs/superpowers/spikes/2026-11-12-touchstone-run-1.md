# Touchstone run 1 (FHIR4-0-1-Basic)

Run 2026-11-12 against `scripts/touchstone.ts` (throwaway store, synthetic data, ngrok), setup `FHIR4-0-1-Basic--All`: 302 scripts, 2112 tests, 22 passed, 2090 failed (1%). Advanced was not run (paid plan only; the owner chose Basic only, see the spec). Read through Touchstone's API (`testExecDetail/<exec>`, `scriptExecDetail/<exec>?testscript=<path>`).

Scripts come in four per resource type: client- or server-assigned id, each in JSON and XML. A step's failure fails the steps after it that use its result, so each group below hides whatever follows it.

| # | Group | Scripts | Cause | Ruling |
|---|---|---|---|---|
| 1 | Server-assigned id, JSON | 75 | Every JSON response said `Content-Type: application/fhir+json` without `; charset=utf-8`, which Touchstone asserts on the create; steps 2-7 then had no created id | Fixed: `send` adds the charset (`src/store/test/touchstone.test.ts`) |
| 2 | Client-assigned id, JSON | 75 (+ Binary) | Setup's `PUT <Type>/<new id>` is 404: no create on update (deliberate difference "PUT of a missing record is 404"; capability `updateCreate: false`, which Touchstone does not consult) | Fixed: create on PUT (owner, below) |
| 3 | XML | 151 | The store is JSON only (approved deliberate difference) | Not applicable; run 2 selects only the `-json` scripts |

Group 2, owner's ruling 2026-11-12: create on PUT. `PUT <Type>/<id>` of a missing or deleted id creates it (201, `updateCreate: true` except Binary), since the client-id setups delete their fixed ids and PUT them again. Changes two approved differences (README "Deliberate differences"); the parity expectations for Restore deleted resource, Read history after delete and Malformed client assigned ID changed with it.
