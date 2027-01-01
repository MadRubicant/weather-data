// Works out which points a chart has to draw.

import { HOUR } from "../time.ts";

/** Readings of one thing, oldest first. `v[i]` was read at `t[i]`. None are missing. */
export interface Readings {
  t: number[];
  v: number[];
}

/** Leaves out the missing values, so that whatever looks for a reading finds one. */
export function presentReadings(
  times: number[],
  values: (number | null)[],
  convert: (value: number) => number,
): Readings {
  const readings: Readings = { t: [], v: [] };
  values.forEach((value, i) => {
    if (value === null) return;
    readings.t.push(times[i]!);
    readings.v.push(convert(value));
  });
  return readings;
}

/** A point of a line. The line breaks where `v` is null. */
export interface Point {
  t: number;
  v: number | null;
}

// Many measurements, like gusts, are only reported every hour or so. So a line connects readings
// up to this far apart, and a longer gap breaks it.
const MAX_GAP = 1.5 * HOUR;

/** The index of the first time that isn't before `x`. */
export function indexAt(times: number[], x: number): number {
  let lo = 0;
  let hi = times.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (times[mid]! < x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** The index of the time nearest `x`, or -1 if none is within `maxGap`. */
export function nearestIndex(times: number[], x: number, maxGap = Infinity): number {
  let i = indexAt(times, x);
  if (i === times.length || (i > 0 && x - times[i - 1]! < times[i]! - x)) i--;
  return i >= 0 && Math.abs(times[i]! - x) <= maxGap ? i : -1;
}

/**
 * The line through the readings from `from` to `to`, drawn `width` pixels wide.
 *
 * Where there are many readings to a pixel, only its first, lowest, highest and last are kept,
 * which looks the same and is much faster to draw. One reading on each side of the range is
 * included, so that the line runs to the edge.
 */
export function linePoints({ t, v }: Readings, from: number, to: number, width: number): Point[] {
  const out: Point[] = [];
  const perPixel = (to - from) / Math.max(1, width);
  let pixel = NaN;
  let first = -1, low = -1, high = -1, last = -1; // in this pixel

  const flush = () => {
    if (last < 0) return;
    for (const i of new Set([first, low, high, last].sort((a, b) => a - b))) out.push({ t: t[i]!, v: v[i]! });
    first = -1;
  };
  const add = (i: number) => {
    const value = v[i]!;
    const gap = last >= 0 && t[i]! - t[last]! > MAX_GAP;
    const p = Math.floor((t[i]! - from) / perPixel);
    if (gap || p !== pixel) {
      flush();
      if (gap) out.push({ t: t[i]!, v: null });
      pixel = p;
    }
    if (first < 0) first = low = high = i;
    if (value < v[low]!) low = i;
    if (value > v[high]!) high = i;
    last = i;
  };

  for (let i = Math.max(0, indexAt(t, from) - 1); i < t.length; i++) {
    add(i);
    if (t[i]! > to) break; // the one after the range
  }
  flush();
  return out;
}

/** Points without a neighbor to draw a line to. They need a dot, or they'd be invisible. */
export function lonePoints(line: Point[]): { t: number; v: number }[] {
  return line.filter(
    (p, i): p is { t: number; v: number } =>
      p.v !== null && (line[i - 1]?.v ?? null) === null && (line[i + 1]?.v ?? null) === null,
  );
}

/** How wide bars are, in pixels. */
export const BAR_WIDTH = 2;

/**
 * Bars for readings above 0, as lines up from 0. Each station has one in each bar's width, for its
 * highest reading there.
 *
 * Stations' bars are in the same places, so they're split into layers, where `series` is the index
 * of the station. Drawn in order, the shorter bars end up in front of the taller ones.
 */
export function barLayers(all: Readings[], from: number, to: number, width: number) {
  const perBar = ((to - from) / Math.max(1, width)) * BAR_WIDTH;
  const places = new Map<number, Map<number, number>>(); // place -> series -> highest
  all.forEach(({ t, v }, series) => {
    for (let i = indexAt(t, from); i < t.length && t[i]! <= to; i++) {
      if (!(v[i]! > 0)) continue;
      const place = Math.floor((t[i]! - from) / perBar);
      let bars = places.get(place);
      if (!bars) places.set(place, (bars = new Map()));
      bars.set(series, Math.max(bars.get(series) ?? 0, v[i]!));
    }
  });

  const layers = new Map<string, { depth: number; series: number; points: Point[] }>();
  for (const [place, bars] of places) {
    const t = from + (place + 0.5) * perBar;
    [...bars]
      .sort(([, a], [, b]) => b - a)
      .forEach(([series, v], depth) => {
        const key = `${depth} ${series}`;
        let layer = layers.get(key);
        if (!layer) layers.set(key, (layer = { depth, series, points: [] }));
        layer.points.push({ t, v: 0 }, { t, v }, { t, v: null });
      });
  }
  return [...layers.values()].sort((a, b) => a.depth - b.depth || a.series - b.series);
}

/** The lowest and highest reading in the range, or null if there are none. */
export function extent(all: Readings[], from: number, to: number): [number, number] | null {
  let lo = Infinity;
  let hi = -Infinity;
  for (const { t, v } of all) {
    for (let i = indexAt(t, from); i < t.length && t[i]! <= to; i++) {
      const value = v[i]!;
      if (value < lo) lo = value;
      if (value > hi) hi = value;
    }
  }
  return lo <= hi ? [lo, hi] : null;
}
