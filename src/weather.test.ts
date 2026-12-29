import assert from "node:assert/strict";
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import { Db } from "./db.ts";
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

test("re-fetched observations replace the old ones", async (t) => {
  const { client } = await fakeNws(t, (_req, res) =>
    res.end(JSON.stringify({ features: [feature("2026-12-01T00:00:00+00:00", { temperature: { value: 8 } })] })),
  );
  const db = new Db(":memory:");
  db.upsertStation(KSEA);
  const [obs] = (await client.observationsSince("KSEA", new Date(0))) as [Observation];
  db.upsertObservations("KSEA", [obs]);
  db.upsertObservations("KSEA", [{ ...obs, temperature: 9 }]);
  const rows = db.observations("KSEA");
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.temperature_c, 9);
  assert.equal(rows[0]!.observed_at, "2026-12-01T00:00:00Z");
  assert.equal(rows[0]!.dewpoint_c, null);
});

test("exported page can't be broken by text from the API", () => {
  const db = new Db(":memory:");
  const name = "</script><!-- $& ";
  db.upsertStation({ ...KSEA, name });
  const json = /id="data">(.*?)<\/script>/s.exec(renderHtml(db, "x.db"))![1]!;
  assert.equal(JSON.parse(json).stations[0].name, name);
});
