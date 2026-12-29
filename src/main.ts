#!/usr/bin/env node
import { existsSync, writeFileSync } from "node:fs";
import { serve } from "@hono/node-server";
import { Command, InvalidArgumentError, Option } from "commander";
import { describeDb, openDb, type Db } from "./db/index.ts";
import { renderHtml } from "./export.ts";
import { DEFAULT_BASE_URL, NwsClient, isoSeconds } from "./nws.ts";
import { createApp } from "./server.ts";

const HOUR = 3_600_000;

// Each environment keeps its settings in a .env file (see .env.example).
// Variables that are already set win over the file.
if (existsSync(".env")) process.loadEnvFile(".env");

function number(value: string): number {
  const n = Number(value);
  if (value.trim() === "" || !Number.isFinite(n)) throw new InvalidArgumentError("Not a number.");
  return n;
}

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
  .configureHelp({ showGlobalOptions: true });

const globals = () => program.opts<{ db: string; userAgent: string; baseUrl: string }>();
const client = () => new NwsClient(globals());

/** Opens the configured database, and closes it afterwards. */
async function withDb(fn: (db: Db) => Promise<void>) {
  const db = await openDb(globals().db);
  try {
    await fn(db);
  } finally {
    await db.close();
  }
}

/** Looks up stations and starts tracking them; returns their canonical ids. */
async function track(db: Db, nws: NwsClient, ids: string[]): Promise<string[]> {
  const tracked = [];
  for (const id of ids) {
    const s = await nws.station(id.toUpperCase());
    await db.upsertStation(s);
    console.log(`tracking ${s.id} (${s.name})`);
    tracked.push(s.id);
  }
  return tracked;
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
  .command("add")
  .description("start tracking stations, e.g. KSEA KBFI")
  .argument("<stations...>")
  .action((ids: string[]) =>
    withDb(async (db) => {
      await track(db, client(), ids);
    }),
  );

program
  .command("fetch")
  .description("fetch new observations for tracked stations, or just the ones named")
  .argument("[stations...]")
  .option("--backfill-days <n>", "how far back to go for a station with no data yet (NWS keeps ~7)", number, 7)
  .action((named: string[], { backfillDays }: { backfillDays: number }) =>
    withDb(async (db) => {
      const nws = client();
      const ids = named.length ? await track(db, nws, named) : (await db.stations()).map((s) => s.id);
      // Not an error: a newly deployed server has no stations yet.
      if (ids.length === 0) console.log("no stations tracked yet: start with `add <STATION>`, e.g. `add KSEA`");
      for (const id of ids) {
        // Re-fetch a little overlap so late or revised observations get picked up.
        const latest = await db.latestObservation(id);
        const since = new Date(latest ? latest.getTime() - 3 * HOUR : Date.now() - backfillDays * 24 * HOUR);
        const observations = await nws.observationsSince(id, since);
        await db.upsertObservations(id, observations);
        console.log(`${id}: ${observations.length} observations since ${isoSeconds(since)}`);
      }
    }),
  );

program
  .command("status")
  .description("show what's in the database")
  .action(() =>
    withDb(async (db) => {
      const line = (id: string, name: string, n: string, first: string, last: string) =>
        console.log(id.padEnd(6), name.slice(0, 45).padEnd(45), n.padStart(7), "", first.padEnd(20), "", last);
      const time = (d: Date | null) => (d ? isoSeconds(d) : "");
      console.log(`database: ${describeDb(globals().db)}`);
      line("id", "name", "obs", "first", "last");
      for (const s of await db.summary()) line(s.id, s.name, String(s.count), time(s.first), time(s.last));
    }),
  );

program
  .command("export")
  .description("write a self-contained HTML page for exploring the data")
  .addOption(
    new Option("-o, --output <path>", "output file").env("WEATHER_EXPORT").default("weather-export.html"),
  )
  .action(({ output }: { output: string }) =>
    withDb(async (db) => {
      const html = await renderHtml(db, describeDb(globals().db));
      writeFileSync(output, html);
      console.log(`wrote ${output} (${Math.round(Buffer.byteLength(html) / 1024)} KB)`);
    }),
  );

program
  .command("serve")
  .description("run the web server")
  .addOption(new Option("--port <n>", "port to listen on").env("PORT").default(3000).argParser(number))
  .addOption(new Option("--host <address>", "address to listen on").env("HOST").default("127.0.0.1"))
  .action(async ({ port, host }: { port: number; host: string }) => {
    // Never closed: this runs until the process is stopped.
    const db = await openDb(globals().db);
    const server = serve({ fetch: createApp(db).fetch, port, hostname: host }, () =>
      console.log(`listening on http://${host}:${port} (database: ${describeDb(globals().db)})`),
    );
    server.on("error", (e) => {
      console.error(`error: ${e.message}`);
      process.exit(1);
    });
    // Finish the requests in progress, then stop.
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
