import assert from "node:assert/strict";
import { test } from "node:test";
import { MEASUREMENTS } from "./measurements.ts";
import { tableRows, toCsv, type StationObservations } from "./table.ts";

function station(id: string, temperatures: (number | null)[], description = "Clear"): StationObservations {
  const columns = Object.fromEntries(MEASUREMENTS.map((m) => [m.key, temperatures.map(() => null)]));
  return {
    id,
    name: id,
    times: temperatures.map((_, i) => Date.UTC(2027, 0, 1, i)),
    columns: {
      ...columns,
      observed_at: [],
      description: temperatures.map(() => description),
      temperature_c: temperatures,
    } as unknown as StationObservations["columns"],
  };
}
const ids = (rows: ReturnType<typeof tableRows>) => rows.map((r) => `${r.station.id}${r.i}`);

test("sorts rows with missing values last in both directions, and keeps to the range", () => {
  const stations = [station("A", [3, null, 1]), station("B", [2])];
  const sort = (descending: boolean) =>
    ids(tableRows(stations, 0, Infinity, { key: "temperature_c", descending }));
  assert.deepEqual(sort(false), ["A2", "B0", "A0", "A1"]);
  assert.deepEqual(sort(true), ["A0", "B0", "A2", "A1"]);
  const hour1 = Date.UTC(2027, 0, 1, 1);
  assert.deepEqual(ids(tableRows(stations, hour1, hour1, { key: "time", descending: true })), ["A1"]);
});

test("CSV has converted numbers, empty cells for missing ones, and quotes text with commas", () => {
  const rows = tableRows([station("A", [20, null], 'Rain, "heavy"')], 0, Infinity, { key: "time", descending: false });
  const [header, first, second] = toCsv(rows, "us", true).split("\n");
  assert.ok(header!.startsWith("Time (UTC),Station,Temperature (°F),Dew point (°F),"));
  assert.ok(first!.startsWith("2027-01-01T00:00:00Z,A,68,,"));
  assert.ok(first!.endsWith(',"Rain, ""heavy"""'));
  assert.ok(second!.startsWith("2027-01-01T01:00:00Z,A,,"));
});
