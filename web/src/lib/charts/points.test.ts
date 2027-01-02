import assert from "node:assert/strict";
import { test } from "node:test";
import { barLayers, extent, linePoints, lonePoints, nearestIndex, presentReadings } from "./points.ts";

const MIN = 60_000;
const at = (...minutes: number[]) => minutes.map((m) => m * MIN);
const shape = (points: { t: number; v: number | null }[]) => points.map((p) => [p.t / MIN, p.v]);

test("a line skips missing readings, but breaks where there are none for over 90 minutes", () => {
  const readings = presentReadings(at(0, 5, 60, 150, 241, 250), [1, null, 2, 3, 4, 5], (v) => v);
  const line = linePoints(readings, 0, 300 * MIN, 1000);
  assert.deepEqual(shape(line), [[0, 1], [60, 2], [150, 3], [241, null], [241, 4], [250, 5]]);
  assert.deepEqual(lonePoints(line), []);
});

test("a reading with no neighbor within 90 minutes is drawn as a dot", () => {
  const line = linePoints({ t: at(0, 200, 400, 410), v: [1, 2, 3, 4] }, 0, 500 * MIN, 1000);
  assert.deepEqual(shape(lonePoints(line)), [[0, 1], [200, 2]]);
});

test("a line runs to the edges of the range, past missing readings", () => {
  const readings = { t: at(0, 10, 30, 50, 60), v: [0, 1, 3, 5, 6] };
  assert.deepEqual(shape(linePoints(readings, 25 * MIN, 35 * MIN, 1000)), [[10, 1], [30, 3], [50, 5]]);
  assert.deepEqual(linePoints({ t: [], v: [] }, 0, MIN, 100), []);
});

test("thinning keeps every pixel's extremes, and every gap", () => {
  const t: number[] = [], v: number[] = [];
  for (let i = 0; i < 100_000; i++) {
    if (i >= 40_000 && i < 40_200) continue; // 200 minutes without readings
    t.push(i * MIN);
    v.push(i === 12_345 ? 99 : i === 70_001 ? -99 : Math.sin(i / 5000));
  }
  const line = linePoints({ t, v }, 0, 100_000 * MIN, 500);
  assert.ok(line.length <= 500 * 4 + 5, `${line.length} points`);
  const values = line.map((p) => p.v);
  assert.ok(values.includes(99) && values.includes(-99));
  assert.equal(values.filter((x) => x === null).length, 1);
  assert.ok(line.every((p, i) => i === 0 || p.t >= line[i - 1]!.t), "in order");
});

test("bars are for readings above 0, and shorter ones are drawn in front of taller ones", () => {
  // 20 pixels for 100 minutes, so each bar is 10 minutes wide.
  const a = { t: at(1, 2, 3, 51), v: [0, 2, 5, 1] };
  const b = { t: at(4, 52, 75), v: [3, 9, 0] };
  const layers = barLayers([a, b], 0, 100 * MIN, 20);
  assert.deepEqual(
    layers.map((l) => [l.series, l.points.filter((p) => p.v).map((p) => [p.t / MIN, p.v])]),
    [
      [0, [[5, 5]]],
      [1, [[55, 9]]],
      [0, [[55, 1]]],
      [1, [[5, 3]]],
    ],
  );
  assert.deepEqual(shape(layers[0]!.points), [[5, 0], [5, 5], [5, null]]);
});

test("extent and nearest", () => {
  const readings = { t: at(0, 10, 20), v: [5, 1, -3] };
  assert.deepEqual(extent([readings], 0, 20 * MIN), [-3, 5]);
  assert.deepEqual(extent([readings], 12 * MIN, 15 * MIN), null);
  assert.equal(nearestIndex(readings.t, 14 * MIN), 1);
  assert.equal(nearestIndex(readings.t, 99 * MIN), 2);
  assert.equal(nearestIndex(readings.t, 99 * MIN, 45 * MIN), -1);
  assert.equal(nearestIndex([], 0), -1);
});
