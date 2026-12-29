# weather-data

Pulls station observations from the National Weather Service API
(<https://api.weather.gov>, free, no key) into a database. Later, water and
power data can go in the same database and join on time.

## This is an LLM-generated file

## Setup

Needs Node 24 or newer, which runs the TypeScript directly (there's no build step),
and [pnpm](https://pnpm.io).

```sh
pnpm install
cp .env.example .env   # then fill it in
```

## Usage

```sh
node src/main.ts find 47.6062 -122.3321   # stations near a lat/lon
node src/main.ts add KSEA KBFI            # start tracking stations
node src/main.ts fetch                    # pull new observations for all tracked stations
node src/main.ts status                   # what's in the DB
node src/main.ts serve                    # run the web server
```

The NWS API only serves about the **last 7 days** of observations. The web server keeps
the data at most an hour old by itself: it fetches on startup if anything is older than
that, and then every hour. Each fetch picks up from the newest stored observation, with 3
hours of overlap so revised readings get replaced.

## API

`pnpm dev` runs the web server on <http://localhost:3000>, restarting when the code changes.

| Route | Returns |
|---|---|
| `GET /` | the dashboard: the last 7 days, for up to 8 stations. `/?stations=KSEA,KBFI` opens those |
| `GET /api/weather/stations` | tracked stations, and the dates each has data for |
| `GET /api/weather/observations?station=KSEA&from=2026-12-01&to=2026-12-29` | one station's observations |
| `GET /healthz` | whether the server can reach its database, and how fresh the data is |

`from` is included and `to` isn't. They can be dates or times, and default to the last
7 days; a request can cover up to 366 days. Field names and units match the database.

Observations come as one array per column. Position *i* in every column is the same
observation, a missing reading is `null`, and every column has `count` entries:

```json
{ "count": 2, "columns": { "observed_at": ["…", "…"], "temperature_c": [8, null] } }
```

## Environments

The code is the same everywhere; only the settings differ. `DATABASE_URL` picks the
database: a file path means SQLite, and a `postgres://` URL means Postgres.

| | Settings | Database |
|---|---|---|
| Development | `.env` | SQLite, `weather.db` |
| Production | `deploy/deploy.env` | Postgres on the server |

Tables are created and upgraded automatically. Each database has its own migrations, so a
schema change goes in both `src/db/sqlite.ts` and `src/db/postgres.ts`. The storage tests
run against both; for Postgres they use [PGlite](https://pglite.dev), so there's no server
to install.

## Data

- `stations`: one row per tracked station.
- `observations`: one row per `(station_id, observed_at)`. The fields we use are in columns,
  in SI units (°C, km/h, Pa, m, mm). Timestamps are UTC: ISO-8601 text in SQLite,
  `timestamptz` in Postgres.

The full API payloads are kept in files, for debugging and for extracting new fields later
without re-fetching. There's one file per UTC day of fetching, compressed when the day is
over, with one payload per line:

```
data/raw/nws/2026-12-28.jsonl.gz
data/raw/nws/2026-12-29.jsonl
```

To find a row's payload, look in the file for the day of its `fetched_at`, for the line with
its station and time:

```sh
zgrep '"stationId":"KSEA"' data/raw/nws/2026-12-28.jsonl.gz | grep 2026-12-28T20:53
```

A payload is only written again if NWS revises it (`raw_hash` is how we tell), and the
earlier version stays in its file. DuckDB can query the files directly:
`SELECT * FROM 'data/raw/nws/*.jsonl.gz'`.

Config: `--db` / `DATABASE_URL` (default `weather.db`), `--raw-dir` / `RAW_DIR` (default `data/raw`), `--port` / `PORT`,
`--user-agent` / `NWS_USER_AGENT`,
`--base-url` / `NWS_BASE_URL`.

## Deploying

```sh
cp deploy/deploy.env.example deploy/deploy.env   # then fill it in
deploy/deploy.sh
```

Copies the code to `~/weather-data` on the server over SSH, installs a private copy of
Node there, and runs `serve` as a systemd service, which starts on boot and restarts if it
crashes. It's safe to re-run after any change, and never replaces the server's database.

### Setting up a new server

On Ubuntu, install Postgres and create the database, once. `ubuntu` is the Linux user that
the app runs as; Postgres recognizes it, so there's no password.

```sh
sudo apt install postgresql
sudo -u postgres createuser ubuntu
sudo -u postgres createdb --owner ubuntu weather
```

Then deploy. A new server starts with no stations, so add one there. (`fetch` also
gets its data right away; `add` waits for the next hourly fetch.)

```sh
ssh <host> 'cd weather-data && node/bin/node app/src/main.ts fetch KSEA'
```

The app only listens on localhost. Caddy handles HTTPS and forwards to it, in
`/etc/caddy/Caddyfile`:

```
weather.rosewitch.zone {
  reverse_proxy localhost:3000
  encode gzip zstd
}
```

### Checking on it

```sh
ssh <host> journalctl -u weather-data -n 50   # the server's log, including fetches
ssh -t <host> psql weather               # query the database
```

## Development

```sh
pnpm check   # type-check
pnpm test
```

- `src/nws.ts`: API client; responses are validated with zod.
- `src/db/`: storage, with one file per database behind a shared interface.
- `src/web/index.html`: the dashboard, which loads its data from the API.
- `src/ingest.ts`: fetching, and keeping the data fresh.
- `src/raw.ts`: the raw payload files.
- `src/server.ts`, `src/api/`: the web server, with one file per data source in `api/`.
- `src/main.ts`: the CLI.
