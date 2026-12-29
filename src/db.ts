// SQLite storage. This is the only file that knows which database we use.
// All timestamps are stored as UTC ISO-8601 text (YYYY-MM-DDTHH:MM:SSZ).

import { DatabaseSync } from "node:sqlite";
import { isoSeconds, type Observation, type Station } from "./nws.ts";

/** Each entry upgrades the schema by one version. Append new ones; never edit old ones. */
const MIGRATIONS = [
  `
    CREATE TABLE stations (
        station_id   TEXT PRIMARY KEY,
        name         TEXT NOT NULL,
        latitude     REAL,
        longitude    REAL,
        elevation_m  REAL,
        time_zone    TEXT,
        added_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );

    CREATE TABLE observations (
        station_id          TEXT NOT NULL REFERENCES stations(station_id),
        observed_at         TEXT NOT NULL,   -- UTC, ISO-8601
        description         TEXT,
        temperature_c       REAL,
        dewpoint_c          REAL,
        relative_humidity   REAL,            -- percent
        wind_direction_deg  REAL,
        wind_speed_kmh      REAL,
        wind_gust_kmh       REAL,
        pressure_pa         REAL,
        sea_level_pressure_pa REAL,
        visibility_m        REAL,
        precip_1h_mm        REAL,
        precip_3h_mm        REAL,
        precip_6h_mm        REAL,
        wind_chill_c        REAL,
        heat_index_c        REAL,
        raw_json            TEXT NOT NULL,   -- full payload, for fields we don't extract yet
        fetched_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
        PRIMARY KEY (station_id, observed_at)
    );
    CREATE INDEX observations_time ON observations(observed_at);
  `,
];

/** Numeric observation columns, and where each comes from in the API payload. */
const MEASUREMENTS = {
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

export type ObservationRow = { observed_at: string; description: string | null } & Record<
  MeasurementColumn,
  number | null
>;

export type StationSummary = {
  id: string;
  name: string;
  count: number;
  first: string | null;
  last: string | null;
};

export class Db {
  readonly #db: DatabaseSync;

  /** Creates and migrates the file as needed; with `readOnly` it must already exist. */
  constructor(path: string, { readOnly = false } = {}) {
    this.#db = new DatabaseSync(path, { readOnly });
    if (readOnly) return;
    this.#db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
    this.#migrate();
  }

  close() {
    this.#db.close();
  }

  #transaction(fn: () => void) {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      fn();
      this.#db.exec("COMMIT");
    } catch (e) {
      this.#db.exec("ROLLBACK");
      throw e;
    }
  }

  #migrate() {
    const { user_version } = this.#db.prepare("PRAGMA user_version").get() as { user_version: number };
    for (const [i, sql] of MIGRATIONS.entries()) {
      if (i < user_version) continue;
      this.#transaction(() => {
        this.#db.exec(sql);
        this.#db.exec(`PRAGMA user_version = ${i + 1}`);
      });
    }
  }

  upsertStation(s: Station) {
    this.#db
      .prepare(
        `INSERT INTO stations (station_id, name, latitude, longitude, elevation_m, time_zone)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(station_id) DO UPDATE SET
           name = excluded.name, latitude = excluded.latitude, longitude = excluded.longitude,
           elevation_m = excluded.elevation_m, time_zone = excluded.time_zone`,
      )
      .run(s.id, s.name, s.latitude, s.longitude, s.elevationM, s.timeZone);
  }

  stations(): Station[] {
    return this.#db
      .prepare(
        `SELECT station_id AS id, name, latitude, longitude,
                elevation_m AS elevationM, time_zone AS timeZone
         FROM stations ORDER BY station_id`,
      )
      .all() as Station[];
  }

  latestObservation(stationId: string): Date | null {
    const row = this.#db
      .prepare("SELECT max(observed_at) AS latest FROM observations WHERE station_id = ?")
      .get(stationId) as { latest: string | null };
    return row.latest ? new Date(row.latest) : null;
  }

  /** Inserts observations, replacing any we already have (NWS sometimes revises recent ones). */
  upsertObservations(stationId: string, observations: Observation[]) {
    const columns = ["station_id", "observed_at", "description", ...MEASUREMENT_COLUMNS, "raw_json"];
    const insert = this.#db.prepare(
      `INSERT OR REPLACE INTO observations (${columns.join(", ")})
       VALUES (${columns.map(() => "?").join(", ")})`,
    );
    this.#transaction(() => {
      for (const o of observations) {
        insert.run(
          stationId,
          isoSeconds(o.timestamp),
          o.textDescription || null,
          ...MEASUREMENT_COLUMNS.map((c) => o[MEASUREMENTS[c]]),
          JSON.stringify(o.raw),
        );
      }
    });
  }

  /** A station's observations, oldest first, without raw_json. */
  observations(stationId: string): ObservationRow[] {
    return this.#db
      .prepare(
        `SELECT observed_at, description, ${MEASUREMENT_COLUMNS.join(", ")}
         FROM observations WHERE station_id = ? ORDER BY observed_at`,
      )
      .all(stationId) as ObservationRow[];
  }

  summary(): StationSummary[] {
    return this.#db
      .prepare(
        `SELECT s.station_id AS id, s.name, count(o.observed_at) AS count,
                min(o.observed_at) AS first, max(o.observed_at) AS last
         FROM stations s LEFT JOIN observations o USING (station_id)
         GROUP BY s.station_id ORDER BY s.station_id`,
      )
      .all() as StationSummary[];
  }
}
