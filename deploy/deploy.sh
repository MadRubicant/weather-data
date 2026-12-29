#!/usr/bin/env bash
# Deploy to a Linux server over SSH, and fetch once an hour from cron.
#
#   deploy/deploy.sh          (settings come from deploy/deploy.env)
#
# Safe to re-run. No sudo: everything lives in ~/weather-data on the server.
#   app/        the code; replaced on every deploy
#   data/       weather.db; never overwritten
#   node/       our own Node, separate from any system one
#   .env        settings, rewritten on every deploy
#   fetch.log   output of the hourly fetch
set -euo pipefail
cd "$(dirname "$0")/.."

# Node 26 needs libatomic1, which Ubuntu 20.04 doesn't install by default. Node 24 doesn't.
NODE_VERSION=24.24.0

if [[ ! -f deploy/deploy.env ]]; then
  echo "error: copy deploy/deploy.env.example to deploy/deploy.env and fill it in" >&2
  exit 1
fi
source deploy/deploy.env
: "${DEPLOY_HOST:?set it in deploy/deploy.env}" "${NWS_USER_AGENT:?set it in deploy/deploy.env}"

step() { printf '\n==> %s\n' "$*"; }

# Share one SSH connection between all the steps below.
tmp=$(mktemp -d)
ssh_opts=(-o ControlMaster=auto -o "ControlPath=$tmp/ssh" -o ControlPersist=60)
trap 'ssh "${ssh_opts[@]}" -O exit "$DEPLOY_HOST" 2>/dev/null || true; rm -rf "$tmp"' EXIT
remote() { ssh "${ssh_opts[@]}" "$DEPLOY_HOST" "$@"; }
upload() { rsync -az -e "ssh ${ssh_opts[*]}" "$@"; }

step "Checking the code"
npm run --silent check
npm test --silent >"$tmp/test.log" 2>&1 || { cat "$tmp/test.log"; exit 1; }

step "Uploading $(git describe --always --dirty) to $DEPLOY_HOST"
remote 'for c in curl rsync crontab flock; do
          command -v $c >/dev/null || { echo "error: the server needs $c installed" >&2; exit 1; }
        done
        mkdir -p weather-data/app weather-data/data'
upload --delete --exclude node_modules --exclude '*.test.ts' \
  src package.json package-lock.json "$DEPLOY_HOST:weather-data/app/"
printf 'WEATHER_DB=data/weather.db\nNWS_USER_AGENT="%s"\n' "$NWS_USER_AGENT" |
  remote 'umask 077; cat > weather-data/.env'

# First deploy only: start from the local history, since NWS can't give it back.
if [[ -f weather.db ]] && remote '[ ! -e weather-data/data/weather.db ]'; then
  step "Seeding the server's database from the local weather.db"
  # VACUUM INTO takes a consistent snapshot, including anything still in the WAL.
  node -e 'new (require("node:sqlite").DatabaseSync)("weather.db").prepare("VACUUM INTO ?").run(process.argv[1])' "$tmp/weather.db"
  upload --ignore-existing "$tmp/weather.db" "$DEPLOY_HOST:weather-data/data/"
fi

step "Installing on the server"
remote bash -s -- "$NODE_VERSION" <<'REMOTE'
set -euo pipefail
cd ~/weather-data
version=$1

case $(uname -m) in
  x86_64) arch=x64 ;;
  aarch64) arch=arm64 ;;
  *) echo "error: unsupported CPU $(uname -m)" >&2; exit 1 ;;
esac
name=node-v$version-linux-$arch
if [[ ! -x $name/bin/node ]]; then
  echo "installing Node $version ($arch)"
  dl=$(mktemp -d)
  trap 'rm -rf "$dl"' EXIT
  (
    cd "$dl"
    curl -fsSL -O "https://nodejs.org/dist/v$version/$name.tar.gz" \
      -O "https://nodejs.org/dist/v$version/SHASUMS256.txt"
    grep " $name.tar.gz\$" SHASUMS256.txt | sha256sum -c --quiet -
  )
  tar -xzf "$dl/$name.tar.gz" -C "$dl"
  mv "$dl/$name" .
fi
ln -sfn "$name" node

export PATH=$PWD/node/bin:$PATH
(cd app && npm ci --omit=dev --no-fund --no-audit --no-update-notifier)

# When this becomes a long-running server, replace the cron entry with a systemd service.
fetch='flock -n data/.fetch.lock node/bin/node --env-file=.env app/src/main.ts fetch'
echo "running a first fetch"
eval "$fetch"

# Replace our own cron line and keep everyone else's. "no crontab" is fine, but on any
# other error stop, rather than risk writing back an incomplete crontab.
marker='# weather-data: hourly fetch'
if ! current=$(LC_ALL=C crontab -l 2>&1); then
  [[ $current == *"no crontab for"* ]] || { echo "error: crontab: $current" >&2; exit 1; }
  current=
fi
{
  grep -vF "$marker" <<<"$current" | sed '/./,$!d' || true
  echo "17 * * * * cd ~/weather-data && { date -Is; $fetch; } >> fetch.log 2>&1 $marker"
} | crontab -
echo "cron: $(crontab -l | grep -F "$marker")"
REMOTE

step "Deployed"
remote 'cd weather-data && node/bin/node --env-file=.env app/src/main.ts status'
