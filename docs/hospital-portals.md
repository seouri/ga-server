# Hospital portals (SMART on FHIR)

Back to the [README](../README.md).

GA can fetch your records from Epic (MyChart) and Oracle Health patient portals by itself, over SMART on FHIR, with read-only access. You usually need no app registration: GA signs in through a shared registration ([operators](operators.md)); section 1 lists the current limits. Connect each hospital once; after that the `ga-sync` service fetches daily. Tokens are encrypted in `.ga/smart/`. GA sends requests only to the hospitals' own servers. If you pin an operator by URL, GA also downloads that operator's file (on `ga operator use`, `update` and `check`), and `ga operator check` requests the operator's relay page. A hospital sign-in through an operator also passes through its relay page in your browser.

## 1. Registration: usually nothing to do

GA uses its default operator's registration, so you connect a hospital with just its name. The sign-in returns through a small static relay page, which asks "Send this sign-in to <your GA's address>?" once per hospital sign-in (never on syncs); "Always send to this address" skips it in that browser. Press Send only if the address is your own GA's: a sign-in sent to someone else's address gives them lasting read access to your record. On Epic, after the first sign-in GA registers itself as a dynamic client for your install, with its own private key kept in `.ga/smart/`, and gets later tokens with that key, so no new sign-in is needed. A public client alone gets no refresh token from Epic, so if that registration fails GA prints a warning and the source needs a new sign-in. The shared app's production client ID works at real Epic hospitals, but Epic can take days to weeks to make it available at each one; if signing in at a hospital fails, wait or use your own registration ([epic-setup.md](epic-setup.md)). Oracle Health hospitals connect the same way: the shared app's sign-in gives GA a refresh token, which lasts while the daily sync uses it (it lapses after three months unused). Oracle's consent screen may call the shared app "Unknown Application" until the operator verifies its website domain with Oracle. The shared app covers Oracle's sandbox so far; real Oracle hospitals will follow once a sign-in at one has been confirmed. For another vendor use your own registration. Other operators: [operators.md](operators.md) (`ga operator show | use | update | check`).

**Optional: your own app registration.** Register GA yourself ([epic-setup.md](epic-setup.md)) if you don't want to use a shared operator. With `.ga/smart/app.json` holding a client ID (or `--client-id`), and no pinned operator, GA uses it as before. You get two client IDs: the **Client ID** for real hospitals and the **Non-Production Client ID** for the sandbox.

**Oracle Health: your own app for now.** The shared app covers Oracle's sandbox only. For a real Oracle Health hospital, register your own app and pin it ([which hospitals GA can reach](ehr-coverage.md) lists the steps).

**Own registration: if Epic issues no refresh tokens.** (With the shared app Epic never issues one, and dynamic registration covers it.) If Epic issues no refresh token or caps access at about an hour, GA fetches only during `ga connect`: log in again whenever you want fresh data. Between logins the source shows `off`.

## 2. Connect each hospital

Give the hospital's name as its vendor lists it, or its FHIR R4 base URL:

```sh
ga connect "example hospital"
ga connect https://fhir.example-hospital.org/api/FHIR/R4 --name "Hospital A"
```

A name is looked up on this computer in the vendors' lists of organizations (`config/endpoints.json`: Epic's, from https://open.epic.com/Endpoints/Brands, the list on https://open.epic.com/MyApps/Endpoints; and Oracle Health's Millennium patient endpoints, from Oracle's `ignite-endpoints` repository on GitHub). Every word must appear in the organization's name; case, accents and punctuation are ignored. One match, or several sharing one address, connects that address, named after the organization unless `--name` says otherwise; several addresses are listed so you can pick one with a longer name or by its URL. An organization added after the list was taken is missing: use its URL, or refresh the list with `node scripts/endpoints.ts` (downloads about 95 MB). From chat, `hospital_connect` takes `organization` the same way.

With your own registration, add `--client-id <client ID>` the first time (the **Client ID** for real hospitals, the **Non-Production Client ID** for the sandbox) and, for real hospitals, `--redirect-uri https://<machine>.<tailnet>.ts.net/callback` (production Epic accepts only https; see [https callback](epic-setup.md#https-callback)). Your browser opens the MyChart login; choose the longest access duration offered. GA then runs a **dry run**: it fetches everything, prints, for each type, how many records it fetched and how many would be created, linked to a record GA already holds, updated or flagged, and writes no records (only a status entry, so your agent knows the source is not enabled yet). Records from C-CDA or EHI imports are linked only where Epic shares an ID with the portal: if a type GA already holds from Epic shows `created`, those are likely duplicates of what you have, so leave that type disabled. Enable the types that link or are new to GA:

```sh
ga sync --enable Condition,Observation,MedicationRequest fhir-example-hospital-org
ga sync                 # fetch every connected source now (prints counts only)
ga sync --dry-run       # counts only, writes nothing
ga status               # per source: status, last success, STALE flag, enabled types (and the last synced ones until a sync with them succeeds)
ga disconnect fhir-example-hospital-org   # deletes the tokens; records already fetched stay
```

A source's name for these commands is its key (the FHIR host with `-` for `.`, shown by `ga status`) or its `--name`. Several hospitals often share one host (each at its own address there; every Oracle Health hospital is on one host): the first one connected gets the plain host key, and each later one gets the host plus 8 characters of a hash of its address, so they stay separate sources. A source with no enabled types only ever dry-runs; `ga status` shows it `off (not_enabled)` until you enable types. Two syncs of one source never run at once: the second waits up to 30 seconds, then reports `busy` and changes nothing; `ga disconnect` (or `hospital_disconnect`) during a sync of that source refuses at once with `sync running, try again`, saying when the sync's lock was taken (a lock older than 2 hours, left by a killed sync, is cleared). After `ga disconnect`, `ga connect` reconnects it.

## 3. Daily sync

`docker compose up -d` also starts `ga-sync`, which runs `ga sync --daemon`: a sync at startup, then again whenever 24 hours have passed (it checks hourly, so a sleeping Mac catches up when it wakes; after a failed run it retries an hour later), logging counts only (`docker compose logs ga-sync`). It runs as your user so files in `.ga/` stay yours; on Linux export your ids first (`UID=$(id -u) GID=$(id -g) docker compose up -d`, or put `UID` and `GID` in `.env`). Docker Desktop on macOS maps ownership itself.

## What syncs and what doesn't

Synced: every patient-scoped type the portal offers (problems, diagnoses, labs, vitals, medications, immunizations, allergies, procedures, encounters, reports, clinical notes and more). Records already in GA from C-CDA or EHI imports are linked, not copied; re-fetching unchanged data changes nothing. A record whose only difference is its `issued` time counts as unchanged, from any source, imports included: Epic stamps some observations with the time of each request. A corrected result still updates, since its value or status changes too. A portal's summary document (C-CDA) is kept as first stored: Epic builds it anew on every request, so a newer copy never replaces it; its data arrives as separate records.

Not synced: MyChart messages and some note types (they keep coming from EHI exports); Quest and LabCorp results not ordered through Epic; Apple Health (import its export); PDFs (`/ga-import`).

**Stale sources.** If a source is `off` (login needed), `error`, or not synced for over 48 hours, `ga status` marks it STALE and your agent says so in the first line of its answer. `off`: run `ga connect <url>`, except `off (not_enabled)`: enable types with `ga sync --enable <Type,...> <source>`. `error`: GA retries on the next run, or run `ga sync` now, except `error (refused:<Type,...>)`: the portal refused those medication, allergy or problem lists (not selected at login), so nothing was synced and the last success stays; reconnect with them selected (`ga connect <url>`) or enable the other types only (`ga sync --enable <Type,...> <source>`).

**From chat.** Connected apps ([GA from chat apps](chat-apps.md)) can run `hospital_connect` (it returns the MyChart login link to open), `hospital_status`, `hospital_enable` (preview of the dry-run counts first, then you confirm on GA's confirm page), `hospital_sync` and `hospital_disconnect`. This needs `GA_PUBLIC_URL` (the sign-in returns to `<GA_PUBLIC_URL>/callback` through the relay; no client ID); Epic's sandbox still needs `ga connect` in Terminal.

**Troubleshooting `ga connect`.**

- *Through the shared relay (the default).* The hospital returns the sign-in to the operator's relay page, which forwards it to your GA. The relay page says "not valid" when the sign-in link is malformed (start again with `ga connect`), and "not allowed" when the operator's `allow.json` does not list your GA's address (ask the operator). Without `GA_PUBLIC_URL`, `ga connect` waits for the sign-in on 127.0.0.1:8765, so check that nothing else holds that port (`lsof -i :8765`). With `GA_PUBLIC_URL` (from the environment or the install's `.env`), the sign-in returns to `<GA_PUBLIC_URL>/callback`, so `ga-gateway` must be running; a cloud or headless install needs it set. Epic showing "The request is invalid" means the operator's relay address is not registered with Epic (ask the operator). "Something went wrong trying to authorize the client" usually means that hospital doesn't have the shared app's client ID yet: try again later, or use your own registration ([epic-setup.md](epic-setup.md)).
- *With your own registration.* The sign-in returns through the Endpoint URI registered with Epic: `https://<machine>.<tailnet>.ts.net/callback` (Tailscale Funnel) for real hospitals, `http://localhost:8765/callback` for Epic's sandbox. The https callback is received by `ga-gateway` (port 8110, must be running); the sandbox callback by a listener on 127.0.0.1:8765 that exists only while `ga connect` waits. If a sign-in never returns, check that `tailscale funnel status` shows `/` proxying to `127.0.0.1:8110`, that `docker compose ps ga-gateway` is up, and that a firewall on the Mac allows Tailscale; for the sandbox, check that nothing else holds port 8765. Epic showing "The request is invalid" means it doesn't know that redirect address (a newly added one can take hours to reach Epic); "Something went wrong trying to authorize the client" means that hospital doesn't have GA's app yet, or GA's key isn't turned on there ([epic-setup.md](epic-setup.md), step e; up to about 12 hours after turning it on).

A failed sign-in is safe: its one-time code expires, and it is useless without the PKCE verifier that only the GA that started the sign-in holds.
