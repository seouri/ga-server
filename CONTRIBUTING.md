# Contributing

Thanks for helping. GA is a personal health record, so two rules come before anything else:

- **Never commit real health data**: no names, dates of birth, record numbers, hospital identifiers, file paths or results, in code, tests, fixtures, docs, issues or commit messages. Use synthetic records.
- **Tests never touch the live record.** Integration tests run in a separate Medplum project named `ga-test`, never in GA's own `Guardian Angel` project: `tests/integration/global-setup.ts` makes or reuses it once per run (your GA config is only read, for the Medplum address and admin password), points `GA_CONFIG` at a temp copy of its config for every test file, and empties it at the start and at the end of every run. Every file and every writing helper checks the project name first and refuses anything not named `ga-test*`. With `GA_STORE=sqlite` each file gets its own temp store instead.

## Development

Set up as in the [README](README.md) (`./setup.sh`). Node 26 runs the TypeScript sources directly in strip-only mode, so avoid TypeScript-only runtime syntax (parameter properties, enums, namespaces).

```sh
npm test                                     # unit tests (no Docker needed)
npm run typecheck
npm run test:int -- tests/integration/<file>.test.ts   # one file at a time; needs GA running
```

Integration tests run one file at a time because the FHIR server rate-limits logins; if you see HTTP 429, wait a minute. `GA_CONFIG` (or the checkout's `.ga/config.json`) must hold `baseUrl` and `adminPassword`, which the run uses to make the `ga-test` project. An install on GA's own store has no Medplum of its own: once Medplum's volumes are removed (docs/operations.md, "Removing Medplum after the switch"; a Medplum that still holds your old record refuses the test login), start a test-only one with `docker compose --profile medplum up -d --wait medplum-server` (stop it afterward with `docker compose --profile medplum stop postgres redis medplum-server`). The first run sets it up and keeps its admin login in `.ga/test-medplum.json`; delete that file if you delete Medplum's volumes. `GA_STORE=sqlite npm run test:int` needs no Medplum. Because every run empties that project, run one integration run at a time on a machine: two at once (say from two checkouts) wipe each other's records mid-run. When several checkouts or agents share one GA, serialize runs with a lock (for example a `mkdir` lock around `npm run test:int`). CI runs the unit tests and the typecheck on every push and pull request.

## Performance

`tests/perf-budget.json` caps how many requests each benchmarked read tool call makes to GA's store, on a synthetic record (the repo's sample files plus generated labs and vitals; the calls are `CASES` in `scripts/perf-bench.ts`). `npm test` fails when a call makes more (make it cheaper, or raise its number in that file and say why in the commit) or fewer (lower its number there). To measure a change, run `node scripts/perf-bench.ts --out /tmp/ga-perf-base.json` before it and `node scripts/perf-bench.ts --compare /tmp/ga-perf-base.json` after (the same `--runs`, default 5, both times): per call, median time and store requests, and whether the output changed. It exits 1 when an output changed, a call makes more requests or a call is missing: fix the change, not the check. It builds its own throwaway store and never reads your record (the warnings it prints while importing the sample files are expected). In Claude Code, the `/ga-perf optimize [tool]` skill (`.claude/skills/ga-perf/`) runs that loop and, when it helps, opens a pull request (it never merges one). People can send timings with `ga perf --share`, which lands as a "Performance report" issue.

Tests write temp files under `os.tmpdir()`, which points at a folder for the run that is removed afterwards (`tests/tmp-setup.ts`); don't hard-code `/tmp`.

## Where things are

- `src/`: CLI (`src/cli.ts`), MCP server (`src/mcp.ts`), the dedup engine (`src/engine.ts`), importers (`src/ccda.ts`, `src/ehi/`, `src/apple/`), portal sync (`src/smart/`) and sharing (`src/share/`).
- `.claude/skills/`: the `/ga` slash commands; see [docs/skills.md](docs/skills.md).
- `docs/superpowers/specs/` and `docs/superpowers/plans/`: the design and plan behind each milestone. Read the relevant spec before changing behavior.
- `AGENTS.md`: what agents need to know to read and write GA correctly. Update it whenever behavior that agents rely on changes.

## Pull requests

Keep changes small and focused, with a test for new logic, and prefer widely used open-source libraries over new code. Describe what changed and why. By contributing you agree your contribution is licensed under the [Apache License 2.0](LICENSE).
