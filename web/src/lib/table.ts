// The observations table, and the CSV file of it.

import type { MeasurementKey, Units } from "./measurements.ts";
import { MEASUREMENTS, formatValue, unitOf } from "./measurements.ts";
import type { Observations } from "./api.ts";
import { formatSortable } from "./time.ts";

/** A station's observations, with their times in milliseconds. */
export interface StationObservations {
  id: string;
  name: string;
  times: number[];
  columns: Observations["columns"];
}

/** Observation `i` of a station. */
export interface Row {
  station: StationObservations;
  i: number;
}

export type ColumnKey = "time" | "station" | "description" | MeasurementKey;
export interface Sort {
  key: ColumnKey;
  descending: boolean;
}

export const COLUMNS: { key: ColumnKey; label: string; measurement?: (typeof MEASUREMENTS)[number] }[] = [
  { key: "time", label: "Time" },
  { key: "station", label: "Station" },
  ...MEASUREMENTS.map((m) => ({ key: m.key, label: m.label, measurement: m })),
  { key: "description", label: "Conditions" },
];

function sortValue({ station, i }: Row, key: ColumnKey): string | number | null {
  if (key === "time") return station.times[i]!;
  if (key === "station") return station.id;
  return station.columns[key][i]!;
}

/** Every observation from `from` to `to`. Missing values go last, whichever way it's sorted. */
export function tableRows(stations: StationObservations[], from: number, to: number, { key, descending }: Sort) {
  const rows: { row: Row; value: string | number | null }[] = [];
  for (const station of stations) {
    station.times.forEach((t, i) => {
      if (t >= from && t <= to) rows.push({ row: { station, i }, value: sortValue({ station, i }, key) });
    });
  }
  const sign = descending ? -1 : 1;
  rows.sort(({ value: a }, { value: b }) => {
    if (a === null || b === null) return Number(a === null) - Number(b === null);
    return a < b ? -sign : a > b ? sign : 0;
  });
  return rows.map((r) => r.row);
}

export function cellText({ station, i }: Row, column: (typeof COLUMNS)[number], units: Units, utc: boolean) {
  if (column.key === "time") return formatSortable(station.times[i]!, utc);
  if (column.key === "station") return station.id;
  if (column.key === "description") return station.columns.description[i] ?? "";
  return formatValue(station.columns[column.key][i]!, unitOf(column.measurement!, units));
}

/** What goes after the column's label. */
export function columnUnit({ key, measurement }: (typeof COLUMNS)[number], units: Units, utc: boolean) {
  if (key === "time") return utc ? "UTC" : "local";
  return measurement && unitOf(measurement, units).name;
}

export function toCsv(rows: Row[], units: Units, utc: boolean): string {
  const quote = (s: string) => (/[",\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s);
  const header = COLUMNS.map((c) => {
    const unit = columnUnit(c, units, utc);
    return unit ? `${c.label} (${unit})` : c.label;
  });
  const lines = rows.map((row) =>
    COLUMNS.map((c) => {
      if (!c.measurement) return cellText(row, c, units, utc);
      // Plain numbers, without the thousands separators that people see.
      const value = row.station.columns[c.measurement.key][row.i]!;
      return value === null ? "" : String(+unitOf(c.measurement, units).convert(value).toFixed(4));
    }),
  );
  return [header, ...lines].map((cells) => cells.map(quote).join(",")).join("\n");
}
