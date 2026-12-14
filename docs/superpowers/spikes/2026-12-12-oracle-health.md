# Oracle Health (Millennium) for the shared operator: what the docs say (2026-12-12)

Desk research only: no app registered, nothing tested. Each item below must be confirmed in the sandbox before the Oracle plan relies on it. Spec: docs/superpowers/specs/2026-12-11-shared-smart-registration-design.md, "Verify before building" item 2 and 3.

## Fits the design

- **Registration:** Code Console (free CernerCare account, accept the Terms and Conditions for Oracle Health APIs). A registered consumer app "will be provisioned for all active ... consumer access endpoints" (oracle.com/health/developer/api/): one client ID, no per-hospital approval.
- **Public client and refresh token:** the live `.well-known/smart-configuration` (sandbox and production tenants) advertises `client-public`, `launch-standalone`, `permission-offline` and PKCE `S256`. `offline_access` refresh tokens last until revoked or unused for more than three months; `online_access` ends with the session; access tokens last 570 s; a refresh returns no new refresh token (no rotation); refreshing more than once a minute may be throttled (Millennium Platform Authorization Framework, wiki.cerner.com). No source says outright that a public client gets `offline_access`: test.
- **No dynamic registration** (no `registration_endpoint`): GA keeps the refresh token, encrypted at rest, as the spec's "Otherwise" credential. The daily sync keeps it inside the three-month idle limit.
- **Scopes:** SMART v1 (`patient/Observation.read`) and v2 (`.rs`); no wildcards; patient scopes need the launch flow. Scopes not ticked in Code Console may be dropped silently (forum, unverified): compare granted and requested scope.
- **Endpoint list:** `oracle-samples/ignite-endpoints` on GitHub, `millennium_patient_r4_endpoints.json`, a Bundle of Endpoint and Organization pairs (about 1,320). Vendor detection: CapabilityStatement `publisher` "Oracle Health", `name` "OracleHealthCapabilityStatement".
- **Sandbox:** tenant `ec2458f2-1e24-41c8-b71b-0e701af7583d`, patient host `fhir-myrecord.cerner.com`. No published test patient login: the sandbox test needs one from Code Console.

## Open, test in the sandbox

1. A public client gets a refresh token with `offline_access` (the configuration lists neither the `none` auth method nor the `refresh_token` grant).
2. The relay URL is accepted as redirect (strict path match, trailing slash included; https requirement not stated; extra URIs through Oracle's operations team).
3. Consent screen name: Oracle checks the app's site with a DNS TXT record, which `github.io` cannot carry, so the screen may say "Unknown Application". A custom domain for the relay would avoid it.
4. Production: a forum report of 401 "tenant mismatch" in production; test one real tenant before shipping.
5. The Terms PDF could not be retrieved: whether they allow one client ID used by many installs is unconfirmed.

## Checked live, no registration (2026-12-12)

- **Sandbox configuration** (`https://fhir-myrecord.cerner.com/r4/ec2458f2-1e24-41c8-b71b-0e701af7583d/.well-known/smart-configuration`): capabilities include `client-public`, `context-standalone-patient`, `permission-offline`, `permission-v1` and `permission-v2`; PKCE `S256`; the authorize endpoint is the `smart-v1` patient persona; no `registration_endpoint`; `grant_types_supported` lists only `authorization_code` and `client_credentials` (refresh is not listed: test).
- **Scopes GA asks for that Oracle does not offer:** `patient/Location.read`, `Medication.read`, `Organization.read`, `Practitioner.read`, `PractitionerRole.read`. Oracle may refuse the whole request or drop them: GA needs a per-vendor scope list (the spec's per-registration `scopes`, removed for Epic). Oracle offers some types GA does not request yet (Appointment, Coverage, Consent, FamilyMemberHistory, MedicationAdministration, Media, InsurancePlan).
- **Vendor detection:** `/metadata` has no `software` element (GA's Epic check reads `software.name`); it has `publisher` "Oracle Health" and `name` "OracleHealthCapabilityStatement". Base URLs are on `fhir-myrecord.cerner.com`, which also identifies Oracle without a request.
- **Endpoint list:** moved to `oracle_health_fhir_endpoints/millennium_patient_r4_endpoints.json` in `oracle-samples/ignite-endpoints` (last commit 2026-11-20). A Bundle of 1,320 Endpoint and 1,320 Organization pairs; the Organization has `name`, `address[].state` and `endpoint` → Endpoint `address` (with a trailing slash). Some names are single physicians' practices. A Soarian patient list sits beside it.
- **Every Oracle endpoint shares one host** (`fhir-myrecord.cerner.com`, tenant in the path). GA's source key is the host name; `keyFor` already adds a hash of the base when the host key is taken, so two Oracle hospitals get two keys. Check the Apple Health clinical import and the FHIR export import, which key by host the same way, against two Oracle hospitals.

## Sandbox sign-in through the relay (2026-12-14)

Public client registered in Code Console (patient, offline, public, Millennium, R4, redirect = the relay URL). A throwaway script (no GA code, no tokens printed) signed in a sandbox test patient through the live relay to a loopback listener.

- **Relay accepted** as redirect; the code and state came back through the relay's Send prompt unchanged.
- **Token:** 200 with `access_token`, `refresh_token`, `patient`, `expires_in` 570; every requested scope granted (`offline_access` included), so the five types Oracle does not offer must simply be left out of the request.
- **Refresh (public client, `client_id` only):** 200 with a new access token; no new refresh token (no rotation), and **no `patient`** in the reply: GA must keep the patient id from the first token. A second refresh with the same refresh token also worked. A Patient read with the refreshed token: 200.
- **Reads:** Patient 200; Observation (laboratory) 200; Condition search 504 after several minutes (sandbox slowness; the sync's per-type error handling must cope).
- **Consent screen:** "Unknown Application". Open item 3 is confirmed: the name needs a verified domain for the app's site.
- Open items 1 and 2 are closed; 4 (a production tenant) and 5 (terms) remain.

## End to end through GA (2026-12-14)

A throwaway install (its own store and config, shipped operator) ran `ga connect https://fhir-myrecord.cerner.com/r4/ec2458f2-1e24-41c8-b71b-0e701af7583d`. GA found the vendor (shared host), picked the shipped `oracle/sandbox` registration, asked for the 17 advertised patient scopes, and the sign-in came back through the deployed relay (`registration.kind: "public"`).

- **Oracle's sandbox answers 504 after about 55 s** for some lists (CareTeam, Condition by category, Immunization) and sometimes on a later page (DocumentReference). GA used to abort the whole sync on any 5xx. Now a 5xx on any page skips that list (earlier pages dropped, so a list is never cut short) and the next sync retries; a list the currency rule reads (medications, allergies, problem list) still fails the sync, as `fetch_error`, so its records never read as stopped.
- **The access token lasts 570 s**, shorter than a slow sync: Encounter got 401 midway. GA now asks `accessToken` before each request (cached; refreshed within a minute of expiry).
- **The shared sandbox test patient has thousands of documents** (other developers write to it daily), 10 per page by default; Oracle honours `_count=100`. A full dry run of that patient runs past 40 minutes. Not changed: adding `_count` to every search would change Epic's answers too.
- `ga sync --enable AllergyIntolerance,Immunization,Device`: 177 created (176 allergies, 1 device), Immunization skipped (HTTP 504), status active. With the stored access token expired, a second sync refreshed once (HTTP 200, public client) and created nothing; status active.
- The owner's live install was not touched. The throwaway install was deleted.

## Page size (2026-12-14)

Sync asks Oracle for `_count=100` (default page sizes vary by list: 10 for documents and encounters, 25 or 50 for others). Measured on the sandbox test patient, fetching the same records with and without it:

| List | `_count=100` | default |
|---|---|---|
| DocumentReference, 300 records | 3 pages, 21 s | 30 pages, 147 s |
| Observation laboratory, 300 | 3 pages, 54 s | failed on page 4 (network error) after 150 records |
| Observation vital signs, 300 | 3 pages, 30 s | 6 pages, 51 s |
| Encounter, 300 | 12 pages, 40 s | 30 pages, 69 s |
| DiagnosticReport, 16 | 1 page, 5 s | 2 pages, 10 s |
| Procedure, 611 | 1 page, 45 s; once 504 | 1 page, 23 to 50 s; once 504 |

- No list refuses `_count=100` (each list's first page was checked with and without it). Provenance answers 400 either way.
- Encounter caps a page at 25 and its next link drops `_count`; later pages still come 25 at a time.
- Procedure and AllergyIntolerance ignore paging and send everything in one page; Procedure sits near Oracle's 55 s gateway limit with or without `_count`. CareTeam, Condition (problem list, encounter diagnosis) and Immunization answer 504 after 55 s either way.
