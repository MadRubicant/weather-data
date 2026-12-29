import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test, type TestContext } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { MEASUREMENTS, MEASUREMENT_COLUMNS, describeDb, openDb, type Db } from "./db/index.ts";
import { MIGRATIONS as POSTGRES_MIGRATIONS, PostgresDb, type PgPool } from "./db/postgres.ts";
import { MIGRATIONS as SQLITE_MIGRATIONS, SqliteDb } from "./db/sqlite.ts";
import { keepFresh } from "./ingest.ts";
import { NwsClient, type Observation, type Station } from "./nws.ts";
import { RawArchive, rawHash } from "./raw.ts";
import { createApp } from "./server.ts";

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
  return { baseUrl, client: new NwsClient({ baseUrl, userAgent: "test", retryBaseMs: 1 }) };
}

const feature = (timestamp: string, extra = {}) => ({ properties: { timestamp, ...extra } });
const KSEA: Station = { id: "KSEA", name: "Sea-Tac", timeZone: null, elevationM: 130, latitude: 47.4, longitude: -122.3 };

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
  const obs = await client.observationsSince("KSEA", new Date("2026-12-01T00:00:00Z"));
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
  return { query, connect: async () => ({ query, release() {} }), end: async () => {} };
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

  test(`${name}: stores nothing if the payloads can't be archived`, async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "nws"), ""); // a file where the archive's folder should be
    const db = await open(new RawArchive(dir));
    await db.upsertStation(KSEA);
    await assert.rejects(db.upsertObservations("KSEA", [observation("2026-12-01T00:00:00Z")]));
    assert.equal((await db.observations("KSEA")).length, 0);
    assert.equal(await db.oldestFetch(), null);
  });

  test(`${name}: knows when the least recently fetched station was fetched`, async () => {
    const db = await open();
    assert.equal(await db.oldestFetch(), null); // no stations
    await db.upsertStation(KSEA);
    await db.upsertStation({ ...KSEA, id: "KBFI" });
    const before = Date.now() - 1000; // SQLite stores whole seconds
    await db.upsertObservations("KSEA", []);
    assert.equal(await db.oldestFetch(), null); // KBFI never was
    await db.upsertObservations("KBFI", []);
    const oldest = (await db.oldestFetch())!.getTime();
    assert.ok(oldest >= before && oldest <= Date.now() + 1000);
    await db.upsertStation(KSEA); // re-adding a station doesn't forget it
    assert.ok(await db.oldestFetch());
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
          latitude: 47.4,
          longitude: -122.3,
          elevation_m: 130,
          time_zone: null,
          observation_count: 2,
          first_observed_at: "2026-12-01T00:00:00Z",
          last_observed_at: "2026-12-02T00:00:00Z",
        },
      ],
    });
  });
}

/** Runs keepFresh for a moment, and returns which stations it fetched. */
async function fetchedOnStartup(t: TestContext, db: Db): Promise<string[]> {
  const fetched: string[] = [];
  const { client } = await fakeNws(t, (req, res) => {
    const id = req.url!.split("/")[2]!;
    fetched.push(id);
    if (id === "KBAD") res.statusCode = 404;
    res.end(JSON.stringify({ features: [feature(new Date().toISOString())] }));
  });
  await assert.rejects(keepFresh(db, client, new RawArchive(tempDir()), AbortSignal.timeout(300)), { name: "AbortError" });
  return fetched;
}

test("startup fetches everything if any data is over an hour old, and otherwise waits", async (t) => {
  t.mock.method(console, "log", () => {});
  const db = memoryDb();
  await db.upsertStation(KSEA);
  await db.upsertStation({ ...KSEA, id: "KBFI" });
  assert.deepEqual(await fetchedOnStartup(t, db), ["KBFI", "KSEA"]); // never fetched
  assert.deepEqual(await fetchedOnStartup(t, db), []); // just fetched

  const ago = (minutes: number) => t.mock.method(db, "oldestFetch", async () => new Date(Date.now() - minutes * 60_000));
  ago(59);
  assert.deepEqual(await fetchedOnStartup(t, db), []);
  ago(61);
  assert.deepEqual(await fetchedOnStartup(t, db), ["KBFI", "KSEA"]);
});

test("one station failing doesn't stop the others, and it still counts as stale", async (t) => {
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "error", () => {});
  const db = memoryDb();
  await db.upsertStation({ ...KSEA, id: "KBAD" });
  await db.upsertStation(KSEA);
  assert.deepEqual(await fetchedOnStartup(t, db), ["KBAD", "KSEA"]);
  assert.deepEqual((await db.summary()).map((s) => s.count), [0, 1]);
  assert.equal(await db.oldestFetch(), null);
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
    ["station=NOPE", 404, /NOPE isn't tracked/],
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
