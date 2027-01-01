#!/usr/bin/env node
import { existsSync } from "node:fs";
import { serve } from "@hono/node-server";
import { Command, InvalidArgumentError, Option } from "commander";
import { describeDb, openDb, type Db } from "./db/index.ts";
import { errorLine, fetchStation, keepFresh } from "./ingest.ts";
import { DEFAULT_BASE_URL, NwsClient, isoSeconds } from "./nws.ts";
import { RawArchive } from "./raw.ts";
import { createApp } from "./server.ts";
import { downloadStationList, parseRegions, parseStationIds, type Selection } from "./stations.ts";

// Each environment keeps its settings in a .env file (see .env.example).
// Variables that are already set win over the file.
if (existsSync(".env")) process.loadEnvFile(".env");

function number(value: string): number {
  const n = Number(value);
  if (value.trim() === "" || !Number.isFinite(n)) throw new InvalidArgumentError("Not a number.");
  return n;
}

/** Makes commander report a parser's errors as bad arguments. */
const argument = <T>(parse: (value: string) => T) => (value: string): T => {
  try {
    return parse(value);
  } catch (e) {
    throw new InvalidArgumentError(errorLine(e));
  }
};

const program = new Command("weather-data")
  .description("Pull weather observations from the National Weather Service into a database.")
  .addOption(
    new Option("--db <url>", "SQLite file, or a postgres:// URL").env("DATABASE_URL").default("weather.db"),
  )
  .addOption(
    new Option("--user-agent <text>", 'sent to NWS, who ask for contact info, e.g. "weather-data (you@example.com)"')
      .env("NWS_USER_AGENT")
      .default("weather-data/0.1"),
  )
  .addOption(new Option("--base-url <url>", "API base URL").env("NWS_BASE_URL").default(DEFAULT_BASE_URL))
  .addOption(new Option("--raw-dir <path>", "where raw API payloads are kept").env("RAW_DIR").default("data/raw"))
  .configureHelp({ showGlobalOptions: true });

const globals = () => program.opts<{ db: string; rawDir: string; userAgent: string; baseUrl: string }>();
const archive = () => new RawArchive(globals().rawDir);
const client = () => new NwsClient(globals());

/** Opens the configured database, and closes it afterwards. */
async function withDb(fn: (db: Db) => Promise<void>) {
  const db = await openDb(globals().db, archive());
  try {
    await fn(db);
  } finally {
    await db.close();
  }
}

program
  .command("find")
  .description("list observation stations near a latitude/longitude, nearest first")
  .argument("<lat>", "latitude", number)
  .argument("<lon>", "longitude", number)
  .option("--limit <n>", "how many to show", number, 10)
  .action(async (lat: number, lon: number, { limit }: { limit: number }) => {
    for (const s of (await client().stationsNear(lat, lon)).slice(0, limit)) {
      const coord = (v: number | null) => (v?.toFixed(4) ?? "-").padStart(10);
      console.log(s.id.padEnd(6), s.name.padEnd(55), coord(s.latitude), coord(s.longitude));
    }
  });

program
  .command("fetch")
  .description("fetch some stations' new observations once, wherever they are, e.g. KSEA KBFI")
  .argument("<stations...>")
  .option("--backfill-days <n>", "how far back to go for a station with no data yet (NWS keeps ~7)", number, 7)
  .action((ids: string[], { backfillDays }: { backfillDays: number }) =>
    withDb(async (db) => {
      const nws = client();
      for (const id of ids) {
        const s = await nws.station(id.toUpperCase());
        await db.upsertStation(s);
        console.log(`${s.id} (${s.name}): ${await fetchStation(db, nws, archive(), s.id, backfillDays)} new or revised observations`);
      }
    }),
  );

program
  .command("status")
  .description("show how many stations there are in each state, and how recent their data is")
  .option("--stations", "list every station, and count its observations (slow once there are many)")
  .action(({ stations: listAll }: { stations?: true }) =>
    withDb(async (db) => {
      const time = (d: Date | null) => (d ? isoSeconds(d) : "");
      console.log(`database: ${describeDb(globals().db)}`);
      if (listAll) {
        const line = (id: string, name: string, n: string, first: string, last: string) =>
          console.log(id.padEnd(6), name.slice(0, 45).padEnd(45), n.padStart(7), "", first.padEnd(20), "", last);
        line("id", "name", "obs", "first", "last");
        for (const s of await db.summary()) line(s.id, s.name, String(s.count), time(s.first), time(s.last));
        return;
      }
      const regionOf = new Map((await db.stations()).map((s) => [s.id, s.region ?? "?"]));
      const regions = new Map<string, { stations: number; withData: number; newest: Date | null }>();
      for (const { id, last } of await db.dateRanges()) {
        const region = regionOf.get(id) ?? "?";
        const r = regions.get(region) ?? { stations: 0, withData: 0, newest: null };
        r.stations++;
        if (last) r.withData++;
        if (last && (!r.newest || last > r.newest)) r.newest = last;
        regions.set(region, r);
      }
      const line = (region: string, n: string, withData: string, newest: string) =>
        console.log(region.padEnd(6), n.padStart(8), withData.padStart(9), "", newest);
      line("region", "stations", "with data", "newest");
      for (const [region, r] of [...regions].sort(([a], [b]) => (a < b ? -1 : 1))) {
        line(region, String(r.stations), String(r.withData), time(r.newest));
      }
    }),
  );

program
  .command("serve")
  .description("run the web server, and fetch the chosen states and stations about once an hour")
  .addOption(
    new Option("--regions <codes>", "states and territories to fetch, e.g. CA,OR,PR; none if empty")
      .env("FETCH_REGIONS")
      .default([], "none")
      .argParser(argument(parseRegions)),
  )
  .addOption(
    new Option("--stations <ids>", "stations to fetch as well, wherever they are, e.g. KSEA,KBFI")
      .env("FETCH_STATIONS")
      .default([], "none")
      .argParser(argument(parseStationIds)),
  )
  .addOption(new Option("--port <n>", "port to listen on").env("PORT").default(3000).argParser(number))
  .addOption(new Option("--host <address>", "address to listen on").env("HOST").default("127.0.0.1"))
  .action(async ({ port, host, regions, stations }: { port: number; host: string } & Selection) => {
    const selection = { regions, stations };
    // Never closed: this runs until the process is stopped.
    const db = await openDb(globals().db, archive());
    const server = serve({ fetch: createApp(db, selection).fetch, port, hostname: host }, () => {
      console.log(`listening on http://${host}:${port} (database: ${describeDb(globals().db)})`);
      void keepFresh({
        db,
        nws: client(),
        archive: archive(),
        selection,
        stationList: () => downloadStationList(globals().userAgent),
      });
    });
    server.on("error", (e) => {
      console.error(`error: ${e.message}`);
      process.exit(1);
    });
    // Finish the requests in progress, then stop. A half-done fetch is rolled back.
    for (const signal of ["SIGINT", "SIGTERM"] as const) {
      process.once(signal, () => server.close(() => process.exit(0)));
    }
  });

try {
  await program.parseAsync();
} catch (e) {
  for (let err: unknown = e, prefix = "error"; err; prefix = "  cause") {
    console.error(`${prefix}: ${err instanceof Error ? err.message : err}`);
    err = err instanceof Error ? err.cause : undefined;
  }
  process.exitCode = 1;
}
