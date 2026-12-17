# Operators: shared hospital registrations

You need this page only if you run a shared registration for others. To connect your own hospitals, see [Hospital portals](hospital-portals.md); GA ships with a default operator.

An **operator** is a person or group that registers one app with a hospital vendor and publishes a small JSON file so that any GA installation can use it. A new user then connects a hospital with `ga connect "<hospital>"`, without registering an app. The operator runs no server and holds no patient data: tokens and records stay in each person's own GA. The operator maintains just two things: the vendor registration and one static page, the **relay**.

## How a sign-in works

A vendor accepts only a fixed list of return addresses, and a person's GA has no fixed public address. The relay solves this: it is a single static page, registered with the vendor as the return address. After the hospital sign-in, it sends the browser, with the one-time `code` and `state`, to the `/callback` address encoded in `state`, on the person's own GA. GA then exchanges the code for an access token (PKCE, public client, no secret).

On Epic, a public client gets no refresh token. Instead, after the first sign-in, GA registers the installation as a dynamic client with its own private key, which stays in that installation, and obtains every later token with that key. No further sign-in is needed. If registration fails, GA prints a warning, and the source needs a new sign-in.

On Oracle Health, the public client gets a refresh token (`offline_access`), which GA keeps, encrypted, in the installation. It lasts until it goes unused for three months; the daily sync keeps it in use.

## 1. Register with Epic

Create the app on https://fhir.epic.com following [epic-setup.md](epic-setup.md), with these differences:

| Field | Value |
|---|---|
| Application Audience | **Patients** |
| Endpoint URI | the relay's address (step 3), and `http://localhost:8765/callback` for the sandbox |
| Is Confidential Client | **off** (public client, PKCE) |
| Can Register Dynamic Clients | **on** |
| How dynamic clients request an access token | **JWT Bearer** |
| SMART Scope Version | **SMART v1** |
| Incoming APIs | the R4 `.Read` and `.Search` list in epic-setup.md |
| JWK Set URLs, client secret | not needed |

Epic then shows a Client ID (production) and a Non-Production Client ID (sandbox). A new production client ID can take days to weeks to reach each hospital; until it does, sign-in at that hospital may fail.

## 2. Register with Oracle Health

Create the app in Oracle's Code Console (https://code-console.cerner.com, a free CernerCare account; accept the Terms and Conditions for Oracle Health APIs):

| Field | Value |
|---|---|
| Application Type | **Patient** |
| Type of Access | **Offline** (gives a refresh token) |
| Application Privacy | **Public** (no secret) |
| Redirect URI | the relay's address (step 3), exactly, with its trailing slash |
| SMART Launch URI | not used (GA uses standalone launch); if the form requires one, use the relay's address |
| Product Family | **Millennium** |
| FHIR Spec | **R4** |
| APIs | patient read (R4) for AllergyIntolerance, Binary, CarePlan, CareTeam, Condition, Device, DiagnosticReport, DocumentReference, Encounter, Goal, Immunization, MedicationRequest, Observation, Patient, Procedure, Provenance, ServiceRequest |

Code Console then shows a Client ID; it works in Oracle's sandbox, and a registered patient app is provisioned for every Oracle Health patient endpoint. GA asks only for the patient scopes a server advertises (SMART v1 `.read`, else v2 `.rs`), so the types Oracle does not offer (Location, Medication, Organization, Practitioner, PractitionerRole) are left out automatically.

The consent screen names your app only after Oracle verifies your app's website domain (a DNS TXT record from Code Console). Until then it says "Unknown Application"; sign-in works either way. A `github.io` address cannot carry the record, so use a domain you control for the app's website.

## 3. Deploy the relay

The relay is two static files in `relay/`: `index.html` and `relay.js`, plus an optional `allow.json`. Serve that folder over HTTPS from any static host. On GitHub Pages, deploy it with a GitHub Actions workflow, as `.github/workflows/relay-pages.yml` does: it copies those files into the Pages artifact. The relay's address is the folder's URL, for example `https://<user>.github.io/<repo>/relay/`; register exactly that URL with each vendor, including the trailing slash (GA refuses a folder URL without one, because the page loads its files relative to its own address; a URL ending in `.html` also works). `relay/relay.d.ts` is a TypeScript declaration used only by the tests and is not deployed. Sign-ins to a vendor's sandbox also go through the relay whenever GA uses the operator's registration (see [Which registration GA uses](#which-registration-ga-uses)).

The page stores nothing except the visitor's "Always send" list in that browser's `localStorage`. It loads nothing from other sites, refuses to run inside a frame, and requests nothing except `allow.json` from the same folder.

An optional `relay/allow.json` limits where the relay may forward sign-ins:

```json
{ "patterns": ["https://*.example.ts.net/callback"] }
```

A pattern is a full URL; `*` matches within one host label (no dots or slashes). With the file present, the relay refuses every other destination. Without it, the relay forwards to any `https` callback address, or a loopback `http` one, once the visitor confirms. The host must answer HTTP 404 for a missing `allow.json`: if it answers anything else (for example, a host that serves `index.html` with status 200 or answers 403), or if the file cannot be parsed, the relay refuses every sign-in. On such a host, deploy an `allow.json`.

## 4. Publish the operator file

```json
{
  "name": "My operator",
  "relay": "https://<user>.github.io/<repo>/relay/",
  "registrations": [
    { "vendor": "epic", "environment": "production", "clientId": "<Client ID>", "dynamicRegistration": true },
    { "vendor": "epic", "environment": "sandbox", "clientId": "<Non-Production Client ID>", "dynamicRegistration": true },
    { "vendor": "oracle", "environment": "sandbox", "clientId": "<Code Console Client ID>" }
  ]
}
```

Supported vendors: `epic` and `oracle` (Oracle Health Millennium). GA treats Oracle's sandbox tenant as `sandbox` and every other Oracle hospital as `production`; add an `oracle` `production` entry once a sign-in at a real Oracle hospital works. Host the file at an `https` URL, and check it before you publish its URL:

```sh
ga operator check <path|url>   # validates the file and checks that the relay returns HTTP 200
```

Users pin the file with `ga operator use <url>`, view it with `ga operator show`, and review your later changes with `ga operator update`, which lists them; `ga operator update --yes` applies them. Pinning the file means trusting its operator: the file names the relay that receives the person's sign-ins.

## Which registration GA uses

1. The pinned operator file (`.ga/smart/operator.json`), if there is one.
2. Otherwise, the person's own app (`.ga/smart/app.json` with a `clientId`; `--client-id` still works): see [epic-setup.md](epic-setup.md). It covers Epic hospitals only, unless `app.json` names its `"vendor"` (`"oracle"`).
3. Otherwise, the shipped default operator (`config/operator.json`).

If the chosen operator does not cover a hospital's vendor, `ga connect` stops with a message that points to registering your own app.

## What the relay and its host can see

- **Host logs.** A static host's access logs may record the full return URL, including the one-time authorization code. A code works only once, expires quickly, and requires the PKCE verifier, which only the GA that started the sign-in holds. No one else can exchange a logged code for a token.
- **Forwarding abuse.** An attacker can start a sign-in from their own GA and trick you into completing it. Their GA holds the verifier, so if you press Send for the attacker's address, the code is exchanged there and, on Epic, registers the attacker's own dynamic client (on Oracle Health, hands them a refresh token): lasting read access to your record. The relay asks before it forwards: it shows "Send this sign-in to `<destination>`?", and you should press Send only when the address is your own GA's. The prompt appears once per hospital sign-in, never on syncs; "Always send to this address" skips it for that address in that browser. An operator who wants a hard limit on destinations adds `allow.json`.
- **Nothing stored or loaded.** The relay stores no data on the server and loads no scripts, fonts or images from other sites.
