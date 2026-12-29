#!/usr/bin/env bash
# Deploy to a Linux server over SSH, and run deploy/hourly.sh there from cron.
#
#   deploy/deploy.sh          (settings come from deploy/deploy.env)
#
# Safe to re-run. Everything lives in ~/weather-data on the server, except the exported
# page. Sudo is used only to create that page, if we can't already write to it.
#   app/        the code; replaced on every deploy
#   data/       weather.db; never replaced by a deploy
#   node/       our own Node, separate from any system one
#   .env        settings, rewritten on every deploy
#   fetch.log   output of the hourly runs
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
: "${EXPORT_PATH:=/var/www/html/weather-export.html}"

step() { printf '\n==> %s\n' "$*"; }

# Share one SSH connection between all the steps below.
tmp=$(mktemp -d)
ssh_opts=(-o ControlMaster=auto -o "ControlPath=$tmp/ssh" -o ControlPersist=60)
trap 'ssh "${ssh_opts[@]}" -O exit "$DEPLOY_HOST" 2>/dev/null || true; rm -rf "$tmp"' EXIT
remote() { ssh "${ssh_opts[@]}" "$DEPLOY_HOST" "$@"; }
upload() { rsync -az -e "ssh ${ssh_opts[*]}" "$@"; }

step "Checking the code"
pnpm --silent check
pnpm --silent test >"$tmp/test.log" 2>&1 || { cat "$tmp/test.log"; exit 1; }

step "Uploading $(git describe --always --dirty) to $DEPLOY_HOST"
remote 'for c in curl rsync crontab flock; do
          command -v $c >/dev/null || { echo "error: the server needs $c installed" >&2; exit 1; }
        done
        mkdir -p weather-data/app weather-data/data'
upload --delete --exclude node_modules --exclude '*.test.ts' \
  src deploy/hourly.sh package.json pnpm-lock.yaml "$DEPLOY_HOST:weather-data/app/"
remote 'umask 077; cat > weather-data/.env' <<EOF
WEATHER_DB=data/weather.db
WEATHER_EXPORT="$EXPORT_PATH"
NWS_USER_AGENT="$NWS_USER_AGENT"
EOF

step "Installing on the server"
remote bash -s -- "$NODE_VERSION" "$EXPORT_PATH" <<'REMOTE'
set -euo pipefail
cd ~/weather-data
version=$1 export_path=$2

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
# npx fetches the pnpm version pinned in package.json. CI=true means never prompt.
(
  cd app
  pnpm=$(node -p 'require("./package.json").packageManager')
  CI=true npx --yes "$pnpm" install --prod --frozen-lockfile
)

if [[ ! -w $export_path ]]; then
  sudo -n touch "$export_path"
  sudo -n chown "$(id -un)" "$export_path"
fi

if [[ -e data/weather.db ]]; then
  echo "running the hourly job once"
  app/hourly.sh
  node/bin/node --env-file=.env app/src/main.ts status
else
  echo "no database yet. Choose stations to track by running this on the server:"
  echo "  cd ~/weather-data && node/bin/node --env-file=.env app/src/main.ts add KSEA"
fi

# When this becomes a long-running server, replace the cron entry with a systemd service.
# Replace our own cron line and keep everyone else's. "no crontab" is fine, but on any
# other error stop, rather than risk writing back an incomplete crontab.
marker='# weather-data: hourly fetch'
if ! current=$(LC_ALL=C crontab -l 2>&1); then
  [[ $current == *"no crontab for"* ]] || { echo "error: crontab: $current" >&2; exit 1; }
  current=
fi
{
  grep -vF "$marker" <<<"$current" | sed '/./,$!d' || true
  echo "17 * * * * ~/weather-data/app/hourly.sh >> ~/weather-data/fetch.log 2>&1 $marker"
} | crontab -
echo "cron: $(crontab -l | grep -F "$marker")"
REMOTE

step "Deployed"
