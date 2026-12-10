#!/bin/sh
# One-time GA setup on a new Mac: checks prerequisites, then installs, starts and initializes GA. Safe to re-run.
set -e
cd "$(dirname "$0")"

missing=0
if ! command -v docker >/dev/null 2>&1; then
  echo "Docker is not installed: https://docs.docker.com/desktop/setup/install/mac-install/"
  missing=1
elif ! docker info >/dev/null 2>&1; then
  echo "Docker is installed but not running: open Docker Desktop, wait until it says running, then re-run ./setup.sh"
  missing=1
fi
if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1; then
  echo "Node 26 (with npm) is not installed: https://nodejs.org/en/download"
  missing=1
elif ! major=$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null); then
  echo "Node is installed but does not start (run node -v to see why); with Homebrew: brew update && brew upgrade node, else reinstall from https://nodejs.org/en/download"
  missing=1
elif [ "$major" -lt 26 ]; then
  echo "Node $(node -v) is too old; GA needs Node 26 or newer: https://nodejs.org/en/download"
  missing=1
fi
[ "$missing" -eq 0 ] || exit 1

echo "==> npm install"
npm install
# The containers run on UTC unless .env names the host's time zone; dates and "today" then follow your clock.
if ! grep -q '^TZ=' .env 2>/dev/null; then
  tz=$(readlink /etc/localtime 2>/dev/null | sed -n 's|.*zoneinfo/||p')
  if [ -n "$tz" ] && node -e 'new Intl.DateTimeFormat("en", { timeZone: process.argv[1] })' "$tz" 2>/dev/null; then
    [ -s .env ] && [ -n "$(tail -c1 .env)" ] && echo >> .env # a last line without newline would swallow TZ
    echo "TZ=$tz" >> .env
    echo "==> time zone $tz written to .env"
  else
    echo "Could not tell this computer's time zone: add TZ=<zone, e.g. America/New_York> to .env"
  fi
fi
# Which store (scripts/store-profile.sh); .env names its compose profile, so a plain `docker compose up -d` starts the right services.
. scripts/store-profile.sh
if ! grep -q '^COMPOSE_PROFILES=' .env 2>/dev/null; then
  [ -s .env ] && [ -n "$(tail -c1 .env)" ] && echo >> .env
  echo "COMPOSE_PROFILES=$profile" >> .env
  echo "==> compose profile $profile written to .env"
fi
if [ "$profile" = sqlite ]; then
  echo "==> docker compose --profile sqlite up -d ga-store (waits until GA's store is ready)"
  docker compose --profile sqlite up -d --wait --wait-timeout 120 ga-store
  # This install's store port (.env GA_STORE_PORT: a second person on this computer has their own): written to .ga/config.json.
  sport=$(sed -n 's/^GA_STORE_PORT=//p' .env 2>/dev/null | tail -1)
  echo "==> ga setup"
  GA_STORE=sqlite GA_STORE_PORT="$sport" node src/cli.ts setup
  echo "==> docker compose --profile sqlite up -d"
  docker compose --profile sqlite up -d
else
  echo "==> docker compose --profile medplum up -d (waits until the FHIR server is healthy)"
  docker compose --profile medplum up -d --wait --wait-timeout 300
  # This install's FHIR port (.env GA_FHIR_PORT: a second person on this computer has their own); default 8103.
  port=$(sed -n 's/^GA_FHIR_PORT=//p' .env 2>/dev/null | tail -1)
  echo "==> ga setup"
  GA_STORE=medplum node src/cli.ts setup "http://localhost:${port:-8103}/"
fi
# A second person's copy (.env names its own project) must not take over the 'ga' command, which belongs to the first install.
if grep -q '^COMPOSE_PROJECT_NAME=' .env 2>/dev/null; then
  echo "==> 'ga' on your PATH stays with your first install; in this folder use: node src/cli.ts <command>"
else
  echo "==> npm link (puts 'ga' on your PATH)"
  npm link || echo "npm link failed; use 'node src/cli.ts' instead of 'ga'"
fi

echo
echo "GA is ready. Start Claude Code in this folder:  claude"
