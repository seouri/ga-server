# Sourced by setup.sh (from the GA folder): sets $profile to the store this install uses, sqlite or medplum.
# A new install is on GA's own store; GA_STORE=medplum picks Medplum, for a new install only. An existing config that names no
# store is an install on Medplum, which stays there until ga migrate-store. Re-running setup never moves an install, also one
# whose first run stopped before ga setup wrote the config: setup.sh wrote the store's COMPOSE_PROFILES line into .env first.
profile=sqlite
if [ -f .ga/config.json ]; then grep -q '"store": *"sqlite"' .ga/config.json || profile=medplum
elif grep -q '^COMPOSE_PROFILES=.*medplum' .env 2>/dev/null; then profile=medplum
elif ! grep -q '^COMPOSE_PROFILES=.*sqlite' .env 2>/dev/null && [ "${GA_STORE:-}" = medplum ]; then profile=medplum; fi
