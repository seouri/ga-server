# GA from chat apps

Use GA from claude.ai, ChatGPT, Gemini, Grok, Grok Bot or Claude Code on another machine. After the one-time setup below, nothing needs Terminal.

Back to the [README](../README.md).

## One-time setup

1. Tailscale: install it from [tailscale.com/download](https://tailscale.com/download), then turn on MagicDNS and HTTPS certificates and allow Funnel, as in [Sharing](sharing.md#turning-on-links).
2. Put your public address in `.env` (gitignored), then restart:

   ```sh
   echo 'GA_PUBLIC_URL=https://<machine>.<tailnet>.ts.net' >> .env
   docker compose up -d
   ```

   Without `GA_PUBLIC_URL`, `ga-gateway` serves only share pages and `/callback`.
3. Turn on Funnel (you run this, GA never does). One route `/` now serves everything, including the hospital login return `/callback`:

   ```sh
   tailscale funnel --bg 8110
   ```

   If you earlier routed `/callback` to port 8765, remove that route first: `tailscale funnel --set-path /callback off`. `tailscale funnel reset` clears every route; then run the line above.
4. Create your passkey (the `ga` command doesn't read `.env`, so give the address here too). This prints a one-time link (valid 24 hours); open it on your phone:

   ```sh
   GA_PUBLIC_URL=https://<machine>.<tailnet>.ts.net ga passkey link
   ```

5. In the chat app, add a custom connector with the URL `https://<machine>.<tailnet>.ts.net/mcp`. The app sends you to GA's login page: sign in with your passkey and approve the app. The page names the app, the address that will receive access and when the app registered: approve it only if you just clicked Connect yourself.

Only you get in: every call needs your login. See which apps are connected and cut one off:

```sh
ga apps
ga apps disconnect <clientId>
```

Or use `connected_apps` and `disconnect_app` in chat. Only apps you approved are listed; a registration never approved is deleted after a day. Every remote call is logged locally (tool, app, time; never the content).

## What you can do in chat

Read tools (`health_summary`, `lab_results`, `current_medications`, `current_problems`, `allergies`, `vitals`, `notes_search`, `fhir_search`, `fhir_read`, `vaccine_gaps`, `cardiovascular_risk_10yr`, `liver_fibrosis_risk`, `concepts_to_review`, `health_maintenance`, `whats_new`) plus:

| Area | Tools |
|---|---|
| Hospitals | `hospital_connect` (returns the MyChart login link), `hospital_status`, `hospital_enable`, `hospital_sync`, `hospital_disconnect` |
| Shares | `share_create`, `share_list`, `share_log`, `share_revoke` |
| Imports | `upload_link`, `import_file`, `import_status`, `ga_import` |
| Apps | `connected_apps`, `disconnect_app` |
| Concepts | `map_concept` (maps a source term to a standard code; to correct one, call it again) |
| Health maintenance | `postpone` (not now, until a date, or dismiss), `record_followup` (a follow-up from a note or MyChart message; preview first) |

Creating a share, enabling a hospital's record types and recording a follow-up take two steps: the chat shows a preview and a link to GA's confirm page; you open it, sign in with your passkey, check the details and press Confirm. The chat cannot confirm for you: see [SECURITY.md](../SECURITY.md). A new share's link and QR code show on that page.

**Importing files.** The chat app can't hand GA a file, so ask it to import one: `upload_link` returns a link (single use, 15 minutes). Open it, sign in with your passkey, and pick the file. For a PDF or photo, also attach it in the chat so the agent can read it. Apple Health, Epic EHI and C-CDA exports are uploaded as a zip and import in the background; ask for the status. If GA restarts meanwhile (an update, a reboot), the import resumes from its last saved batch. On a 512 MB server (store 150, sync 100 and gateway 262 MiB) a 10-year Apple Health export and a 512 MB Epic EHI export each import in about 20 minutes. An export too large for the server's memory runs the gateway out of memory and makes it restart, which briefly drops chat apps and share links, and a job that makes no progress across 3 attempts ends failed. A C-CDA Health Summary over about 4 MB, or an export too large for the server's memory, fails with a message saying so: import it with `ga import` on a computer with more memory. ChatGPT attachments are off until a file host is added to `config/chat-apps.json` (`fileHosts`, empty now), so use the upload link there too.

Connecting a hospital from chat needs `GA_PUBLIC_URL`: `hospital_connect` sends the sign-in to `<GA_PUBLIC_URL>/callback` through the relay, with no client ID and usually no app registration ([Hospital portals](hospital-portals.md) lists the current limits). Epic's sandbox (`http://localhost:8765/callback`) still needs `ga connect` in Terminal.

## Per app

Each app's redirect addresses are in `config/chat-apps.json`.

- **Claude Code** (any machine): `claude mcp add --transport http ga https://<machine>.<tailnet>.ts.net/mcp`. Not yet verified.
- **Grok (grok.com)**: free account. Verified 2026-11-06. Add the connector under Connectors, Custom; passkey sign-in and consent worked. Grok uses GA only when you name it, e.g. "Look in my GA: ...". Reading records, hospital status, share preview, confirm and revoke, and upload links all worked. To import a PDF, attach it in the Grok chat too: Grok reads it, GA keeps the uploaded original. A chat app may open a share link right after creating it; that shows up as an access in the share log.
- **claude.ai**: a free personal account allows one custom connector. On an Enterprise plan only an organization Owner can add one. Not yet verified.
- **ChatGPT** (chatgpt.com): verified 2026-11-07. Turn on developer mode (Settings, Apps & Connectors, Advanced), then create a connector with the `/mcp` URL and OAuth, leaving the client ID and secret empty. In a chat, select GA with the + button in the text box. Attaching files straight to GA stays off; use upload links.
- **Gemini app** (gemini.google.com): verified 2026-11-07. Settings, Connected Apps, Custom apps, Add a custom app; leave Client ID and secret empty. Needs a personal Google account with Gemini Apps Activity on. Gemini uses GA only when you name it: start with "@" and the app name, or "use my GA server".
- **Grok Bot**: not yet verified.

In each app, add a custom connector with the URL from step 5; the passkey login is the same everywhere.

## Calendar feed

Your health maintenance due dates (screenings, vaccines and your doctor's planned follow-ups) as a calendar you subscribe to, updated whenever your calendar app checks it:

```sh
GA_PUBLIC_URL=https://<machine>.<tailnet>.ts.net ga calendar
```

Subscribe to the printed link: Apple Calendar, File, New Calendar Subscription; Google Calendar, Other calendars, From URL. Google checks it every 8 to 24 hours; to see changes at once, remove the calendar and add the same link again. Events carry only the topic name and due date; overdue items appear on today's date, and items you postponed or dismissed are left out. Your calendar app fetches the link from its own servers, so those names and dates leave your computer; anyone with the link can read them. `ga calendar` again makes a new link (the old one stops working); `ga calendar revoke` turns it off.

## When something fails

- `docker compose logs ga-gateway` shows whether remote access is on (`remote access on: <url>/mcp`).
- The app says the connector is unreachable: check `tailscale funnel status`, that the Mac is awake and online, and that a firewall allows Tailscale.
- Registration fails with "redirect_uris must belong to a known chat app": the app's redirect address isn't in `config/chat-apps.json`; add it and restart `ga-gateway`.
- After a GA update adds a tool, an app may keep the tool list it got when you connected (Grok does until you reconnect GA). Answers still work from `health_summary`; reconnect GA in that app to see the new tool.
