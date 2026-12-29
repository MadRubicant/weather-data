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
node src/main.ts export                   # write weather-export.html
```

NWS only serves about the **last 7 days** of observations. To build history, run
`fetch` on a schedule (hourly cron is plenty). Each run picks up from the newest stored
observation, with 3 hours of overlap so revised readings get replaced.

## Exploring the data

```sh
node src/main.ts export            # weather.db -> weather-export.html
explorer.exe weather-export.html   # open it in your Windows browser (from WSL)
```

This writes one self-contained HTML file (no internet needed) with:
- a chart per measurement, with a shared hover crosshair
- filters for date range, stations, metric/US units, and local/UTC time
- a sortable table with CSV download

Rerun it after a `fetch` to refresh the file.

## API

`pnpm dev` runs the web server on <http://localhost:3000>, restarting when the code changes.
It isn't deployed yet.

| Route | Returns |
|---|---|
| `GET /` | the dashboard: the last 7 days, for up to five stations |
| `GET /api/weather/stations` | tracked stations, and the dates each has data for |
| `GET /api/weather/observations?station=KSEA&from=2026-12-01&to=2026-12-29` | one station's observations |
| `GET /healthz` | whether the server can reach its database |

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
- `observations`: one row per `(station_id, observed_at)`. The common fields are
  pulled out into columns in SI units (°C, km/h, Pa, m, mm). The full payload is kept
  in `raw_json`, so you can extract more fields later without re-fetching.
  Timestamps are UTC: ISO-8601 text in SQLite, `timestamptz` in Postgres.

Config: `--db` / `DATABASE_URL` (default `weather.db`), `export --output` / `WEATHER_EXPORT`,
`--user-agent` / `NWS_USER_AGENT`,
`--base-url` / `NWS_BASE_URL`.

## Deploying

```sh
cp deploy/deploy.env.example deploy/deploy.env   # then fill it in
deploy/deploy.sh
```

Copies the code to `~/weather-data` on the server over SSH, installs a private copy of
Node there, and adds a cron entry that runs `deploy/hourly.sh`: fetch new observations,
then export the page to `/var/www/html/weather-export.html` (change it with `EXPORT_PATH`).
It's safe to re-run after any change, and never replaces the server's database.

### Setting up a new server

On Ubuntu, install Postgres and create the database, once. `ubuntu` is the Linux user that
the app runs as; Postgres recognizes it, so there's no password.

```sh
sudo apt install postgresql
sudo -u postgres createuser ubuntu
sudo -u postgres createdb --owner ubuntu weather
```

Then deploy. A new server starts with no stations, so add one there:

```sh
ssh <host> 'cd weather-data && node/bin/node app/src/main.ts add KSEA'
```

### Checking on it

```sh
ssh <host> tail weather-data/fetch.log   # the hourly runs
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
- `src/export.ts`, `src/export-template.html`: the older self-contained page. The live site uses it until the web server is deployed.
- `src/server.ts`, `src/api/`: the web server, with one file per data source in `api/`.
- `src/main.ts`: the CLI.
