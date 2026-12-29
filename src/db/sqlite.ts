// SQLite storage, used in development.
// All timestamps are stored as UTC ISO-8601 text (YYYY-MM-DDTHH:MM:SSZ).

import { DatabaseSync } from "node:sqlite";
import { isoSeconds, type Observation, type Station } from "../nws.ts";
import { INSERT_COLUMNS, MEASUREMENTS, MEASUREMENT_COLUMNS, type Db, type ObservationRow, type TimeRange } from "./types.ts";

/**
 * Each entry upgrades the schema by one version. Append new ones; never edit old ones.
 * Schema changes usually need a matching migration in postgres.ts.
 */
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
  `ALTER TABLE stations ADD COLUMN last_fetched_at TEXT;`,
];

const toDate = (text: string | null) => (text === null ? null : new Date(text));

export class SqliteDb implements Db {
  readonly #db: DatabaseSync;

  constructor(path: string) {
    this.#db = new DatabaseSync(path);
    this.#db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
    this.#migrate();
  }

  async close() {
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

  async upsertStation(s: Station) {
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

  async stations() {
    return this.#db
      .prepare(
        `SELECT station_id AS id, name, latitude, longitude,
                elevation_m AS elevationM, time_zone AS timeZone
         FROM stations ORDER BY station_id`,
      )
      .all() as Station[];
  }

  async latestObservation(stationId: string) {
    const row = this.#db
      .prepare("SELECT max(observed_at) AS latest FROM observations WHERE station_id = ?")
      .get(stationId) as { latest: string | null };
    return toDate(row.latest);
  }

  async upsertObservations(stationId: string, observations: Observation[]) {
    const insert = this.#db.prepare(
      `INSERT OR REPLACE INTO observations (${INSERT_COLUMNS.join(", ")})
       VALUES (${INSERT_COLUMNS.map(() => "?").join(", ")})`,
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
      this.#db
        .prepare("UPDATE stations SET last_fetched_at = ? WHERE station_id = ?")
        .run(isoSeconds(new Date()), stationId);
    });
  }

  async oldestFetch() {
    const row = this.#db
      .prepare(
        "SELECT CASE WHEN count(*) = count(last_fetched_at) THEN min(last_fetched_at) END AS oldest FROM stations",
      )
      .get() as { oldest: string | null };
    return toDate(row.oldest);
  }

  async observations(stationId: string, range?: TimeRange) {
    const rows = this.#db
      .prepare(
        `SELECT observed_at, description, ${MEASUREMENT_COLUMNS.join(", ")}
         FROM observations
         WHERE station_id = ? ${range ? "AND observed_at >= ? AND observed_at < ?" : ""}
         ORDER BY observed_at`,
      )
      .all(stationId, ...(range ? [isoSeconds(range.from), isoSeconds(range.to)] : [])) as (Omit<ObservationRow, "observed_at"> & { observed_at: string })[];
    return rows.map((r) => ({ ...r, observed_at: new Date(r.observed_at) }) as ObservationRow);
  }

  async summary() {
    const rows = this.#db
      .prepare(
        `SELECT s.station_id AS id, s.name, count(o.observed_at) AS count,
                min(o.observed_at) AS first, max(o.observed_at) AS last
         FROM stations s LEFT JOIN observations o USING (station_id)
         GROUP BY s.station_id ORDER BY s.station_id`,
      )
      .all() as { id: string; name: string; count: number; first: string | null; last: string | null }[];
    return rows.map((r) => ({ ...r, first: toDate(r.first), last: toDate(r.last) }));
  }
}
