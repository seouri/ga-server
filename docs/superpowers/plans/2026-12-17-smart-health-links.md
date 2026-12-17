# SMART Health Links Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every GA share is also a SMART Health Link (HL7 SHL STU1): a manifest and an encrypted FHIR Bundle served by the gateway under the share's token.

**Architecture:** A new `src/share/shl.ts` holds the pure parts: key derivation, the payload and link, and a streaming JWE writer. `src/share/server.ts` routes `/s/<token>/shl` (the manifest) and `/s/<token>/shl/file/<id>` (the location) and writes the Bundle through the same entry loop as `/download/records.json`. The CLI, the chat tools and the QR code show the combined link.

**Tech Stack:** TypeScript on Node (run directly as `.ts`), `node:crypto` AES-256-GCM, `jose` 6.2.15 (tests only, to decrypt), vitest (`npm test`).

**Spec:** docs/superpowers/specs/2026-12-17-smart-health-links-design.md

## Global Constraints

- Payload: `url` = `<baseUrl>/s/<token>/shl`, at most 128 characters, otherwise no SHL for that share (`undefined`, never a throw). `key` = base64url of HMAC-SHA256(key = token, data = "ga-shl-key") (43 characters). `exp` = epoch seconds of `share.expires`, only when it is set. `flag` = `"L"`. `label` = `share.label` cut to 80 characters.
- Link = `<baseUrl>/s/<token>#shlink:/<base64url(minified JSON payload)>`.
- Manifest: `POST`, JSON body with `recipient` (a non-empty string, else 400). The reply is `application/json`: `{"status":"can-change","files":[{"contentType":"application/fhir+json","location":"<baseUrl>/s/<token>/shl/file/<id>"}]}`.
- A location id is random (32 bytes, base64url), lives at most 1 hour, and only works with the share that issued it. An unknown or expired id gets 404.
- JWE: compact form. Protected header exactly `{"alg":"dir","enc":"A256GCM","cty":"application/fhir+json"}`, empty encrypted key, a fresh 12-byte IV per response, AAD = ASCII of the base64url header. Response `Content-Type: application/jose`.
- An unknown, revoked or expired token on any `/shl` route gets 404 and counts toward the existing failure limiter (429).
- `/shl` routes add `Access-Control-Allow-Origin: *`. `OPTIONS` on them returns 204 with `Access-Control-Allow-Methods: GET, POST` and `Access-Control-Allow-Headers: Content-Type`.
- Log: each location GET logs `{kind:'download', detail:'SHL: <recipient>'}`. The recipient has control characters removed and is cut to 100 characters. The manifest is not logged.
- `passcode` and `embeddedLengthMax` are ignored. No `P` or `U` flag, no `embedded`.
- No PHI in tests or fixtures (synthetic records only). Run the unit suite with `npm test`, never a bare `npx vitest run`.

## Review Focus

1. A share with Apple Health pages (`s.applePages`): the encrypted file must include them and must stream, not buffer. Task 2 tests a Scoped with `applePages`.
2. A share revoked after its manifest was fetched: the location must 404 (re-check the share at GET time, not only at POST). Task 2 tests this.
3. A body that isn't JSON, or a `recipient` that isn't a string: 400, never 500. Task 2 tests this.
4. A recipient name with newlines or control characters must not forge log lines. Task 2 checks that the logged detail is clean.
5. A baseUrl long enough that `url` passes 128 characters: the share still works and the CLI says the SHL is unavailable. Task 1 tests `shlLink` returning `undefined`, and Task 3 prints the notice.

---

### Task 1: SHL building blocks

**Files:**
- Create: `src/share/shl.ts`
- Test: `tests/share-shl.test.ts`

**Interfaces:**
- Produces:
  - `shlKey(token: string): Buffer` (32 bytes).
  - `shlLink(share: Share, token: string): string | undefined`.
  - `jweWriter(key: Buffer, write: (s: string) => Promise<void>): { update(chunk: string): Promise<void>; final(): Promise<void> }`. It writes the header, the empty key and the IV first, then streams the ciphertext as base64url, carrying leftover bytes so each written piece encodes a multiple of 3 bytes, then writes `.` and the tag.

- [ ] **Step 1: Write the failing tests**

```ts
test('the link is the share page with an SHL payload after the fragment', () => {
  const { share, token } = createShare(dir, { audience: 'doctor', label: 'x'.repeat(100), patientId: 'p', baseUrl: 'https://ga.example' });
  const link = shlLink(share, token)!;
  expect(link.startsWith(`https://ga.example/s/${token}#shlink:/`)).toBe(true);
  const p = JSON.parse(Buffer.from(link.split('#shlink:/')[1], 'base64url').toString());
  expect(p).toEqual({ url: `https://ga.example/s/${token}/shl`, key: shlKey(token).toString('base64url'), exp: Math.floor(Date.parse(share.expires!) / 1000), flag: 'L', label: 'x'.repeat(80) });
  expect(p.key).toHaveLength(43);
});
test('no exp for a share that never expires', ...) // family share with expires 'never': payload has no exp
test('no SHL when the manifest url would pass 128 characters', ...) // baseUrl 'https://' + 'a'.repeat(80) + '.example' → undefined
test('jweWriter output decrypts with jose to the written text', async () => {
  // write 'x'.repeat(100_001) in uneven chunks (1, 2, 50_000, rest), join output, compactDecrypt(out, key)
  // expect plaintext equal, protectedHeader toEqual {alg:'dir',enc:'A256GCM',cty:'application/fhir+json'}
});
test('two encryptions use different IVs', ...) // third JWE segment differs
```

- [ ] **Step 2: Run the tests and watch them fail**

Run: `npx vitest run --project unit tests/share-shl.test.ts`
Expected: FAIL (`Cannot find module '../src/share/shl.ts'`).

- [ ] **Step 3: Implement `src/share/shl.ts`** with the three exports above, using `createHmac`, `createCipheriv('aes-256-gcm', key, iv)` and `cipher.setAAD(Buffer.from(headerB64))`.

- [ ] **Step 4: Run the tests and watch them pass**

Run: `npx vitest run --project unit tests/share-shl.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

`git add src/share/shl.ts tests/share-shl.test.ts && git -c user.email=seouri@gmail.com commit -m "feat(share): SMART Health Link payload, key and streaming JWE"`

### Task 2: Manifest and location routes

**Files:**
- Modify: `src/share/server.ts` (`shareHandler`, `streamBundle`)
- Test: `tests/share-server.test.ts` (reuse its `start`, `share` and `logs` helpers)

**Interfaces:**
- Consumes: `shlKey`, `jweWriter` from Task 1.
- Produces: the routes in Global Constraints. `streamBundle` is split so the entry loop takes a `put(s: string): Promise<void>`. Plain JSON and JWE share it. The loop keeps its `res.destroyed` stop and its Apple paging.

- [ ] **Step 1: Write the failing tests** in `tests/share-server.test.ts`:

```ts
const manifest = (token: string, body: unknown = { recipient: 'Test Clinic' }) =>
  fetch(`${base}/s/${token}/shl`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

test('an SHL app gets the same Bundle as records.json, encrypted', async () => {
  // start(); const { token } = share();
  // m = await manifest(token): status 200, json {status:'can-change', files:[{contentType:'application/fhir+json', location}]}
  // location starts with `http://share.example/s/${token}/shl/file/`; fetch base + its path
  // content-type 'application/jose'; compactDecrypt(text, shlKey(token)) → JSON equals the JSON of GET /s/<token>/download/records.json
  // logs contain {kind:'download', detail:'SHL: Test Clinic'}; the manifest POST added no log entry
});
test('Apple pages are in the encrypted Bundle', ...) // start({ load: async () => ({ ...scoped, applePages: async function* () { yield [appleObs]; } }) }); decrypted entries include appleObs id
test('no recipient, a non-string recipient or a non-JSON body is 400', ...) // {} → 400; {recipient: 5} → 400; body 'not json' → 400
test('a revoked or unknown share: manifest and location are 404', ...) // fetch the manifest, revokeShare, location → 404; manifest for an unknown token → 404
test('a location from another share or older than an hour is 404', ...) // location path with share B's token → 404; vi.setSystemTime(+61 min) or the deps.now override → 404
test('the recipient is logged without control characters, at most 100 characters', ...) // 'A\nB\u0007' + 'c'.repeat(200) → detail 'SHL: AB' + 'c' cut so recipient is 100 chars
test('CORS: preflight 204 and allow-origin on the manifest', ...) // OPTIONS /s/<token>/shl → 204, allow-methods 'GET, POST', allow-headers 'Content-Type'; the manifest reply has allow-origin '*'
```

- [ ] **Step 2: Run and watch them fail**

Run: `npx vitest run --project unit tests/share-server.test.ts`
Expected: the new tests FAIL (404 on `/shl`). The existing tests pass.

- [ ] **Step 3: Implement in `shareHandler`.** Recognize `POST /shl`, `GET /shl/file/<id>` and `OPTIONS` on both before the existing `known` check. Every other method and path combination keeps returning 404. Keep location ids in a `Map<id, {shareId, recipient, until}>` inside `shareHandler`, cap it at 10,000 entries (drop the oldest), and drop expired entries on each use. Use the existing `readBody` for the POST (20 KiB limit). The location URL uses `share.baseUrl`.

- [ ] **Step 4: Run and watch them pass**

Run: `npx vitest run --project unit tests/share-server.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

`git -c user.email=seouri@gmail.com commit -am "feat(share): SMART Health Link manifest and encrypted file routes"` (also `git add` the test changes).

### Task 3: Show the link, and docs

**Files:**
- Modify: `src/share/cli.ts` (`printLink`), `src/share/server.ts` (`/qr` route), `src/tools/shares.ts` (`share_create` run result, `share_list` rows), `src/gateway/pages.ts` (`confirmDone`), `docs/sharing.md`, `AGENTS.md` ("Sharing")
- Test: `tests/tools-shares.test.ts`, `tests/share-server.test.ts`

**Interfaces:**
- Consumes: `shlLink(share, token)` from Task 1.
- Produces:
  - `share_create`'s confirmed result adds `smartHealthLink`, and its `qr` encodes that link.
  - `share_list` rows add `smartHealthLink` when the share is active and the token is readable (`tokenOf`).
  - `confirmDone` takes an optional `shl` and shows it as a second line, "SMART Health Link (for clinic apps): …".

- [ ] **Step 1: Write the failing tests**
  - In tools-shares: after confirming a share, the result's `smartHealthLink` equals `shlLink(share, token)`, and `share_list` rows carry the same value.
  - In share-server: `GET /s/<token>/qr` still returns 200. Mock `renderQr`'s input through its module, or decode the SVG if a QR decoder is already a dev dependency; otherwise assert only status and content type, and the reviewer checks the call by reading the code.

- [ ] **Step 2: Run and watch them fail**

Run: `npx vitest run --project unit tests/tools-shares.test.ts tests/share-server.test.ts`
Expected: the new assertions FAIL.

- [ ] **Step 3: Implement.**
  - `printLink`: after the page URL, print `SMART Health Link (for clinic apps): <link>`, or, when `shlLink` returns undefined, `No SMART Health Link: this GA's address is too long for one.` The terminal QR encodes the SHL link when there is one.
  - `/qr`: encode `shlLink(...) ?? page link`.
  - Docs: one paragraph each. Cover what an SHL is, that every share is one, that the clinic's app fetches an encrypted copy of what the share page shows, that revoke or expiry ends it, and that the access log names the app's recipient. AGENTS.md gets one line under "Sharing".

- [ ] **Step 4: Run the whole unit suite and the type check**

Run: `npm test && npx tsc --noEmit`
Expected: all pass, tsc clean.

- [ ] **Step 5: Commit**

`git -c user.email=seouri@gmail.com commit -am "feat(share): show the SMART Health Link in the CLI, QR code and chat tools; docs"`
