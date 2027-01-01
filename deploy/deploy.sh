#!/usr/bin/env bash
# Deploy to a Linux server over SSH, and run it there as a systemd service.
#
#   deploy/deploy.sh          (settings come from deploy/deploy.env)
#
# Safe to re-run. Everything lives in ~/weather-data on the server, except the service
# definition, which is what sudo is needed for.
#   app/        the code; replaced on every deploy
#   data/       raw API payloads, and weather.db unless DATABASE_URL points elsewhere;
#               never replaced by a deploy
#   node/       our own Node, separate from any system one
#   .env        settings, rewritten on every deploy
set -euo pipefail
cd "$(dirname "$0")/.."

# Node 26 needs libatomic1, which Ubuntu 20.04 doesn't install by default. Node 24 doesn't.
NODE_VERSION=24.24.0

if [[ ! -f deploy/deploy.env ]]; then
  echo "error: copy deploy/deploy.env.example to deploy/deploy.env and fill it in" >&2
  exit 1
fi
# Only deploy.env decides, not variables that happen to be set in your shell.
unset DEPLOY_HOST NWS_USER_AGENT DATABASE_URL PORT FETCH_REGIONS FETCH_STATIONS
source deploy/deploy.env
: "${DEPLOY_HOST:?set it in deploy/deploy.env}" "${NWS_USER_AGENT:?set it in deploy/deploy.env}"
: "${DATABASE_URL:=data/weather.db}" "${PORT:=3000}" "${FETCH_REGIONS:=}" "${FETCH_STATIONS:=}"

step() { printf '\n==> %s\n' "$*"; }

# Share one SSH connection between all the steps below.
tmp=$(mktemp -d)
ssh_opts=(-o ControlMaster=auto -o "ControlPath=$tmp/ssh" -o ControlPersist=60)
trap 'ssh "${ssh_opts[@]}" -O exit "$DEPLOY_HOST" 2>/dev/null || true; rm -rf "$tmp"' EXIT
remote() { ssh "${ssh_opts[@]}" "$DEPLOY_HOST" "$@"; }
upload() { rsync -az -e "ssh ${ssh_opts[*]}" "$@"; }

step "Building and checking the code"
pnpm install --frozen-lockfile >"$tmp/install.log" 2>&1 || { cat "$tmp/install.log"; exit 1; }
pnpm --silent check
pnpm --silent test >"$tmp/test.log" 2>&1 || { cat "$tmp/test.log"; exit 1; }

step "Uploading $(git describe --always --dirty) to $DEPLOY_HOST"
remote 'for c in curl rsync systemctl; do
          command -v $c >/dev/null || { echo "error: the server needs $c installed" >&2; exit 1; }
        done
        mkdir -p weather-data/app/web weather-data/data'
upload --delete --exclude node_modules --exclude '*.test.ts' \
  src deploy/weather-data.service package.json pnpm-lock.yaml pnpm-workspace.yaml \
  "$DEPLOY_HOST:weather-data/app/"
# The tests built it. The server only needs the result, so none of web/'s packages are installed there.
upload --delete web/build web/package.json "$DEPLOY_HOST:weather-data/app/web/"
remote 'umask 077; cat > weather-data/.env' <<EOF
DATABASE_URL="$DATABASE_URL"
PORT=$PORT
FETCH_REGIONS="$FETCH_REGIONS"
FETCH_STATIONS="$FETCH_STATIONS"
NWS_USER_AGENT="$NWS_USER_AGENT"
EOF

step "Installing on the server"
remote bash -s -- "$NODE_VERSION" "$PORT" <<'REMOTE'
set -euo pipefail
cd ~/weather-data
version=$1 port=$2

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

echo "restarting the service"
sudo -n install -m 644 app/weather-data.service /etc/systemd/system/
sudo -n systemctl daemon-reload
sudo -n systemctl enable --quiet weather-data
started=$(date '+%F %T')
sudo -n systemctl restart weather-data
for ((i = 0; ; i++)); do
  if curl -fsS "localhost:$port/healthz" 2>/dev/null; then break; fi
  if ((i == 20)); then
    echo "error: the service isn't answering. Its log:" >&2
    sudo -n journalctl -u weather-data --since "$started" --no-pager >&2
    exit 1
  fi
  sleep 1
done
echo
node/bin/node app/src/main.ts status
REMOTE

step "Deployed"
