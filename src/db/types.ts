import { parseObservation, type Observation, type Station } from "../nws.ts";
import { rawHash, type RawArchive } from "../raw.ts";

/** Numeric observation columns, and where each comes from in the API payload. */
export const MEASUREMENTS = {
  temperature_c: "temperature",
  dewpoint_c: "dewpoint",
  relative_humidity: "relativeHumidity",
  wind_direction_deg: "windDirection",
  wind_speed_kmh: "windSpeed",
  wind_gust_kmh: "windGust",
  pressure_pa: "barometricPressure",
  sea_level_pressure_pa: "seaLevelPressure",
  visibility_m: "visibility",
  precip_1h_mm: "precipitationLastHour",
  precip_3h_mm: "precipitationLast3Hours",
  precip_6h_mm: "precipitationLast6Hours",
  wind_chill_c: "windChill",
  heat_index_c: "heatIndex",
} as const satisfies Record<string, keyof Observation>;

export type MeasurementColumn = keyof typeof MEASUREMENTS;
export const MEASUREMENT_COLUMNS = Object.keys(MEASUREMENTS) as MeasurementColumn[];

export const INSERT_COLUMNS = [
  "station_id",
  "observed_at",
  "description",
  ...MEASUREMENT_COLUMNS,
  "metar_text",
  "cloud_layers",
  "present_weather",
  "raw_hash",
  "fetched_at",
];

const jsonOrNull = (list: unknown[]) => (list.length ? JSON.stringify(list) : null);

/** The columns that only exist in payloads until we extract them, except raw_hash. */
export const extraValues = (o: Observation) => [
  o.rawMessage || null,
  jsonOrNull(o.cloudLayers),
  jsonOrNull(o.presentWeather),
];

/** Values for INSERT_COLUMNS from `description` up to, not including, `raw_hash`. */
export const observationValues = (o: Observation) => [
  o.textDescription || null,
  ...MEASUREMENT_COLUMNS.map((c) => o[MEASUREMENTS[c]]),
  ...extraValues(o),
];

/**
 * The observations that are new or that NWS has revised, given the stored hashes by time, and the
 * payloads to archive for them.
 *
 * Should NWS ever send different readings for the same time, both are archived but only one can be
 * stored. It has to be the same one every time, or they'd keep replacing each other: the one from
 * a METAR, then the one with the most measurements, then whichever hash sorts last.
 */
export function changedObservations(observations: Observation[], stored: Map<number, string>) {
  const hashed = observations.map((o) => ({ ...o, hash: rawHash(o.raw) }));
  const rank = (o: Observation) =>
    (o.rawMessage ? 100 : 0) + Object.values(MEASUREMENTS).filter((field) => o[field] !== null).length;
  const best = new Map<number, (typeof hashed)[number]>();
  for (const o of hashed) {
    const time = o.timestamp.getTime(), other = best.get(time);
    if (!other || rank(o) > rank(other) || (rank(o) === rank(other) && o.hash > other.hash)) best.set(time, o);
  }
  const changed = [...best.values()].filter((o) => stored.get(o.timestamp.getTime()) !== o.hash);
  const times = new Set(changed.map((o) => o.timestamp.getTime()));
  return { changed, payloads: hashed.filter((o) => times.has(o.timestamp.getTime())).map((o) => o.raw) };
}

/**
 * For the migration that removes raw_json: copies payloads into the archive, by the day they
 * were fetched, and checks that they can be read back.
 */
export function archiveRawJson<Row extends { raw: unknown; fetched_at: Date }>(rows: Row[], archive: RawArchive) {
  const byDay = new Map<string, Row[]>();
  for (const row of rows) {
    const day = row.fetched_at.toISOString().slice(0, 10);
    byDay.set(day, [...(byDay.get(day) ?? []), row]);
  }
  for (const [day, dayRows] of byDay) {
    archive.append(dayRows.map((r) => r.raw), dayRows[0]!.fetched_at);
    const saved = new Set(archive.readDay(dayRows[0]!.fetched_at).map(rawHash));
    if (!dayRows.every((r) => saved.has(rawHash(r.raw)))) throw new Error(`raw archive for ${day} is incomplete`);
  }
  if (rows.length) console.log(`moved ${rows.length} raw payloads out of the database`);
  return rows.map((row) => ({ row, extra: extraValues(parseObservation(row.raw)), hash: rawHash(row.raw) }));
}

export type ObservationRow = { observed_at: Date; description: string | null } & Record<
  MeasurementColumn,
  number | null
>;

export type TimeRange = { from: Date; to: Date };

export type StationSummary = {
  id: string;
  name: string;
  count: number;
  first: Date | null;
  last: Date | null;
};

/** What the rest of the app needs from a database. */
export interface StationToFetch {
  id: string;
  lastFetchedAt: Date | null;
  /** When NWS last said that it doesn't have this station, if that's still how it is. */
  notFoundAt: Date | null;
}

export interface Db {
  upsertStation(station: Station): Promise<void>;
  stations(): Promise<Station[]>;
  latestObservation(stationId: string): Promise<Date | null>;
  /**
   * Records a fetch: stores the observations that are new, or that NWS has revised, and notes
   * when it happened. Their payloads go in the raw archive first, so every row has one.
   * Returns how many were new or revised.
   */
  upsertObservations(stationId: string, observations: Observation[], fetchedAt?: Date): Promise<number>;
  /** Records the stations currently in the station list, adding any we don't have. */
  listStations(stations: Station[], at: Date): Promise<void>;
  /** When each region's stations were last listed. */
  regionsListedAt(): Promise<Map<string, Date>>;
  /** The stations in these regions, as of the last time each was listed, and any with these ids. */
  stationsToFetch(regions: string[], ids: string[]): Promise<StationToFetch[]>;
  /** Notes that NWS doesn't have this station, until something is fetched for it. */
  markNotFound(stationId: string, at: Date): Promise<void>;
  /** A station's observations, oldest first; optionally only from <= time < to. */
  observations(stationId: string, range?: TimeRange): Promise<ObservationRow[]>;
  /** The dates each station has observations for. Fast, unlike summary. */
  dateRanges(): Promise<Omit<StationSummary, "count">[]>;
  /** Counts every observation, so it's slow once there are many. */
  summary(): Promise<StationSummary[]>;
  close(): Promise<void>;
}
