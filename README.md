# GA (Guardian Angel)

[![test](https://github.com/seouri/ga-server/actions/workflows/test.yml/badge.svg)](https://github.com/seouri/ga-server/actions/workflows/test.yml) [![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE) ![Node 26](https://img.shields.io/badge/node-26-339933.svg)

**All of your health records in one place, on your own computer, for your AI agent.** GA keeps one person's records in a private database and lets an AI assistant (Claude Code, claude.ai, ChatGPT, Gemini, Grok or any MCP client) read them, add to them and share them. Hospital portals (Epic with no app registration; Oracle Health with your own free app for now: [which hospitals GA can reach](docs/ehr-coverage.md)), Epic exports, Apple Health and lab PDFs land in one deduplicated record.

GA is a working implementation of [Guardian Angel](https://guardian.ga.org): the patient's own decision-making layer on top of the health record, which the EHR itself cannot become.

**Why GA:** your records stay on a computer or cloud account you control; every answer names the record it came from; and the same result from two hospitals counts once.

![GA's timeline page for a fictional patient: problems, medications, procedures, vaccines, notes, lab trends and measurements over ten years](docs/images/timeline.png)

*The timeline page (`ga ui`), here for a fictional patient. Red dots are results outside their range; hollow marks in the Procedures and Immunizations rows are screenings and vaccines that are due.*

> **Not medical advice.** GA is not a medical device. Answers support a conversation with your clinician; they don't replace one. See [TERMS.md](TERMS.md).

## Quick start

**On your own computer.** You need [Docker Desktop](https://docs.docker.com/desktop/setup/install/mac-install/), [Node 26](https://nodejs.org/en/download) and [Claude Code](https://docs.anthropic.com/en/docs/claude-code/setup).

```sh
git clone https://github.com/seouri/ga-server.git && cd ga-server
./setup.sh      # checks Docker and Node, installs, starts GA, creates your record
claude          # start Claude Code in this folder; approve the ga-server MCP server once
```

Then bring in your records and ask, in plain words:

```
> /ga-import ~/Downloads/apple_health_export
> What were my last three LDL results, and where did each come from?
> Anything due for my health?
> Share my labs from the last 2 years with Dr. Kim for a week.
```

**In the cloud, no install.** [![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/seouri/ga-server) Then connect it to claude.ai, ChatGPT, Gemini or Grok ([guide](docs/deploy-render.md)).

**Cost.** GA is free. You also need an AI: Claude Code (a Claude subscription or API key) or a chat app account, and some free plans work, such as Grok's ([chat apps](docs/chat-apps.md)). In the cloud, Render costs about $7 a month plus about $1.25 a month for storage ([guide](docs/deploy-render.md)).

## What GA does

- **One record from every source:** Epic (MyChart) and Oracle Health patient portals (synced daily), Epic and C-CDA exports, Apple Health, and lab PDFs or photos, with duplicates caught and the same test under different names counted as one ([one test, one name](docs/concepts.md)).
- **Answers with citations:** labs and trends, current medications and problems, vitals, notes and messages, each value with its date and source.
- **What's new:** what arrived since you last looked, from out-of-range labs to new medications with their FDA label.
- **What's due:** screenings and vaccines against USPSTF and CDC guidelines, with the reasons, shown next to your doctor's own plan; follow-ups your doctor wrote in a note or message; a "By the way" reminder in chat and a calendar feed of due dates ([methods](docs/clinical-methods.md)).
- **GA texts you:** new out-of-range results as they arrive and what's due at a time you pick, by iMessage; reply to ask a question or to mark something done ([setup](docs/notifications.md)).
- **Decision support:** cardiovascular risk (PREVENT 10- and 30-year, heart failure; Pooled Cohort Equations), liver fibrosis (FIB-4, NAFLD Fibrosis Score) and charts such as your lipid trend ([how GA computes them](docs/clinical-methods.md)).
- **Sharing:** private, expiring links for a doctor or family, approved by you.
- **Your choice of AI:** Claude Code, or claude.ai, ChatGPT, Gemini and Grok over the internet ([setup](docs/chat-apps.md)).

More examples: [Using GA](docs/usage.md).

On your own computer, share links, chat apps and hospital portal logins need [Tailscale](https://tailscale.com/download) (free for personal use) to reach GA over the internet.

## How it works

```mermaid
flowchart LR
  you([You]) --> agent["Claude Code or any MCP agent<br/>/ga, /ga-import, /ga-lipids"]
  agent -- "MCP tools: read, search, import,<br/>what's new, what's due, risk scores" --> mcp["ga mcp"]
  apps(["claude.ai, ChatGPT,<br/>Gemini, Grok"]) -- "Tailscale Funnel, /mcp" --> gateway
  agent -- "runs CLI: ga import, ga share" --> cli["ga CLI"]
  mcp --> fhir[("GA's FHIR store<br/>SQLite file, on your computer")]
  cli -- "dedup engine" --> fhir
  files["C-CDA, Epic EHI,<br/>Apple Health, PDFs"] --> cli
  epic["Epic and Oracle Health portals<br/>(SMART on FHIR, read-only)"] -- "daily" --> sync["ga-sync"] --> fhir
  fhir --> gateway["ga-gateway<br/>127.0.0.1:8110"] -- "Tailscale Funnel" --> people(["Doctors, family,<br/>your calendar"])
```

Everything runs on your computer, or on your own Render account. It talks only to your own hospitals (to fetch your records), and your records leave it only for the people you share a link with and for your own AI provider (the agent or chat app you connect, and share-link questions if you turn them on). The agent never talks to the FHIR server directly: it goes through GA's MCP tools and CLI, which add provenance, deduplication and scope checks.

## Documentation

| Guide | What's in it |
|---|---|
| [Using GA](docs/usage.md) | Slash commands and example prompts, other MCP agents, importing C-CDA, Epic EHI, Apple Health and PDFs, review flags |
| [Hospital portals](docs/hospital-portals.md) | Connecting Epic (MyChart) and Oracle Health patient portals for daily automatic sync |
| [Which hospitals GA can reach](docs/ehr-coverage.md) | Hospital EHR systems by market share, and which ones GA syncs today |
| [Registering GA with Epic](docs/epic-setup.md) | Optional: your own Epic app registration, field by field |
| [Operators](docs/operators.md) | Running a shared registration and relay so others can connect without registering an app |
| [Deploy to Render](docs/deploy-render.md) | Run GA in the cloud on your own Render account: cost, sign-up, backups, restore |
| [GA from chat apps](docs/chat-apps.md) | Setup for claude.ai, ChatGPT, Gemini, Grok and remote Claude Code |
| [One test, one name](docs/concepts.md) | How GA links the same test, vaccine or drug across sources under standard codes, and how to review what it mapped |
| [GA texts you](docs/notifications.md) | iMessage alerts and daily digest, replies, setup, privacy |
| [Sharing](docs/sharing.md) | Private links for doctors and family: summary, PDF and FHIR downloads, questions |
| [Running GA](docs/operations.md) | Where data lives, **backup and restore**, uninstall, admin app |
| [Adding a skill](docs/skills.md) | Writing your own `/` command against GA |
| [Clinical methods](docs/clinical-methods.md) | How GA computes risk scores, screenings and vaccine status, with references |
| [AGENTS.md](AGENTS.md) | What an agent needs to know to read and write GA correctly |

## Status and limits

Early, and built for one person's own use. One patient per install. Runs on macOS, and in the cloud on Render; Linux should work (Docker plus Node 26) but is less tested. Hospital sync is tested at Epic hospitals and in Oracle Health's sandbox ([coverage](docs/ehr-coverage.md)). Share links and daily sync work only while the computer running GA is awake and online.

## Contributing and security

See [CONTRIBUTING.md](CONTRIBUTING.md) (never commit real health data), and report vulnerabilities privately as described in [SECURITY.md](SECURITY.md).

## License

[Apache License 2.0](LICENSE). Use is also subject to [TERMS.md](TERMS.md).
