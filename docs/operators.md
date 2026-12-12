# Operators: shared hospital registrations

Back to [Hospital portals](hospital-portals.md). You need this page only if you run a registration for others. To connect your own hospitals, see [Hospital portals](hospital-portals.md); GA ships a default operator.

An **operator** is a person or group that registers one app with a hospital vendor and publishes a small JSON file so everyone's GA can use it. A new user then connects a hospital with `ga connect "<hospital>"` and registers nothing. The operator runs no server and holds no patient data: tokens and records stay on each person's own GA. The only operator-side pieces are the vendor registration and one static page, the **relay**.

## How a sign-in works

Epic accepts only a fixed list of return addresses, and a person's GA has no fixed public address. The relay solves this: it is one static page registered with the vendor as the return address. After the hospital login it forwards the browser, with the one-time `code` and `state`, to the `/callback` address of the person's own GA, which is encoded in `state`. GA then trades the code for a token (PKCE, public client, no secret).

On Epic, a public client gets no refresh token. So after the first sign-in GA registers itself as a dynamic client for that install, with its own private key (kept in the install), and every later token comes from that key. No new sign-in is needed. If registration fails, GA prints a warning and the source needs a new sign-in.

## 1. Register with Epic

Create the app on https://fhir.epic.com as in [epic-setup.md](epic-setup.md), with these differences:

| Field | Value |
|---|---|
| Application Audience | **Patients** |
| Endpoint URI | the relay's address (step 2), and `http://localhost:8765/callback` for the sandbox |
| Is Confidential Client | **off** (public client, PKCE) |
| Can Register Dynamic Clients | **on** |
| How dynamic clients request an access token | **JWT Bearer** |
| SMART Scope Version | **SMART v1** |
| Incoming APIs | the R4 `.Read` and `.Search` list in epic-setup.md |
| JWK Set URLs, client secret | not needed |

Epic then shows a Client ID (production) and a Non-Production Client ID (sandbox). A new production client ID can take days to weeks to reach each hospital; until then sign-in there may fail.

## 2. Deploy the relay

`relay/` is two static files (`index.html`, `relay.js`) plus an optional `allow.json`; serve the folder over HTTPS from any static host. For GitHub Pages, publish the folder with a GitHub Actions workflow (upload `relay/` as the Pages artifact). The relay's address is the folder's URL, for example `https://<user>.github.io/<repo>/relay/`. Register exactly that URL with Epic. (`relay.d.ts` is a TypeScript declaration for the tests; it is not deployed.) Sandbox sign-ins also go through the relay: use the sandbox registration with `ga connect` and no `--client-id`.

The page stores nothing except the visitor's "always send" list in that browser's `localStorage`, loads nothing from elsewhere, refuses to run inside a frame, and makes no request except an optional `allow.json` beside it.

Optional `relay/allow.json` limits where the relay may forward:

```json
{ "patterns": ["https://*.example.ts.net/callback"] }
```

A pattern is a full URL; `*` matches within one host label (no dots or slashes). With the file present, any other destination is refused. Without it, any `https` callback (or loopback `http`) is allowed, after the visitor confirms.

## 3. Publish the operator file

```json
{
  "name": "My operator",
  "relay": "https://<user>.github.io/<repo>/relay/",
  "registrations": [
    { "vendor": "epic", "environment": "production", "clientId": "<Client ID>", "dynamicRegistration": true },
    { "vendor": "epic", "environment": "sandbox", "clientId": "<Non-Production Client ID>", "dynamicRegistration": true }
  ]
}
```

Only `epic` is supported as a vendor so far. Host the file at an `https` URL. Check it before announcing it:

```sh
ga operator check <path|url>   # schema, and that the relay answers 200
```

Users pin it with `ga operator use <url>`, see it with `ga operator show`, and take your later edits with `ga operator update` (it lists the changes; `--yes` applies them). Pinning a file is how a person chooses to trust an operator: the file names the relay that receives their sign-in.

## Which registration GA uses

1. The pinned operator file (`.ga/smart/operator.json`), if there is one.
2. Else the person's own app (`.ga/smart/app.json` with a `clientId`; `--client-id` still works): see [epic-setup.md](epic-setup.md).
3. Else the shipped default operator (`config/operator.json`).

A hospital vendor the chosen operator does not cover fails with a message pointing to your own registration.

## What the relay and its host can see

- **Host logs.** A static host's access logs may hold the full return URL, including the one-time authorization code. A code works once, is short-lived, and needs the PKCE verifier, which only the GA that started the sign-in holds. A logged code cannot be turned into a token by anyone else.
- **Forwarding abuse.** An attacker can start a sign-in from their own GA and trick you into completing it. Their GA holds the verifier, so if you press Send to the attacker's address, the code is exchanged there and, on Epic, registers the attacker's own dynamic client: lasting read access to your record. Two defences: the relay does not forward silently (it shows "Send this sign-in to `<destination>`?", and you press Send only when the address is your own GA's), and an operator can add `allow.json` to limit destinations. "Always send to this address" skips the prompt for that address in that browser. The prompt appears once per hospital sign-in, never on syncs. An operator who wants a hard limit adds `allow.json`.
- **Nothing stored or loaded.** The relay keeps no data on the server, and loads no script, font or image from elsewhere.
