# Sourced by setup.sh (from the GA folder): sets $profile to the store this install uses, sqlite or medplum, and defines envval.
# A new install is on GA's own store; GA_STORE=medplum picks Medplum, for a new install only. An existing config that names no
# store is an install on Medplum, which stays there until ga migrate-store. Re-running setup never moves an install, also one
# whose first run stopped before ga setup wrote the config: setup.sh wrote the store's COMPOSE_PROFILES line into .env first.
profile=sqlite
if [ -f .ga/config.json ]; then grep -q '"store": *"sqlite"' .ga/config.json || profile=medplum
elif grep -q '^COMPOSE_PROFILES=.*medplum' .env 2>/dev/null; then profile=medplum
elif ! grep -q '^COMPOSE_PROFILES=.*sqlite' .env 2>/dev/null && [ "${GA_STORE:-}" = medplum ]; then profile=medplum; fi
# envval NAME: NAME's last value in .env as Docker Compose reads it (quotes and a trailing " # comment" are not the value).
envval() {
  sed -n "s/^[[:space:]]*$1=//p" .env 2>/dev/null | tail -1 | sed -e 's/^[[:space:]]*//' -e "s/^\"\([^\"]*\)\".*/\1/" -e "s/^'\([^']*\)'.*/\1/" -e 's/[[:space:]][[:space:]]*#.*$//' -e 's/[[:space:]]*$//'
}
