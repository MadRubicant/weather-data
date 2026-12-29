#!/usr/bin/env bash
# Runs on the server, from cron: fetch new observations, then refresh the web page.
# If the fetch fails, the page keeps its previous contents.
set -euo pipefail
cd ~/weather-data

date -Is
# One run at a time; a deploy also runs this.
exec 9>data/.fetch.lock
flock -w 60 9 || { echo "error: another run is still going" >&2; exit 1; }

weather() { node/bin/node --env-file=.env app/src/main.ts "$@"; }
weather fetch
weather export
