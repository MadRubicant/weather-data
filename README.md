# weather-data

Pulls station observations from the National Weather Service API
(<https://api.weather.gov>, free, no key) into a local SQLite file. Later, water and
power data can go in the same database and join on time.

## This is an LLM-generated file

## Setup

Needs Node 24 or newer, which runs the TypeScript directly (there's no build step),
and [pnpm](https://pnpm.io).

```sh
pnpm install
export NWS_USER_AGENT="weather-data (you@example.com)"   # NWS asks for contact info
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

## Data

- `stations`: one row per tracked station.
- `observations`: one row per `(station_id, observed_at)`. The common fields are
  pulled out into columns in SI units (°C, km/h, Pa, m, mm). The full payload is kept
  in `raw_json`, so you can extract more fields later without re-fetching.
  All timestamps are UTC ISO-8601 text.

Config: `--db` / `WEATHER_DB` (default `weather.db`), `export --output` / `WEATHER_EXPORT`,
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

A new server starts with no stations, so the first deploy prints the command to add one.

```sh
ssh <host> tail weather-data/fetch.log   # check on the hourly runs
```

## Development

```sh
pnpm check   # type-check
pnpm test
```

- `src/nws.ts`: API client; responses are validated with zod.
- `src/db.ts`: storage, and the only file that knows about SQLite.
- `src/export.ts`, `src/export-template.html`: the HTML page.
- `src/main.ts`: the CLI.
