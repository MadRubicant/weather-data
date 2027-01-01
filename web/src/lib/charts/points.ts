// Works out which points a chart has to draw.

import { HOUR } from "../time.ts";

/** Readings of one thing, oldest first. `v[i]` was read at `t[i]`, and is null if it's missing. */
export interface Readings {
  t: number[];
  v: (number | null)[];
}

/** A point of a line. The line breaks where `v` is null. */
export interface Point {
  t: number;
  v: number | null;
}

// Many measurements, like gusts, are only reported every hour or so, with empty readings in
// between. So a line connects readings up to this far apart, and a longer gap breaks it.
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

  const start = indexAt(t, from);
  let before = start - 1;
  while (before >= 0 && v[before] === null) before--;
  if (before >= 0) add(before);
  for (let i = start; i < t.length; i++) {
    if (v[i] === null) continue;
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

/** A bar for each reading above 0, as lines up from 0. Only the highest in each pixel. */
export function barPoints({ t, v }: Readings, from: number, to: number, width: number): Point[] {
  const highest = new Map<number, number>();
  for (let i = indexAt(t, from); i < t.length && t[i]! <= to; i++) {
    if (!(v[i]! > 0)) continue;
    const pixel = Math.floor(((t[i]! - from) / (to - from)) * width);
    const best = highest.get(pixel);
    if (best === undefined || v[i]! > v[best]!) highest.set(pixel, i);
  }
  return [...highest.values()].flatMap((i) => [
    { t: t[i]!, v: 0 },
    { t: t[i]!, v: v[i]! },
    { t: t[i]!, v: null },
  ]);
}

/** The lowest and highest reading in the range, or null if there are none. */
export function extent(all: Readings[], from: number, to: number): [number, number] | null {
  let lo = Infinity;
  let hi = -Infinity;
  for (const { t, v } of all) {
    for (let i = indexAt(t, from); i < t.length && t[i]! <= to; i++) {
      const value = v[i];
      if (value == null) continue;
      if (value < lo) lo = value;
      if (value > hi) hi = value;
    }
  }
  return lo <= hi ? [lo, hi] : null;
}
