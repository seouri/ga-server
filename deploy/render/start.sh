#!/bin/sh
# GA in one container (Render, or any host with one disk): the store, the daily sync and the gateway, the record on $GA_DATA.
# Any one of them stopping stops the container, so the host restarts all three. First start: ga setup.
set -u
export GA_CONFIG="$GA_DATA/config.json" GA_STORE=sqlite GA_STORE_URL=http://127.0.0.1:8120/ GA_SHARE_HOST=0.0.0.0 GA_ONE_CONTAINER=1
export GA_PUBLIC_URL="${GA_PUBLIC_URL:-${RENDER_EXTERNAL_URL:-}}"
touch "$GA_DATA/.writable" 2>/dev/null || { echo "GA cannot write to the disk at $GA_DATA as user $(id -un)"; exit 1; }
pids=''
trap 'kill $pids 2>/dev/null; exit 0' TERM INT
node --max-old-space-size=192 src/store-serve.ts & pids="$!"
until wget -q --spider http://127.0.0.1:8120/healthz 2>/dev/null; do kill -0 $pids 2>/dev/null || exit 1; sleep 1; done
[ -f "$GA_CONFIG" ] || node src/cli.ts setup || exit 1
node src/cli.ts sync --daemon & pids="$pids $!"
node src/cli.ts gateway serve & pids="$pids $!"
# busybox wait -n waits for all: poll instead; a stopped child stays a zombie (state Z) until the shell collects it.
alive() { st=$(sed 's/.*) //' "/proc/$1/stat" 2>/dev/null | cut -c1) && [ -n "$st" ] && [ "$st" != Z ]; }
while :; do
  for p in $pids; do alive "$p" || { kill $pids 2>/dev/null; exit 1; }; done
  sleep 5
done
