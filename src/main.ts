#!/usr/bin/env node
import { existsSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { Command, InvalidArgumentError, Option } from "commander";
import { Db } from "./db.ts";
import { renderHtml } from "./export.ts";
import { DEFAULT_BASE_URL, NwsClient, isoSeconds } from "./nws.ts";

const HOUR = 3_600_000;

function number(value: string): number {
  const n = Number(value);
  if (value.trim() === "" || !Number.isFinite(n)) throw new InvalidArgumentError("Not a number.");
  return n;
}

const program = new Command("weather-data")
  .description("Pull weather observations from the National Weather Service into SQLite.")
  .addOption(new Option("--db <path>", "SQLite database file").env("WEATHER_DB").default("weather.db"))
  .addOption(
    new Option("--user-agent <text>", 'sent to NWS, who ask for contact info, e.g. "weather-data (you@example.com)"')
      .env("NWS_USER_AGENT")
      .default("weather-data/0.1"),
  )
  .addOption(new Option("--base-url <url>", "API base URL").env("NWS_BASE_URL").default(DEFAULT_BASE_URL))
  .configureHelp({ showGlobalOptions: true });

const globals = () => program.opts<{ db: string; userAgent: string; baseUrl: string }>();
const client = () => new NwsClient(globals());

/** Opens the database for commands that only read it. */
function openExisting(): Db {
  const path = globals().db;
  if (!existsSync(path)) throw new Error(`${path} not found: run \`add <STATION>\` first`);
  return new Db(path, { readOnly: true });
}

/** Looks up stations and starts tracking them; returns their canonical ids. */
async function track(db: Db, nws: NwsClient, ids: string[]): Promise<string[]> {
  const tracked = [];
  for (const id of ids) {
    const s = await nws.station(id.toUpperCase());
    db.upsertStation(s);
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
  .action(async (ids: string[]) => {
    await track(new Db(globals().db), client(), ids);
  });

program
  .command("fetch")
  .description("fetch new observations for tracked stations, or just the ones named")
  .argument("[stations...]")
  .option("--backfill-days <n>", "how far back to go for a station with no data yet (NWS keeps ~7)", number, 7)
  .action(async (named: string[], { backfillDays }: { backfillDays: number }) => {
    const db = new Db(globals().db);
    const nws = client();
    const ids = named.length ? await track(db, nws, named) : db.stations().map((s) => s.id);
    if (ids.length === 0) {
      throw new Error("no stations tracked yet: run `add <STATION>` or `find <LAT> <LON>` first");
    }
    for (const id of ids) {
      // Re-fetch a little overlap so late or revised observations get picked up.
      const latest = db.latestObservation(id);
      const since = new Date(latest ? latest.getTime() - 3 * HOUR : Date.now() - backfillDays * 24 * HOUR);
      const observations = await nws.observationsSince(id, since);
      db.upsertObservations(id, observations);
      console.log(`${id}: ${observations.length} observations since ${isoSeconds(since)}`);
    }
  });

program
  .command("status")
  .description("show what's in the database")
  .action(() => {
    const line = (id: string, name: string, n: string, first: string, last: string) =>
      console.log(id.padEnd(6), name.slice(0, 45).padEnd(45), n.padStart(7), "", first.padEnd(20), "", last);
    line("id", "name", "obs", "first", "last");
    for (const s of openExisting().summary()) {
      line(s.id, s.name, String(s.count), s.first ?? "", s.last ?? "");
    }
  });

program
  .command("export")
  .description("write a self-contained HTML page for exploring the data")
  .addOption(
    new Option("-o, --output <path>", "output file").env("WEATHER_EXPORT").default("weather-export.html"),
  )
  .action(({ output }: { output: string }) => {
    const html = renderHtml(openExisting(), basename(globals().db));
    writeFileSync(output, html);
    console.log(`wrote ${output} (${Math.round(Buffer.byteLength(html) / 1024)} KB)`);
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
