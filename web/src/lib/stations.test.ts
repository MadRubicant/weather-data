import assert from "node:assert/strict";
import { test } from "node:test";
import type { Station } from "./api.ts";
import { assignSlots, matchStations } from "./stations.ts";

test("search finds ids without their K first, then a state, and needs every word", () => {
  const stations = [
    ["KBFI", "Seattle Boeing Field", "WA"],
    ["KSEA", "Seattle-Tacoma", "WA"],
    ["KCAE", "Columbia", "SC"],
    ["KOAK", "Oakland", "CA"],
  ].map(([station, name, region]) => ({ station, name, region }) as Station);
  const find = (text: string) => matchStations(stations, text).map((s) => s.station);
  assert.deepEqual(find("sea"), ["KSEA", "KBFI"]);
  assert.deepEqual(find("ca"), ["KCAE", "KOAK"]);
  assert.deepEqual(find("seattle boeing"), ["KBFI"]);
  assert.deepEqual(find(" wa "), ["KBFI", "KSEA"]);
  assert.equal(find("").length, 4);
  assert.deepEqual(find("zzz"), []);
});

test("stations keep their color slot, and new ones take the first free slot", () => {
  const first = assignSlots(new Map(), ["A", "B", "C"]);
  assert.deepEqual([...first], [["A", 0], ["B", 1], ["C", 2]]);
  const second = assignSlots(first, ["C", "D", "B"]);
  assert.deepEqual(Object.fromEntries(second), { B: 1, C: 2, D: 0 });
});
