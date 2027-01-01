import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { gzipSync } from "node:zlib";
import { after, test, type TestContext } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { MEASUREMENTS, MEASUREMENT_COLUMNS, describeDb, openDb, type Db } from "./db/index.ts";
import { MIGRATIONS as POSTGRES_MIGRATIONS, PostgresDb, type PgPool } from "./db/postgres.ts";
import { MIGRATIONS as SQLITE_MIGRATIONS, SqliteDb } from "./db/sqlite.ts";
import { fetchStation, keepFresh } from "./ingest.ts";
import { NwsClient, type Observation, type Station } from "./nws.ts";
import { RawArchive, rawHash } from "./raw.ts";
import { createApp } from "./server.ts";
import { downloadStationList, parseRegions, parseStationIds } from "./stations.ts";

const scratch = mkdtempSync(join(tmpdir(), "weather-test-"));
after(() => rmSync(scratch, { recursive: true }));
const tempDir = () => mkdtempSync(join(scratch, "raw-"));

/** An empty in-memory database, with a throwaway raw archive. */
const memoryDb = (archive = new RawArchive(tempDir())) => new SqliteDb(":memory:", archive);

/** A client pointed at a fake local NWS server. */
async function fakeNws(t: TestContext, handler: RequestListener) {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { baseUrl, client: new NwsClient({ baseUrl, userAgent: "test", retryBaseMs: 1, minGapMs: 0 }) };
}

const feature = (timestamp: string, extra = {}) => ({ properties: { timestamp, ...extra } });
const KSEA: Station = { id: "KSEA", name: "Sea-Tac", region: "WA", timeZone: null, elevationM: 130, latitude: 47.4, longitude: -122.3 };

test("follows pages and stops at the requested start time", async (t) => {
  let requests = 0;
  const { baseUrl, client } = await fakeNws(t, (req, res) => {
    requests++;
    const second = req.url!.includes("cursor=2");
    res.end(
      JSON.stringify({
        features: second
          ? [feature("2026-12-01T01:00:00+00:00"), feature("2026-11-30T23:00:00+00:00")]
          : [feature("2026-12-01T03:00:00+00:00"), feature("2026-12-01T02:00:00+00:00")],
        pagination: { next: `${baseUrl}/stations/KSEA/observations?cursor=${second ? 3 : 2}` },
      }),
    );
  });
  const { observations: obs } = await client.observationsSince("KSEA", new Date("2026-12-01T00:00:00Z"));
  assert.deepEqual(obs.map((o) => o.timestamp.getUTCHours()), [3, 2, 1]);
  assert.equal(requests, 2);
});

test("retries server errors, but not client errors", async (t) => {
  let requests = 0;
  const { client } = await fakeNws(t, (req, res) => {
    requests++;
    if (req.url!.includes("NOPE")) res.statusCode = 404;
    else if (requests < 3) res.statusCode = 503;
    res.end(JSON.stringify({ properties: { stationIdentifier: "KSEA", name: "Sea-Tac" } }));
  });
  assert.equal((await client.station("KSEA")).name, "Sea-Tac");
  assert.equal(requests, 3);
  await assert.rejects(client.station("NOPE"), /HTTP 404/);
  assert.equal(requests, 4);
});

test("rejects a response with the wrong shape", async (t) => {
  const { client } = await fakeNws(t, (_req, res) => res.end('{"properties":{}}'));
  await assert.rejects(client.station("KSEA"), /unexpected response/);
});

// ---- Storage: every test here runs against both databases ----------------------

/** PGlite is real Postgres compiled to WebAssembly, so tests need no database server. */
function pglitePool(lite = new PGlite()): PgPool {
  const query = async (sql: string, params?: unknown[]) =>
    params ? lite.query(sql, params) : ((await lite.exec(sql)).at(-1) ?? { rows: [] });
  return { query, connect: async () => ({ query, release() {}, on() {}, off() {} }), end: async () => {} };
}

const backends: Record<string, (archive?: RawArchive) => Promise<Db>> = {
  sqlite: async (archive) => memoryDb(archive),
  postgres: (archive = new RawArchive(tempDir())) => PostgresDb.fromPool(pglitePool(), archive),
};

function observation(timestamp: string, fields: Partial<Observation> = {}): Observation {
  return {
    timestamp: new Date(timestamp),
    textDescription: "",
    temperature: null,
    dewpoint: null,
    relativeHumidity: null,
    windDirection: null,
    windSpeed: null,
    windGust: null,
    barometricPressure: null,
    seaLevelPressure: null,
    visibility: null,
    precipitationLastHour: null,
    precipitationLast3Hours: null,
    precipitationLast6Hours: null,
    windChill: null,
    heatIndex: null,
    rawMessage: null,
    cloudLayers: [],
    presentWeather: [],
    raw: { timestamp, ...fields },
    ...fields,
  };
}

for (const [name, open] of Object.entries(backends)) {
  test(`${name}: stores stations, updating ones it already has`, async () => {
    const db = await open();
    await db.upsertStation(KSEA);
    await db.upsertStation({ ...KSEA, name: "Renamed" });
    assert.deepEqual((await db.stations()).map((s) => ({ ...s })), [{ ...KSEA, name: "Renamed" }]);
    assert.equal(await db.latestObservation("KSEA"), null);
    assert.deepEqual({ ...(await db.summary())[0] }, { id: "KSEA", name: "Renamed", count: 0, first: null, last: null });
  });

  test(`${name}: re-fetched observations replace the old ones`, async () => {
    const db = await open();
    await db.upsertStation(KSEA);
    const first = "2026-12-01T00:00:00Z", last = "2026-12-01T01:00:00Z";
    await db.upsertObservations("KSEA", [
      observation(last, { textDescription: "Rain", windSpeed: 12.5 }),
      observation(first, { temperature: 8 }),
    ]);
    await db.upsertObservations("KSEA", [observation(first, { temperature: 9.25 })]);

    const rows = await db.observations("KSEA");
    assert.deepEqual(rows.map((r) => r.observed_at), [new Date(first), new Date(last)]);
    assert.deepEqual(rows.map((r) => r.temperature_c), [9.25, null]);
    assert.deepEqual(rows.map((r) => r.wind_speed_kmh), [null, 12.5]);
    assert.deepEqual(rows.map((r) => r.description), [null, "Rain"]);
    assert.deepEqual(await db.latestObservation("KSEA"), new Date(last));
    const [summary] = await db.summary();
    assert.deepEqual([summary!.count, summary!.first, summary!.last], [2, new Date(first), new Date(last)]);
  });

  test(`${name}: a failed batch stores nothing`, async () => {
    const db = await open();
    await db.upsertStation(KSEA);
    const bad = { ...observation("2026-12-01T01:00:00Z"), timestamp: new Date(NaN) };
    await assert.rejects(db.upsertObservations("KSEA", [observation("2026-12-01T00:00:00Z"), bad]));
    assert.equal((await db.observations("KSEA")).length, 0);
  });

  test(`${name}: archives each payload once, and again if NWS revises it`, async () => {
    const archive = new RawArchive(tempDir());
    const db = await open(archive);
    await db.upsertStation(KSEA);
    const day1 = new Date("2026-12-01T23:30:00Z"), day2 = new Date("2026-12-02T00:30:00Z");
    const a = observation("2026-12-01T22:00:00Z", { temperature: 1 });
    const b = observation("2026-12-01T23:00:00Z", { temperature: 2 });
    const revised = observation("2026-12-01T23:00:00Z", { temperature: 3 });
    const c = observation("2026-12-02T00:00:00Z", { temperature: 4 });

    assert.equal(await db.upsertObservations("KSEA", [b, a], day1), 2);
    assert.equal(await db.upsertObservations("KSEA", [b, a], day1), 0); // unchanged
    assert.equal(await db.upsertObservations("KSEA", [c, revised, a], day2), 2);
    assert.equal(await db.upsertObservations("KSEA", [], day2), 0);

    assert.deepEqual(archive.readDay(day1), [b.raw, a.raw]);
    assert.deepEqual(archive.readDay(day2), [c.raw, revised.raw]);
    assert.deepEqual((await db.observations("KSEA")).map((r) => r.temperature_c), [1, 3, 4]);
  });

  test(`${name}: of different readings for the same time, always stores the same one`, async () => {
    const archive = new RawArchive(tempDir());
    const db = await open(archive);
    await db.upsertStation(KSEA);
    const at = "2026-12-01T22:00:00Z", day = new Date("2026-12-01T23:30:00Z");
    const metar = observation(at, { rawMessage: "KSEA 012200Z", temperature: 1 });
    const fuller = observation(at, { temperature: 2, dewpoint: 1 });
    const bare = observation(at, { temperature: 3 });
    const twin = observation(at, { temperature: 4 }); // as good as `bare`
    const stored = async () => (await db.observations("KSEA")).map((r) => r.temperature_c);

    assert.equal(await db.upsertObservations("KSEA", [bare, twin], day), 1);
    const first = await stored();
    assert.equal(await db.upsertObservations("KSEA", [twin, bare], day), 0); // in any order
    assert.deepEqual(await stored(), first);
    assert.equal(archive.readDay(day).length, 2); // both kept, once

    assert.equal(await db.upsertObservations("KSEA", [fuller, bare], day), 1);
    assert.deepEqual(await stored(), [2]);
    assert.equal(await db.upsertObservations("KSEA", [fuller, metar, bare], day), 1);
    assert.deepEqual(await stored(), [1]);
    assert.equal(await db.upsertObservations("KSEA", [bare, metar, fuller], day), 0);
  });

  test(`${name}: stores nothing if the payloads can't be archived`, async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "nws"), ""); // a file where the archive's folder should be
    const db = await open(new RawArchive(dir));
    await db.upsertStation(KSEA);
    await assert.rejects(db.upsertObservations("KSEA", [observation("2026-12-01T00:00:00Z")]));
    assert.equal((await db.observations("KSEA")).length, 0);
    assert.equal(await db.latestObservation("KSEA"), null);
  });

  test(`${name}: fetches the stations in the latest list for the chosen regions`, async () => {
    const db = await open();
    const at = (id: string, region: string): Station => ({ ...KSEA, id, region });
    const ids = async (...regions: string[]) => (await db.stationsToFetch(regions, [])).map((s) => s.id);
    await db.upsertStation({ ...KSEA, region: null }); // from before there were lists
    assert.deepEqual(await ids("WA"), []);

    const day1 = new Date("2026-12-01T00:00:00Z"), day2 = new Date("2026-12-02T00:00:00Z");
    await db.listStations([at("KSFO", "CA"), at("KOLD", "CA"), at("KSEA", "WA"), at("TJSJ", "PR")], day1);
    assert.deepEqual(await ids("CA"), ["KOLD", "KSFO"]);
    assert.deepEqual(await ids("CA", "PR"), ["KOLD", "KSFO", "TJSJ"]);
    assert.deepEqual(await ids(), []);

    await db.listStations([at("KSFO", "CA"), at("KNEW", "CA")], day2); // KOLD is gone; WA isn't updated
    assert.deepEqual(await ids("CA", "WA"), ["KNEW", "KSEA", "KSFO"]);
    assert.deepEqual(await db.regionsListedAt(), new Map([["CA", day2], ["WA", day1], ["PR", day1]]));
    assert.ok((await db.stations()).some((s) => s.id === "KOLD"));

    // By id: one in a region too, one in no region, one that's no longer listed, one we don't have.
    await db.upsertStation({ ...KSEA, id: "KXYZ", region: null });
    const byId = await db.stationsToFetch(["CA"], ["KNEW", "KXYZ", "KOLD", "KNOPE"]);
    assert.deepEqual(byId.map((s) => s.id), ["KNEW", "KOLD", "KSFO", "KXYZ"]);
    assert.deepEqual((await db.stationsToFetch([], ["KSEA"])).map((s) => s.id), ["KSEA"]);

    // Looking a station up can't move it to another region, or forget that it's listed.
    await db.upsertStation({ ...at("KSFO", "NV"), name: "San Francisco", timeZone: "America/Los_Angeles" });
    await db.upsertObservations("KSFO", [], day2);
    assert.deepEqual(await db.stationsToFetch(["CA"], []), [
      { id: "KNEW", lastFetchedAt: null, notFoundAt: null },
      { id: "KSFO", lastFetchedAt: day2, notFoundAt: null },
    ]);

    // A station is missing until something is fetched for it.
    await db.markNotFound("KSFO", day2);
    assert.deepEqual((await db.stationsToFetch([], ["KSFO"]))[0]!.notFoundAt, day2);
    await db.upsertObservations("KSFO", [], day2);
    assert.equal((await db.stationsToFetch([], ["KSFO"]))[0]!.notFoundAt, null);
    const sfo = (await db.stations()).find((s) => s.id === "KSFO")!;
    assert.deepEqual([sfo.name, sfo.region], ["San Francisco", "CA"]);
  });
}

// ---- Raw archive ---------------------------------------------------------------

test("archive files are compressed once their day is over, and stay readable", async (t) => {
  t.mock.method(console, "log", () => {});
  const dir = tempDir(), files = () => readdirSync(join(dir, "nws")).sort();
  const archive = new RawArchive(dir);
  const day1 = new Date("2026-12-01T12:00:00Z"), day2 = new Date("2026-12-02T12:00:00Z");
  await archive.compressFinished(day2); // nothing there yet
  archive.append([{ n: 1 }, { n: 2 }], day1);
  archive.append([{ n: 3 }], day2);

  await archive.compressFinished(new Date("2026-12-02T00:30:00Z")); // too soon after midnight
  assert.deepEqual(files(), ["2026-12-01.jsonl", "2026-12-02.jsonl"]);
  await archive.compressFinished(day2);
  assert.deepEqual(files(), ["2026-12-01.jsonl.gz", "2026-12-02.jsonl"]);
  assert.deepEqual(archive.readDay(day1), [{ n: 1 }, { n: 2 }]);

  archive.append([{ n: 4 }], day1); // a late write is added to the compressed file
  assert.deepEqual(archive.readDay(day1), [{ n: 1 }, { n: 2 }, { n: 4 }]);
  await archive.compressFinished(day2);
  assert.deepEqual(files(), ["2026-12-01.jsonl.gz", "2026-12-02.jsonl"]);
  assert.deepEqual(archive.readDay(day1), [{ n: 1 }, { n: 2 }, { n: 4 }]);
});

test("a file that can't be compressed doesn't hold up the others, or leave files open", async (t) => {
  t.mock.method(console, "log", () => {});
  const errors = t.mock.method(console, "error", () => {});
  const dir = tempDir(), archive = new RawArchive(dir), files = () => readdirSync(join(dir, "nws")).sort();
  const openFiles = () => readdirSync("/proc/self/fd").length;
  archive.append([{ n: 1 }], new Date("2026-12-01T12:00:00Z"));
  writeFileSync(join(dir, "nws/2026-12-01.jsonl.gz"), "not gzip");
  archive.append([{ n: 2 }], new Date("2026-12-02T12:00:00Z"));
  const before = openFiles();
  for (let i = 0; i < 5; i++) await archive.compressFinished(new Date("2026-12-03T12:00:00Z"));
  assert.deepEqual(files(), ["2026-12-01.jsonl", "2026-12-01.jsonl.gz", "2026-12-02.jsonl.gz"]); // nothing lost
  assert.equal(errors.mock.callCount(), 5);
  assert.match(String(errors.mock.calls[0]!.arguments[0]), /could not compress .*2026-12-01/);
  assert.ok(openFiles() <= before);
});

test("a line cut short by a crash doesn't damage the ones after it", () => {
  const dir = tempDir(), archive = new RawArchive(dir), day = new Date("2026-12-01T12:00:00Z");
  archive.append([{ n: 1 }], day);
  appendFileSync(join(dir, "nws/2026-12-01.jsonl"), '{"n":');
  archive.append([{ n: 2 }], day);
  assert.deepEqual(archive.readDay(day), [{ n: 1 }, { n: 2 }]);
});

/** Real payloads, cut down: one from a METAR, one from in between. */
const PAYLOADS = [
  {
    stationId: "KSEA",
    timestamp: "2026-12-01T00:53:00+00:00",
    rawMessage: "KSEA 010053Z 10012KT",
    temperature: { unitCode: "wmoUnit:degC", value: 8.9 },
    cloudLayers: [{ base: { unitCode: "wmoUnit:m", value: 609.6 }, amount: "FEW" }],
    presentWeather: [{ intensity: "light", modifier: null, weather: "rain", rawString: "-RA" }],
  },
  { stationId: "KSEA", timestamp: "2026-12-01T00:55:00+00:00", rawMessage: "", cloudLayers: [], presentWeather: [] },
];
const EXTRAS = [
  ["KSEA 010053Z 10012KT", [{ amount: "FEW", base_m: 609.6 }], PAYLOADS[0]!.presentWeather, rawHash(PAYLOADS[0])],
  [null, null, null, rawHash(PAYLOADS[1])],
];
const SELECT_EXTRAS = "SELECT metar_text, cloud_layers, present_weather, raw_hash FROM observations ORDER BY observed_at";
const asExtras = (rows: unknown[]) =>
  (rows as Record<string, unknown>[]).map((r) => [
    r.metar_text,
    ...[r.cloud_layers, r.present_weather].map((v) => (typeof v === "string" ? JSON.parse(v) : v)),
    Buffer.from(r.raw_hash as Uint8Array).toString("hex"),
  ]);

/** The schema before raw_json moved out, with PAYLOADS fetched on two different days. */
const OLD_ROWS = `
  INSERT INTO stations (station_id, name) VALUES ('KSEA', 'Sea-Tac');
  ${PAYLOADS.map((p, i) => `INSERT INTO observations (station_id, observed_at, raw_json, fetched_at)
    VALUES ('KSEA', '${p.timestamp.replace("+00:00", "Z")}', '${JSON.stringify(p)}', '2026-12-0${i + 1}T01:00:00Z');`).join("")}
`;
const checkArchive = (archive: RawArchive) =>
  PAYLOADS.forEach((p, i) => assert.deepEqual(archive.readDay(new Date(`2026-12-0${i + 1}T01:00:00Z`)), [p]));

test("sqlite: upgrading moves raw_json into the archive", async (t) => {
  t.mock.method(console, "log", () => {});
  const path = join(tempDir(), "old.db"), old = new DatabaseSync(path);
  for (const sql of SQLITE_MIGRATIONS.slice(0, 2)) old.exec(sql as string);
  old.exec(`PRAGMA user_version = 2; ${OLD_ROWS}`);
  old.close();

  // If the archive can't be written, nothing is lost and it can be retried.
  const blocked = tempDir();
  writeFileSync(join(blocked, "nws"), "");
  assert.throws(() => new SqliteDb(path, new RawArchive(blocked)));

  const archive = new RawArchive(tempDir());
  await new SqliteDb(path, archive).close();
  checkArchive(archive);
  const raw = new DatabaseSync(path);
  assert.deepEqual(asExtras(raw.prepare(SELECT_EXTRAS).all()), EXTRAS);
  assert.throws(() => raw.prepare("SELECT raw_json FROM observations"), /no such column/);
  raw.close();
});

test("postgres: upgrading moves raw_json into the archive", async (t) => {
  t.mock.method(console, "log", () => {});
  const lite = new PGlite();
  for (const sql of POSTGRES_MIGRATIONS.slice(0, 2)) await lite.exec(sql as string);
  await lite.exec(`CREATE TABLE schema_migrations (version integer PRIMARY KEY, applied_at timestamptz DEFAULT now());
    INSERT INTO schema_migrations VALUES (1), (2); ${OLD_ROWS}`);

  const blocked = tempDir();
  writeFileSync(join(blocked, "nws"), "");
  await assert.rejects(PostgresDb.fromPool(pglitePool(lite), new RawArchive(blocked)));

  const archive = new RawArchive(tempDir());
  await PostgresDb.fromPool(pglitePool(lite), archive);
  checkArchive(archive);
  assert.deepEqual(asExtras((await lite.query(SELECT_EXTRAS)).rows), EXTRAS);
  await assert.rejects(lite.query("SELECT raw_json FROM observations"), /does not exist/);
});

// ---- API: also against both databases -----------------------------------------

type ObservationsResponse = {
  count: number;
  from: string;
  to: string;
  columns: Record<string, (string | number | null)[]>;
};

/** Requests a path that should succeed, and returns its JSON. */
async function getJson<T>(db: Db, path: string): Promise<T> {
  const res = await createApp(db).request(path);
  assert.equal(res.status, 200, await res.clone().text());
  return (await res.json()) as T;
}

for (const [name, open] of Object.entries(backends)) {
  // The API sends each column separately, so one dropped entry would silently pair every
  // later value with the wrong time. Here every value is unique to its row and column, with
  // gaps scattered around, so any dropped, shifted or swapped value makes a mismatch.
  test(`${name}: API columns line up, row by row, with what was stored`, async () => {
    const ROWS = 200;
    const start = Date.parse("2026-12-01T00:00:00Z");
    const expected = Array.from({ length: ROWS }, (_, r) => {
      const row: Record<string, string | number | null> = {
        observed_at: new Date(start + r * 300_000).toISOString().replace(".000Z", "Z"),
        description: r % 5 === 2 ? null : `row ${r}`,
      };
      MEASUREMENT_COLUMNS.forEach((column, c) => {
        // Each column has its own pattern of gaps. The first is never null, the last always is.
        const isGap = c === MEASUREMENT_COLUMNS.length - 1 || (c > 0 && (r * 7 + c * 3) % (c + 2) === 0);
        row[column] = isGap ? null : r * 100 + c + 0.5;
      });
      return row;
    });

    const db = await open();
    await db.upsertStation(KSEA);
    await db.upsertStation({ ...KSEA, id: "KBFI" });
    const stored = expected.map((row) =>
      observation(row.observed_at as string, {
        textDescription: row.description as string | null,
        ...Object.fromEntries(MEASUREMENT_COLUMNS.map((c) => [MEASUREMENTS[c], row[c]])),
      }),
    );
    // Stored newest first, as NWS sends them, with another station's readings at the same times.
    await db.upsertObservations("KSEA", stored.toReversed());
    await db.upsertObservations("KBFI", stored.map((o) => ({ ...o, temperature: -1 })));

    const { count, columns } = await getJson<ObservationsResponse>(
      db,
      "/api/weather/observations?station=KSEA&from=2026-12-01&to=2026-12-02",
    );

    assert.equal(count, ROWS);
    assert.deepEqual(Object.keys(columns), ["observed_at", "description", ...MEASUREMENT_COLUMNS]);
    for (const [column, values] of Object.entries(columns)) {
      assert.equal(values.length, count, `${column} has the wrong number of entries`);
    }
    const rebuilt = expected.map((_, r) =>
      Object.fromEntries(Object.entries(columns).map(([column, values]) => [column, values[r]])),
    );
    assert.deepEqual(rebuilt, expected);
  });

  test(`${name}: API ranges include from, exclude to, and default to the last 7 days`, async () => {
    const db = await open();
    await db.upsertStation(KSEA);
    const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
    await db.upsertObservations("KSEA", [
      ...["2025-06-01T00:00:00Z", "2025-06-01T12:00:00Z", "2025-06-02T00:00:00Z"].map((t) => observation(t)),
      observation(ago(8)),
      observation(ago(6)),
    ]);
    const times = async (query: string) =>
      (await getJson<ObservationsResponse>(db, `/api/weather/observations?${query}`)).columns.observed_at;

    assert.deepEqual(await times("station=ksea&from=2025-06-01&to=2025-06-02"), [
      "2025-06-01T00:00:00Z",
      "2025-06-01T12:00:00Z",
    ]);
    assert.deepEqual(await times("station=KSEA&from=2025-06-01T14:00:00%2B02:00&to=2025-06-01T12:00:01Z"), [
      "2025-06-01T12:00:00Z",
    ]);
    assert.equal((await times("station=KSEA"))!.length, 1);
    assert.deepEqual(await times("station=KSEA&from=2024-01-01&to=2024-02-01"), []);
  });

  test(`${name}: API lists stations with their date ranges`, async () => {
    const db = await open();
    await db.upsertStation(KSEA);
    await db.upsertObservations("KSEA", [observation("2026-12-01T00:00:00Z"), observation("2026-12-02T00:00:00Z")]);
    assert.deepEqual(await getJson(db, "/api/weather/stations"), {
      stations: [
        {
          station: "KSEA",
          name: "Sea-Tac",
          region: "WA",
          latitude: 47.4,
          longitude: -122.3,
          elevation_m: 130,
          time_zone: null,
          first_observed_at: "2026-12-01T00:00:00Z",
          last_observed_at: "2026-12-02T00:00:00Z",
        },
      ],
    });
  });
}

const CA = ["KBAD", "KOAK", "KSFO"].map((id): Station => ({ ...KSEA, id, region: "CA" }));

/** Runs the fetcher for a moment. Returns the stations it fetched observations for, in order. */
async function runFetcher(t: TestContext, db: Db, { regions = ["CA"], stations = [] as string[], list = async () => [...CA, KSEA] } = {}) {
  const fetched: string[] = [];
  const { client: nws } = await fakeNws(t, (req, res) => {
    const [, , id, observations] = req.url!.split("/");
    if (observations) fetched.push(id!);
    if (id === "KBAD") res.statusCode = 404;
    res.end(
      JSON.stringify(
        observations
          ? { features: [feature(new Date().toISOString())] }
          : { properties: { stationIdentifier: id, name: `${id} Airport`, timeZone: "America/Los_Angeles" } },
      ),
    );
  });
  const log = (["log", "warn", "error"] as const).map((k) => t.mock.method(console, k, () => {}));
  await keepFresh({ db, nws, archive: new RawArchive(tempDir()), selection: { regions, stations }, stationList: list, signal: AbortSignal.timeout(400) });
  const lines = log.flatMap((m) => m.mock.calls.map((c) => String(c.arguments[0])));
  log.forEach((m) => m.mock.restore());
  return { fetched, lines };
}

test("the fetcher catches up on overdue stations in its regions, then waits", async (t) => {
  const db = memoryDb();
  await db.upsertStation({ ...KSEA, region: null });
  const first = await runFetcher(t, db);
  assert.deepEqual(first.fetched, ["KOAK", "KSFO"]); // KBAD fails on lookup, without stopping the rest
  assert.equal(first.lines.filter((l) => /^KBAD: fetch failed: .*404/.test(l)).length, 1); // not in a loop
  const stations = new Map((await db.stations()).map((s) => [s.id, s]));
  assert.equal(stations.get("KSFO")!.name, "KSFO Airport");
  assert.equal(stations.get("KSEA")!.region, "WA"); // known now, but not fetched

  // After a restart, the list is still current, nothing that worked is due, and we remember
  // that KBAD doesn't exist.
  const noList = async () => assert.fail("shouldn't download the list again");
  const second = await runFetcher(t, db, { list: noList });
  assert.deepEqual(second.fetched, []);
  assert.ok(!second.lines.some((l) => l.startsWith("KBAD")));
  assert.ok(second.lines.some((l) => l.startsWith("fetching 2 stations")));

  // A day later, it gets another try.
  await db.markNotFound("KBAD", new Date(Date.now() - 25 * 3_600_000));
  assert.ok((await runFetcher(t, db, { list: noList })).lines.some((l) => l.startsWith("KBAD: fetch failed")));
  assert.ok(!second.lines.some((l) => l.includes("shouldn't")));

  // The one that's been waiting longest goes first.
  await db.upsertObservations("KSFO", [], new Date(Date.now() - 3 * 3_600_000));
  await db.upsertObservations("KOAK", [], new Date(Date.now() - 2 * 3_600_000));
  assert.deepEqual((await runFetcher(t, db, { list: noList })).fetched, ["KSFO", "KOAK"]);
});

test("stations chosen by id are fetched on top of the regions, or on their own", async (t) => {
  const both = await runFetcher(t, memoryDb(), { stations: ["KSEA", "KSFO", "KNEW"] });
  assert.deepEqual(both.fetched.sort(), ["KNEW", "KOAK", "KSEA", "KSFO"]); // each once

  const db = memoryDb();
  const alone = await runFetcher(t, db, { regions: [], stations: ["KSEA"], list: async () => assert.fail("not needed") });
  assert.deepEqual(alone.fetched, ["KSEA"]);
  assert.ok(!alone.lines.some((l) => /warning|not needed/.test(l)));
  assert.equal((await db.stations())[0]!.name, "KSEA Airport");
});

test("an empty selection fetches nothing, and warns", async (t) => {
  const { fetched, lines } = await runFetcher(t, memoryDb(), { regions: [] });
  assert.deepEqual(fetched, []);
  assert.match(lines.join(), /warning: FETCH_REGIONS and FETCH_STATIONS are empty/);
});

test("if the station list is unavailable or useless, the stations we have are still fetched", async (t) => {
  for (const list of [() => Promise.reject(new Error("down")), async () => [KSEA]]) {
    const db = memoryDb();
    await db.listStations(CA.slice(1), new Date("2026-12-01T00:00:00Z"));
    const { fetched, lines } = await runFetcher(t, db, { list });
    assert.deepEqual(fetched, ["KOAK", "KSFO"]);
    assert.match(lines.join("\n"), /could not update the station list/);
  }
});

test("parses region and station lists", () => {
  assert.deepEqual(parseStationIds(" ksea, K1O2 KSEA"), ["KSEA", "K1O2"]);
  assert.throws(() => parseStationIds("KSEA;KBFI"), /not a station id/);
  assert.deepEqual(parseRegions(" ca, OR pr,,CA "), ["CA", "OR", "PR"]);
  assert.deepEqual(parseRegions(""), []);
  assert.throws(() => parseRegions("CA,CAL,XX"), /CAL, XX/);
});

test("reads the station list", async (t) => {
  const station = (icaoId: string | null, country: string, state: string, siteType = ["METAR", "TAF"]) =>
    ({ id: "x", icaoId, site: "Somewhere", lat: 1, lon: 2, elev: 3, country, state, siteType });
  const list = [
    station("KSFO", "US", "CA"),
    station("TJSJ", "PR", ""),
    station("PMDY", "UM", "MQ"),
    station("XXCA", "MX", "CA"), // a CA that isn't California
    station("KTAF", "US", "CA", ["TAF"]),
    station(null, "US", "CA"),
  ];
  const expected = [["KSFO", "CA"], ["TJSJ", "PR"], ["PMDY", "UM"]];
  let body: unknown[] = list;
  const { baseUrl } = await fakeNws(t, (_req, res) => res.end(gzipSync(JSON.stringify(body))));
  const read = async () => (await downloadStationList("test", baseUrl)).map((s) => [s.id, s.region]);
  assert.deepEqual(await read(), expected);

  // A few bad entries are skipped; many mean that the format has changed.
  const warn = t.mock.method(console, "warn", () => {});
  const foreign = Array.from({ length: 200 }, () => station("EGLL", "GB", ""));
  body = [{ icaoId: "LFPG", siteType: null }, "nonsense", ...list, ...foreign];
  assert.deepEqual(await read(), expected);
  assert.match(String(warn.mock.calls[0]!.arguments[0]), /skipped 2 unreadable/);
  body = [...list, ...list.map((s) => ({ ...s, siteType: "METAR" }))];
  await assert.rejects(read(), /can't read 6 of 12/);
});

test("a measurement in an unexpected unit is dropped and logged, and the rest is kept", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const wind = { unitCode: "wmoUnit:m_s-1", value: 10 };
  const reading = (minute: number) =>
    feature(`2026-12-01T00:0${minute}:00Z`, {
      windSpeed: wind,
      windGust: { unitCode: "wmoUnit:m_s-1", value: null }, // nothing lost, so nothing to say
      temperature: { unitCode: "wmoUnit:degC", value: 8 },
      visibility: { value: 100 },
      cloudLayers: [{ amount: "FEW", base: { unitCode: "wmoUnit:ft", value: 900 } }],
    });
  const { client } = await fakeNws(t, (_req, res) => res.end(JSON.stringify({ features: [reading(2), reading(1)] })));
  const { observations: [o] } = await client.observationsSince("KSEA", new Date("2026-12-01T00:00:00Z"));
  assert.deepEqual([o!.windSpeed, o!.temperature, o!.visibility], [null, 8, null]);
  assert.deepEqual(o!.cloudLayers, [{ amount: "FEW", base_m: null }]);
  assert.deepEqual((o!.raw as { windSpeed: unknown }).windSpeed, wind); // so it can be recovered
  assert.deepEqual(warn.mock.calls.map((c) => c.arguments[0]), [
    "warning: KSEA: ignored 2 readings of windSpeed in wmoUnit:m_s-1 instead of wmoUnit:km_h-1",
    "warning: KSEA: ignored 2 readings of visibility in no unit instead of wmoUnit:m",
    "warning: KSEA: ignored 2 readings of cloud base in wmoUnit:ft instead of wmoUnit:m",
  ]);
});

test("readings that don't make sense are skipped, logged once and archived, and the rest stored", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const ago = (hours: number) => `${new Date(Date.now() - hours * 3_600_000).toISOString().slice(0, 19)}Z`;
  const good = feature(ago(1)), older = feature(ago(3));
  const bad = [
    feature(ago(2), { cloudLayers: [{ amount: null }] }),
    feature(ago(-120)), // five days ahead
    { properties: { temperature: { unitCode: "wmoUnit:degC", value: 1 } } }, // no time
  ];
  let features = [bad[1]!, good, bad[0]!, bad[2]!, older];
  const urls: string[] = [];
  const { client } = await fakeNws(t, (req, res) => {
    urls.push(req.url!);
    res.end(JSON.stringify({ features }));
  });
  const archive = new RawArchive(tempDir()), db = memoryDb(archive);
  await db.upsertStation(KSEA);
  assert.equal(await fetchStation(db, client, archive, "KSEA"), 2);
  assert.equal(await fetchStation(db, client, archive, "KSEA"), 0);

  // The second fetch starts from the newest good reading, not the one in the future.
  const start = Date.parse(new URL(urls[1]!, "http://x").searchParams.get("start")!);
  assert.ok(Math.abs(start - Date.parse(ago(4))) < 5000);
  const lines = warn.mock.calls.map((c) => String(c.arguments[0]));
  assert.equal(lines.length, 3);
  assert.match(lines[0]!, /KSEA: skipped the reading at .*in the future/);
  assert.match(lines[1]!, /cloudLayers.0.amount/);
  assert.match(lines[2]!, /an unknown time: timestamp/);
  const saved = archive.readDay(new Date());
  assert.equal(saved.length, 5);
  for (const b of bad) assert.ok(saved.some((p) => rawHash(p) === rawHash(b.properties)));

  // If nothing makes sense, that's a failure, every time.
  features = bad;
  for (let i = 0; i < 2; i++) await assert.rejects(fetchStation(db, client, archive, "KSEA"), /none of its 3 readings/);
});

test("postgres: losing the connection during a transaction is an error, not a crash", async () => {
  const lite = pglitePool(), released: unknown[] = [];
  let failing = false;
  const pool: PgPool = {
    ...lite,
    async connect() {
      const events = new EventEmitter(), client = await lite.connect();
      return Object.assign(events, {
        release: (discard?: boolean) => void released.push(discard),
        query: async (sql: string, params?: unknown[]) => {
          if (!failing || !sql.includes("UPDATE stations")) return client.query(sql, params);
          events.emit("error", new Error("Connection terminated")); // throws if nobody is listening
          await client.query("ROLLBACK");
          throw new Error("Connection terminated unexpectedly");
        },
      });
    },
  };
  const db = await PostgresDb.fromPool(pool, new RawArchive(tempDir()));
  await db.upsertStation(KSEA);
  failing = true;
  await assert.rejects(db.upsertObservations("KSEA", [observation("2026-12-01T00:00:00Z")]), /terminated unexpectedly/);
  assert.equal(released.at(-1), true); // not reused
  failing = false;
  assert.equal(await db.upsertObservations("KSEA", [observation("2026-12-01T00:00:00Z")]), 1);
  assert.equal(released.at(-1), false);
});

test("healthz doesn't count stations that NWS doesn't have as overdue", async () => {
  const db = memoryDb();
  await db.listStations(CA, new Date());
  await db.markNotFound("KBAD", new Date());
  const res = await createApp(db, { regions: ["CA"], stations: [] }).request("/healthz");
  assert.deepEqual(await res.json(), { ok: true, regions: ["CA"], stations: 3, overdue: 2, not_found: 1 });
});

test("backfillDays only applies to a station with no data", async (t) => {
  const starts: number[] = [];
  const { client } = await fakeNws(t, (req, res) => {
    starts.push(Date.parse(new URL(req.url!, "http://x").searchParams.get("start")!));
    res.end('{"features":[]}');
  });
  const db = memoryDb(), archive = new RawArchive(tempDir()), hoursAgo = (h: number) => Date.now() - h * 3_600_000;
  await db.upsertStation(KSEA);
  await fetchStation(db, client, archive, "KSEA", 1);
  await db.upsertObservations("KSEA", [observation(new Date(hoursAgo(96)).toISOString())]);
  await fetchStation(db, client, archive, "KSEA", 1); // must not skip the days in between
  for (const [i, hours] of [24, 99].entries()) assert.ok(Math.abs(starts[i]! - hoursAgo(hours)) < 5000);
});

test("sqlite: waits while another process is writing", async () => {
  const path = join(tempDir(), "busy.db");
  const db = new SqliteDb(path, new RawArchive(tempDir()));
  const script = `
    const db = new (require("node:sqlite").DatabaseSync)(process.argv[1]);
    db.exec("BEGIN IMMEDIATE");
    console.log("locked");
    setTimeout(() => db.exec("COMMIT"), 500);`;
  const other = spawn(process.execPath, ["-e", script, path], { stdio: ["ignore", "pipe", "inherit"] });
  await once(other.stdout, "data");
  await db.upsertStation(KSEA);
  assert.equal((await db.stations()).length, 1);
  if (other.exitCode === null) await once(other, "exit");
  await db.close();
});

test("requests are spaced out", async (t) => {
  const { baseUrl } = await fakeNws(t, (_req, res) => res.end('{"features":[]}'));
  const nws = new NwsClient({ baseUrl, userAgent: "test", minGapMs: 100 });
  const start = performance.now();
  await Promise.all([1, 2, 3, 4].map(() => nws.observationsSince("KSEA", new Date())));
  assert.ok(performance.now() - start >= 290);
});

test("healthz counts the stations that are overdue", async () => {
  const db = memoryDb();
  await db.listStations(CA, new Date());
  await db.upsertObservations("KSFO", []);
  await db.upsertObservations("KOAK", [], new Date(Date.now() - 3 * 3_600_000));
  const res = await createApp(db, { regions: ["CA"], stations: ["KNOPE"] }).request("/healthz");
  assert.deepEqual(await res.json(), { ok: true, regions: ["CA"], stations: 4, overdue: 3, not_found: 0 });
});

test("API explains bad requests", async () => {
  const db = memoryDb();
  await db.upsertStation(KSEA);
  const cases: [query: string, status: number, error: RegExp][] = [
    ["", 400, /^station: required/],
    ["station=KSEA&from=yesterday", 400, /^from: expected a UTC date/],
    ["station=KSEA&from=2026-02-30", 400, /^from: expected a UTC date/],
    ["station=KSEA&from=2026-12-02&to=2026-12-01", 400, /^from: must be before/],
    ["station=KSEA&from=2024-01-01&to=2025-01-02", 400, /at most 366 days/],
    ["station=KSEA&from=2024-01-01&to=2025-01-01", 200, /^undefined$/], // exactly the limit
    ["station=NOPE", 404, /NOPE isn't in the database/],
  ];
  for (const [query, status, error] of cases) {
    const res = await createApp(db).request(`/api/weather/observations?${query}`);
    assert.equal(res.status, status, query);
    assert.match(String(((await res.json()) as { error?: string }).error), error);
  }
  assert.equal((await createApp(db).request("/nope")).status, 404);
});

test("serves the page", async () => {
  const res = await createApp(memoryDb()).request("/");
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type")!, /text\/html/);
  assert.match(await res.text(), /<title>Weather observations<\/title>/);
});

test("a database failure is a 500 that doesn't leak details", async (t) => {
  t.mock.method(console, "error", () => {});
  const db = memoryDb();
  assert.equal((await createApp(db).request("/healthz")).status, 200);
  await db.close();
  const res = await createApp(db).request("/healthz");
  assert.equal(res.status, 500);
  assert.deepEqual(await res.json(), { error: "internal server error" });
});

test("postgres: reopening keeps the data and doesn't re-run migrations", async () => {
  const lite = new PGlite();
  await (await PostgresDb.fromPool(pglitePool(lite), new RawArchive(tempDir()))).upsertStation(KSEA);
  const db = await PostgresDb.fromPool(pglitePool(lite), new RawArchive(tempDir()));
  assert.equal((await db.stations()).length, 1);
});

test("database URLs: unknown kinds are rejected, and credentials aren't shown", async () => {
  await assert.rejects(openDb("mysql://localhost/weather", new RawArchive(tempDir())), /postgres:\/\//);
  assert.equal(describeDb("postgres://user:secret@host/weather"), "Postgres");
  assert.equal(describeDb("data/weather.db"), "weather.db");
});
