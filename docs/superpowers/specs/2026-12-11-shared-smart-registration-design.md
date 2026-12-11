# Shared SMART registrations: connect any hospital without registering an app

Status: draft for the owner's review (2026-12-11).

## Intent

Today a GA user must register their own app with Epic (developer account, signing key published as a JWKS, Data Use Questionnaire, https callback) before `ga connect` works, and GA connects only to Epic. That is the biggest hurdle for anyone but a developer. The goal is that a person runs GA on their own computer or their own cloud account and connects any SMART on FHIR hospital portal without registering anything, while no central service ever holds their health data.

## Goals (the owner's principles)

1. Patients do not register with SMART on FHIR providers themselves. They still can, if they want to.
2. No central service holds patient data, even temporarily.
3. GA runs on the patient's own machine, or in their own cloud account (AWS, Google Cloud, app platforms).
4. GA works with any SMART on FHIR provider, not only Epic.
5. GA stays code. Anybody can deploy it and register it with providers as an **operator**; the project is not the sole service provider and there is no fixed relay.
6. The upstream repo ships a default operator (the owner's registrations and relay), so a new user can connect hospitals right away.

## Non-goals

- TEFCA individual access, aggregators (Health Gorilla, Particle, 1upHealth, Flexpa) or any broker that receives records.
- Becoming a TEFCA access provider.
- UDAP certificates.
- Write access to hospitals: scopes stay read-only.
- Finding which hospitals hold a person's records (a separate idea: suggest hospitals from records GA already holds).

## Anti-goals (failure even if it works)

- A relay, operator file host or any operator server that receives, logs on purpose, or could reconstruct health data or a usable token.
- A sign-in link that silently sends a patient's authorization to someone else's GA (see Security).
- Epic-shaped code that has to be rewritten for the next vendor.
- Breaking the owner's live install: sources connected with the owner's own registration keep syncing.

## Approaches considered

1. **One standard SMART flow, plus an operator's table of registrations (chosen).** Every connection runs the standard SMART standalone launch (discovery, PKCE, `offline_access`) through the operator's relay. Each install keeps its long-term credential locally: a per-install key from dynamic client registration where the vendor offers it (Epic), else a refresh token. A vendor is a table row plus directory entries, not new code. A vendor not in the table falls back to the user's own registration.
2. Epic first, other vendors later. Faster to a first result, but Epic-shaped and rewritten when the second vendor arrives. Rejected.
3. UDAP dynamic registration everywhere. It needs a certificate from a trust community per install, doesn't yet cover public clients, and few EHRs support it for patient apps. Rejected.

The owner picked 1, delivered in the order Epic, then Oracle Health, then the rest.

## Design

### Roles

- **Operator:** whoever registers GA with providers. Holds a client ID per vendor (and per environment: sandbox and production), hosts a relay page, and publishes an **operator file**. The owner is the default operator. A user who registers their own app is an operator of one.
- **User:** runs GA. Chooses one operator file (the default, another operator's, or their own). Holds every token and key for their own record.

### Operator file

A public JSON document, loaded from a path or an https URL. It holds no secret.

```json
{
  "name": "Operator display name",
  "relay": "https://operator.example/ga-relay/",
  "registrations": [
    { "vendor": "epic", "environment": "production", "clientId": "…", "dynamicRegistration": true, "scopes": "…" },
    { "vendor": "epic", "environment": "sandbox", "clientId": "…", "dynamicRegistration": true },
    { "vendor": "oracle", "environment": "production", "clientId": "…" }
  ]
}
```

- `scopes` (per registration): the exact scope string to request, because vendors differ (Epic grants no wildcards and only the APIs the operator registered; others use SMART v2 forms). Absent: GA's read-only default for that vendor. (Builder's call, from the builder check.)
- `ga operator use` **pins a copy** of the file and records where it came from; later sign-ins never re-read the URL, so an operator cannot silently move a user's relay. `ga operator update` fetches the new version, shows what changed (a relay change prominently) and applies it only on the user's yes. The default operator's file updates with GA itself. (Builder's call, from the builder check.)
- The upstream repo ships the owner's file as the default (`config/operator.json`). `ga operator use <path | url>` switches; `ga operator check [<path | url>]` validates the file (schema, relay reachable, each client ID accepted by that vendor's sandbox where one exists) so a mistake shows up before users hit it.
- A user's own registration is the same shape with their own client ID and, if they have one, their own relay or their own https callback (today's `--client-id` and `--redirect-uri`).

### Relay page

A static page in the GA repo (`relay/`), deployable by any operator to any static host (GitHub Pages, S3, Cloudflare Pages). No server code, no storage, no analytics, no third-party scripts.

- GA builds the OAuth `state` as `<random>.<destination>`: the destination is the callback of the user's own GA (`http://127.0.0.1:<port>/callback` on a laptop, `https://<their host>/callback` in their cloud). GA keeps the full state and PKCE verifier and checks the state on return.
- The page reads `code`, `state` (or `error`) from the query, shows **"Send this sign-in to `<destination>`?"** with the full destination, and forwards only on a click. The prompt comes once per hospital sign-in, never on syncs; "Always send to this address" remembers the destination in that browser only (the relay origin's local storage, nothing sent anywhere), so a user's later sign-ins to their own GA skip it while a different destination still asks. An optional operator allowlist (a static JSON beside the page) can restrict destinations; default: loopback addresses and any https address.
- It forwards the query unchanged and never sends it anywhere else. The static host's access logs may record the one-time code: it is useless without the PKCE verifier that never leaves the user's GA, and expires in minutes. Document this.

### Connecting a hospital (`ga connect`, chat `hospital_connect`)

1. Resolve the hospital to a FHIR base and a vendor: from the hospital directory, or for a raw URL from `CapabilityStatement.software.name` (override `--vendor`).
2. Pick the operator's registration for that vendor and environment. None: tell the user this operator has no registration for the vendor and point to registering their own (today's path, generalised beyond Epic).
3. Discover endpoints from `.well-known/smart-configuration`.
4. Authorize: public client, PKCE S256, scopes as today (read-only, `launch/patient`, `offline_access`), `redirect_uri` = the operator's relay, `state` as above. A user's own confidential registration keeps today's `private_key_jwt`.
5. Exchange the code for tokens at the user's GA (the laptop listener or the gateway's `/callback`).
6. Keep a long-term credential locally:
   - **Dynamic registration (Epic):** GA makes a per-install key pair, registers it with the hospital using the first access token, and stores the returned client ID. Later tokens come from signed JWT requests with that key; no refresh token and no browser step.
   - **Otherwise:** the refresh token, encrypted at rest as today. A vendor that gives none means the source needs a new sign-in when access lapses; the existing source status and `portalWarning` say so.
7. Then the existing dry run, enable and sync flow, unchanged.

Each source record stores how it was connected (operator file identity, vendor, registration kind), so syncs use the right credential, and the owner's existing sources (own Epic registration) keep working untouched.

### Hospital directory

Replace `config/epic-endpoints.json` with `config/endpoints.json`: entries `{ name, state, fhirBase, vendor }`, built by a script from each vendor's published endpoint list (the ONC (g)(10) rule requires certified EHRs to publish them). Epic's comes from its Brands list as today. Name search covers every vendor.

### Default operator

The owner registers a **new** public Epic app for the default operator (decided 2026-12-11; dynamic registration on, patient audience, automatic distribution, read-only R4 APIs) and with Oracle Health, and deploys the relay. Their operator file ships as the default. The consent screen shows the operator's app name, so the owner is the developer of record for those registrations.

The owner's existing Epic app (confidential, `private_key_jwt`, Tailscale `/callback`, `.ga/smart/app.json`) becomes that install's **own registration**: the hospitals already connected through it keep syncing with it, untouched. New connects use the install's chosen operator; `app.json` is read as an operator of one, so other users who registered their own app keep working the same way.

### Docs

- `docs/operators.md`: how to become an operator: register with each vendor (field-by-field, like `epic-setup.md` today), deploy the relay, publish and check the operator file.
- `docs/hospital-portals.md`: the default path no longer mentions app registration; registering your own app moves to an "Optional" section.
- AGENTS.md and chat-app docs updated for the new connect flow.

## Security

- **Forwarding abuse.** An attacker could start a sign-in with the operator's client ID and their own GA as destination, then send the link to a patient. The confirm step showing the full destination, and the optional allowlist, are the defence. The consent screen names the operator's app, so the destination is the only thing a patient can check; the page must make it prominent.
- The relay sees only a one-time code and state. Tokens, keys and records exist only in the user's GA.
- Public clients cannot prove who they are; PKCE plus per-install keys (where offered) bind tokens to the install.
- The operator file is public data. A user loading another operator's file trusts that operator's relay with the sign-in step only.

## Verify before building (test registrations, no patient data)

1. Epic: what the parent app must be for dynamic registration (public or confidential, JWKS needed or not), the exact registration call and token grant, how long a dynamically registered client lasts, and whether production accepts the relay and loopback addresses.
2. Oracle Health: whether a patient app can be a public client with `offline_access`, refresh token lifetime, the tenant model (one client ID across Millennium sites?), and whether the relay is accepted as redirect.
3. Each vendor's published endpoint list: format and how to tell the vendor.

Findings go in a spike note; a finding that breaks this design comes back to the owner before code.

## Delivery order

1. Verification above.
2. Epic: operator file, relay, public-client connect with dynamic registration, per-source credential kind, default operator.
3. Oracle Health: refresh-token credential, directory entries, vendor detection.
4. Remaining vendors with patient-facing developer programs (athenahealth, MEDITECH and others), each a table row and directory entries.

## Scope of the first plan

The first implementation plan covers delivery steps 1 and 2 (verification and Epic), with the vendor-neutral seams (operator file, relay, credential kind per source, vendor detection) specified from Epic alone. Oracle Health and later vendors get their own plan after the verification findings. (Builder's call, from the builder check.)

## Left to the builder

- Exact file names and CLI flags beyond those named here, the relay page's look, the endpoint-list script's sources for vendors after Oracle, how `ga operator check` tests a client ID per vendor.
