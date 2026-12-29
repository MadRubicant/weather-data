import type { Observation, Station } from "../nws.ts";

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
  "raw_json",
];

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
export interface Db {
  upsertStation(station: Station): Promise<void>;
  stations(): Promise<Station[]>;
  latestObservation(stationId: string): Promise<Date | null>;
  /**
   * Records a fetch: inserts its observations, replacing any we already have (NWS sometimes
   * revises recent ones), and notes when it happened, even if there were none.
   */
  upsertObservations(stationId: string, observations: Observation[]): Promise<void>;
  /** When the least recently fetched station was fetched; null if any never was, or there are none. */
  oldestFetch(): Promise<Date | null>;
  /** A station's observations, oldest first, without raw_json; optionally only from <= time < to. */
  observations(stationId: string, range?: TimeRange): Promise<ObservationRow[]>;
  summary(): Promise<StationSummary[]>;
  close(): Promise<void>;
}
