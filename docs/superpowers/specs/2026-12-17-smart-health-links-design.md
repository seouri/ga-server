# SMART Health Links for shares (short design)

Approved by the owner 2026-12-17 ("Proceed").

## Why

The owner wants hospitals and other organizations to be able to pull a person's GA data. Epic's EHR does not act as a SMART client to a patient's own server, and no public source shows Epic accepting SMART Health Links (SHL) yet. Intake apps, clinic viewers and research tools do speak SHL, and CMS's "Kill the Clipboard" pledge names it. SHL is also the smallest standard GA can offer, because GA's existing shares already do the hard parts: a 256-bit secret link, scope, never-shared rules, expiry, revoke, access log and a streamed FHIR Bundle.

## Goals

- Every share (`ga share`, chat `share_create`) is also an SHL, per the HL7 SMART Health Links spec (SMART Health Cards and Links IG, STU1).
- One link serves both kinds of reader: `<baseUrl>/s/<token>#shlink:/<payload>`. A person scanning it opens today's share page, because the fragment never reaches the server. An SHL app reads the payload.
- The SHL ends when the share ends (revoked or expired: the manifest returns 404).

## Non-goals

- Passcode (flag `P`): the share page has no passcode, so a passcode on the SHL alone would protect nothing.
- `U` flag (direct file), `embedded` content, SMART Health Cards, `application/smart-api-access`, a GA FHIR API.
- Any change to what a share contains.

## Anti-goals

- A big share (Apple Health) buffered whole in memory: the encrypted file streams like `/download/records.json` does today.
- Anything in the payload or logs beyond what a share link already reveals.

## Approaches considered

1. **Every share is also an SHL, with the share page as the viewer prefix** (chosen). Nothing new to create, list or revoke.
2. A separate SHL-only share kind with its own token and passcode. It duplicates all of the share machinery, and its passcode would be undone by the share page.
3. GA as a SMART on FHIR server. This is much larger work, and receivers would have to register dynamically with every GA install. It was left for later.

## Design

- **Payload** (minified JSON, base64url, after `shlink:/`):
  - `url` = `<baseUrl>/s/<token>/shl`. The spec requires at most 128 characters. If a baseUrl makes it longer, GA leaves out the SHL for that share and says so, instead of failing the share.
  - `key` = 32 bytes, base64url (43 characters), derived from the token as HMAC-SHA256(token, "ga-shl-key"). Nothing new is stored, and existing shares get an SHL too. Anyone holding the token can already read the plaintext page, so this leaks nothing new.
  - `exp` = the share's expiry in epoch seconds, if it has one.
  - `flag` = `L`.
  - `label` = the share's label, cut to 80 characters.
- **Manifest** `POST /s/<token>/shl` takes `application/json` with `recipient` (required: 400 if it is missing). The reply:

  ```
  { status: "can-change", files: [{ contentType: "application/fhir+json", location }] }
  ```

  `passcode` and `embeddedLengthMax` are ignored. An unknown, revoked or expired token gets 404, and failures count toward the existing limiter (429).
- **Location** `GET /s/<token>/shl/file/<id>`. `<id>` is random, kept in memory for at most 1 hour and tied to the share. It replies with `application/jose`: a compact JWE with `{"alg":"dir","enc":"A256GCM","cty":"application/fhir+json"}`, a fresh 12-byte IV, and the AAD set to the encoded protected header. The ciphertext streams as base64url while the same entries as `/download/records.json` are written, and the tag comes last. Restarting the gateway clears the location ids, and the client then fetches the manifest again, as the spec allows.
- **Log:** each location fetch is a share `download` with detail `SHL: <recipient>` (control characters stripped, cut to 100 characters). The manifest itself is not logged.
- **CORS:** the `/shl` routes send `Access-Control-Allow-Origin: *` and answer an OPTIONS preflight (POST, `Content-Type`). Browser viewers need this, and the data is encrypted and needs the token anyway.
- **Where people see it:**
  - CLI `ga share` and `ga shares show` print a "SMART Health Link" line under the share link.
  - The QR code (the terminal one and `/s/<token>/qr`) encodes the combined link.
  - `share_create` (the confirm page) and `share_list` results carry `smartHealthLink`.
  - docs/sharing.md and AGENTS.md "Sharing" get one short paragraph each.

## Left to the builder

- Where the SHL code lives: a new `src/share/shl.ts` next to `server.ts` is my call.
- Whether `contentType` carries `fhirVersion=4.0.1`: follow the spec text.
- The location-id map's size cap.
- Tests: a round trip that decrypts with `jose` `compactDecrypt` and gets the same Bundle as `/download/records.json`; 404 after revoke; 400 with no recipient; a location older than an hour refused; CORS preflight.
