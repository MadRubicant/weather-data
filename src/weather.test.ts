import assert from "node:assert/strict";
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { describeDb, openDb, type Db } from "./db/index.ts";
import { PostgresDb } from "./db/postgres.ts";
import { SqliteDb } from "./db/sqlite.ts";
import { renderHtml } from "./export.ts";
import { NwsClient, type Observation, type Station } from "./nws.ts";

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
function pgliteClient(lite = new PGlite()) {
  return {
    query: async (sql: string, params?: unknown[]) =>
      params ? lite.query(sql, params) : ((await lite.exec(sql)).at(-1) ?? { rows: [] }),
    end: async () => {},
  };
}

const backends: Record<string, () => Promise<Db>> = {
  sqlite: async () => new SqliteDb(":memory:"),
  postgres: () => PostgresDb.fromClient(pgliteClient()),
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
    raw: { timestamp },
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
    const bad = observation("2026-12-01T01:00:00Z", { raw: undefined }); // raw_json is NOT NULL
    await assert.rejects(db.upsertObservations("KSEA", [observation("2026-12-01T00:00:00Z"), bad]));
    assert.equal((await db.observations("KSEA")).length, 0);
  });

  test(`${name}: exported page can't be broken by text from the API`, async () => {
    const db = await open();
    const name = "</script><!-- $& ";
    await db.upsertStation({ ...KSEA, name });
    const json = /id="data">(.*?)<\/script>/s.exec(await renderHtml(db, "test"))![1]!;
    assert.equal(JSON.parse(json).stations[0].name, name);
  });
}

test("postgres: reopening keeps the data and doesn't re-run migrations", async () => {
  const lite = new PGlite();
  await (await PostgresDb.fromClient(pgliteClient(lite))).upsertStation(KSEA);
  const db = await PostgresDb.fromClient(pgliteClient(lite));
  assert.equal((await db.stations()).length, 1);
});

test("database URLs: unknown kinds are rejected, and credentials aren't shown", async () => {
  await assert.rejects(openDb("mysql://localhost/weather"), /postgres:\/\//);
  assert.equal(describeDb("postgres://user:secret@host/weather"), "Postgres");
  assert.equal(describeDb("data/weather.db"), "weather.db");
});
