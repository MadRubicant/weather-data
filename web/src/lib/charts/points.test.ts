import assert from "node:assert/strict";
import { test } from "node:test";
import { barPoints, extent, linePoints, lonePoints, nearestIndex } from "./points.ts";

const MIN = 60_000;
const at = (...minutes: number[]) => minutes.map((m) => m * MIN);
const shape = (points: { t: number; v: number | null }[]) => points.map((p) => [p.t / MIN, p.v]);

test("a line skips missing readings, but breaks where there are none for over 90 minutes", () => {
  const readings = { t: at(0, 5, 60, 150, 241, 250), v: [1, null, 2, 3, 4, 5] };
  const line = linePoints(readings, 0, 300 * MIN, 1000);
  assert.deepEqual(shape(line), [[0, 1], [60, 2], [150, 3], [241, null], [241, 4], [250, 5]]);
  assert.deepEqual(lonePoints(line), []);
});

test("a reading with no neighbor within 90 minutes is drawn as a dot", () => {
  const line = linePoints({ t: at(0, 200, 400, 410), v: [1, 2, 3, 4] }, 0, 500 * MIN, 1000);
  assert.deepEqual(shape(lonePoints(line)), [[0, 1], [200, 2]]);
});

test("a line runs to the edges of the range, past missing readings", () => {
  const readings = { t: at(0, 10, 20, 30, 40, 50, 60), v: [0, 1, null, 3, null, 5, 6] };
  assert.deepEqual(shape(linePoints(readings, 25 * MIN, 35 * MIN, 1000)), [[10, 1], [30, 3], [50, 5]]);
  assert.deepEqual(linePoints({ t: [], v: [] }, 0, MIN, 100), []);
  assert.deepEqual(linePoints({ t: at(1, 2), v: [null, null] }, 0, 5 * MIN, 100), []);
});

test("thinning keeps every pixel's extremes, and every gap", () => {
  const t: number[] = [], v: (number | null)[] = [];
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

test("bars are drawn for readings above 0, the highest for each pixel", () => {
  const readings = { t: at(0, 1, 2, 50), v: [0, 2, 5, null] };
  assert.deepEqual(shape(barPoints(readings, 0, 100 * MIN, 10)), [[2, 0], [2, 5], [2, null]]);
});

test("extent and nearest", () => {
  const readings = { t: at(0, 10, 20), v: [5, null, -3] };
  assert.deepEqual(extent([readings], 0, 20 * MIN), [-3, 5]);
  assert.deepEqual(extent([readings], 5 * MIN, 15 * MIN), null);
  assert.equal(nearestIndex(readings.t, 14 * MIN), 1);
  assert.equal(nearestIndex(readings.t, 99 * MIN), 2);
  assert.equal(nearestIndex(readings.t, 99 * MIN, 45 * MIN), -1);
  assert.equal(nearestIndex([], 0), -1);
});
