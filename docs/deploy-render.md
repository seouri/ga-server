# Deploy GA to Render

Run GA on your own Render account, with no terminal and no computer left on. GA runs as one service. Your record lives on the service's disk, in your account.

## What it costs

At the time of writing: the `0.5c-512mb` plan is about $7 a month, and the disk is $0.25 per GB per month. The disk starts at 5 GB. It can grow, but it never shrinks. Check Render's pricing page for today's prices.

## Deploy

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/seouri/ga-server)

Render asks two questions:

- **Setup code** (`GA_SETUP_CODE`): at least 12 characters. Make one up and keep it somewhere safe until you have signed up. It is only used for your first sign-up. If it is shorter, GA offers no sign-up until you fix it in the service's Environment settings.
- **Time zone** (`TZ`): for example `America/New_York`. GA uses it for the local day of imports, shares and "today".

## First visit

Open your service's address (shown at the top of its page in Render, `https://<name>.onrender.com`). Type the setup code, then save a passkey. The sign-up link lasts 10 minutes. Once a passkey exists, the setup code does nothing.

Save the passkey in a password manager that syncs (iCloud Keychain or Google Password Manager), so losing one device does not lock you out.

Wrong setup codes are counted: GA allows 10 tries an hour in total, whatever address they come from. If you hit the limit, wait an hour.

## A second passkey, or a lost one

Open the service's **Shell** tab in Render and run:

```sh
GA_CONFIG=/data/config.json GA_ONE_CONTAINER=1 GA_PUBLIC_URL=$RENDER_EXTERNAL_URL node src/cli.ts passkey link
```

Open the link it prints and save the passkey.

## Connect your AI

Follow [GA from chat apps](chat-apps.md). Your public address is the Render address above; there is nothing to expose.

## Connect hospitals

Ask your chat app to connect a hospital (`hospital_connect`) and sign in at the hospital. Do this after any restore, not before (see below).

## Commands that are CLI only

Some commands (`ga import`, `ga restore`, `ga share`, and others) run only on the command line. In Render's Shell tab, run them as:

```sh
GA_CONFIG=/data/config.json GA_ONE_CONTAINER=1 node src/cli.ts <command>
```

## Updates

Auto-deploy is off, so a new GA version reaches your record only when you choose. To update, open the service in Render and use **Manual Deploy**.

## Backups

- **Render's snapshots.** Render copies the whole disk once a day and keeps 7 days.
- **Your own copy.** Open `/backup` on your GA address (you must be signed in). Type a passphrase of at least 12 characters, twice, and download `ga-backup-<date>.gabackup`. The file holds all your records, so it is encrypted. GA never keeps the passphrase: if you forget it, the file cannot be opened. Keep the file and the passphrase in different places.
- **Reminder.** If you have never downloaded a backup, or the last one is over 30 days old, GA mentions it in its summaries. Say "not now" and it waits 14 days.

A backup does not carry this GA's own sign-in data (passkeys, chat-app logins). A restored GA keeps its own.

## Restore

Restore works only into an empty GA: no records and no hospital connected.

1. Deploy a new GA with the button above.
2. Open it, type the setup code and save a passkey.
3. Before connecting anything, open `/restore`, pick the backup file, and type its passphrase.

One restore runs at a time. GA restarts when it is done. After a restore, share links and hospital sign-ins made for the old address may need renewing: check `ga shares` and `ga status` in Render's Shell. Ask your chat app to connect the hospital again if a sync fails.

On a computer you can restore from the command line instead: `ga restore <file>`. It asks for the passphrase (or reads `GA_BACKUP_PASSPHRASE`) and needs twice the file's size free. Then restart GA as it says.
