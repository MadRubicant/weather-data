// SQLite storage, used in development.
// All timestamps are stored as UTC ISO-8601 text (YYYY-MM-DDTHH:MM:SSZ).

import { DatabaseSync } from "node:sqlite";
import { isoSeconds, type Observation, type Station } from "../nws.ts";
import type { RawArchive } from "../raw.ts";
import {
  INSERT_COLUMNS,
  MEASUREMENT_COLUMNS,
  archiveRawJson,
  changedObservations,
  observationValues,
  type Db,
  type ObservationRow,
  type TimeRange,
} from "./types.ts";

/**
 * Each entry upgrades the schema by one version. Append new ones; never edit old ones.
 * Schema changes usually need a matching migration in postgres.ts.
 */
export const MIGRATIONS: (string | ((db: DatabaseSync, archive: RawArchive) => void))[] = [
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
  // Move raw_json to the raw archive, and extract the parts we use.
  (db, archive) => {
    db.exec(`
      ALTER TABLE observations ADD COLUMN metar_text TEXT;
      ALTER TABLE observations ADD COLUMN cloud_layers TEXT;     -- JSON: [{ amount, base_m }]
      ALTER TABLE observations ADD COLUMN present_weather TEXT;  -- JSON, as in the API
      ALTER TABLE observations ADD COLUMN raw_hash BLOB;         -- see raw.ts
    `);
    const rows = db.prepare("SELECT station_id, observed_at, fetched_at, raw_json FROM observations").all() as {
      station_id: string;
      observed_at: string;
      fetched_at: string;
      raw_json: string;
    }[];
    const update = db.prepare(
      `UPDATE observations SET metar_text = ?, cloud_layers = ?, present_weather = ?, raw_hash = ?
       WHERE station_id = ? AND observed_at = ?`,
    );
    const payloads = rows.map((r) => ({ ...r, raw: JSON.parse(r.raw_json), fetched_at: new Date(r.fetched_at) }));
    for (const { row, extra, hash } of archiveRawJson(payloads, archive)) {
      update.run(...extra, Buffer.from(hash, "hex"), row.station_id, row.observed_at);
    }
    db.exec("ALTER TABLE observations DROP COLUMN raw_json");
  },
  `ALTER TABLE stations ADD COLUMN region TEXT;     -- state or territory code
   ALTER TABLE stations ADD COLUMN listed_at TEXT;  -- when it was last in the station list`,
  `ALTER TABLE stations ADD COLUMN not_found_at TEXT;  -- when NWS last said it doesn't have it`,
];

const toDate = (text: string | null) => (text === null ? null : new Date(text));

export class SqliteDb implements Db {
  readonly #db: DatabaseSync;
  readonly #archive: RawArchive;

  constructor(path: string, archive: RawArchive) {
    this.#archive = archive;
    this.#db = new DatabaseSync(path, { timeout: 5000 }); // ms to wait if another process is writing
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
    for (const [i, migration] of MIGRATIONS.entries()) {
      if (i < user_version) continue;
      this.#transaction(() => {
        if (typeof migration === "string") this.#db.exec(migration);
        else migration(this.#db, this.#archive);
        this.#db.exec(`PRAGMA user_version = ${i + 1}`);
      });
    }
  }

  async upsertStation(s: Station) {
    this.#db
      .prepare(
        `INSERT INTO stations (station_id, name, latitude, longitude, elevation_m, time_zone, region)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(station_id) DO UPDATE SET
           name = excluded.name, latitude = excluded.latitude, longitude = excluded.longitude,
           elevation_m = excluded.elevation_m, time_zone = excluded.time_zone,
           region = coalesce(region, excluded.region)`,
      )
      .run(s.id, s.name, s.latitude, s.longitude, s.elevationM, s.timeZone, s.region);
  }

  async stations() {
    return this.#db
      .prepare(
        `SELECT station_id AS id, name, latitude, longitude,
                elevation_m AS elevationM, time_zone AS timeZone, region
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

  async upsertObservations(stationId: string, observations: Observation[], fetchedAt = new Date()) {
    let count = 0;
    this.#transaction(() => {
      const times = observations.map((o) => isoSeconds(o.timestamp)).sort();
      const stored = this.#db
        .prepare(
          `SELECT observed_at, raw_hash FROM observations
           WHERE station_id = ? AND observed_at BETWEEN ? AND ?`,
        )
        .all(stationId, times[0] ?? "", times.at(-1) ?? "") as { observed_at: string; raw_hash: Uint8Array }[];
      const { changed, payloads } = changedObservations(
        observations,
        new Map(stored.map((r) => [Date.parse(r.observed_at), Buffer.from(r.raw_hash).toString("hex")])),
      );
      count = changed.length;
      this.#archive.append(payloads, fetchedAt);
      const insert = this.#db.prepare(
        `INSERT OR REPLACE INTO observations (${INSERT_COLUMNS.join(", ")})
         VALUES (${INSERT_COLUMNS.map(() => "?").join(", ")})`,
      );
      for (const o of changed) {
        insert.run(
          stationId,
          isoSeconds(o.timestamp),
          ...observationValues(o),
          Buffer.from(o.hash, "hex"),
          isoSeconds(fetchedAt),
        );
      }
      this.#db
        .prepare("UPDATE stations SET last_fetched_at = ?, not_found_at = NULL WHERE station_id = ?")
        .run(isoSeconds(fetchedAt), stationId);
    });
    return count;
  }

  async listStations(stations: Station[], at: Date) {
    this.#transaction(() => {
      const upsert = this.#db.prepare(
        `INSERT INTO stations (station_id, name, latitude, longitude, elevation_m, region, listed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(station_id) DO UPDATE SET region = excluded.region, listed_at = excluded.listed_at`,
      );
      for (const s of stations) {
        upsert.run(s.id, s.name, s.latitude, s.longitude, s.elevationM, s.region, isoSeconds(at));
      }
    });
  }

  async regionsListedAt() {
    const rows = this.#db
      .prepare("SELECT region, max(listed_at) AS at FROM stations WHERE listed_at IS NOT NULL GROUP BY region")
      .all() as { region: string; at: string }[];
    return new Map(rows.map((r) => [r.region, new Date(r.at)]));
  }

  async stationsToFetch(regions: string[], ids: string[]) {
    const rows = this.#db
      .prepare(
        `SELECT s.station_id AS id, s.last_fetched_at AS at, s.not_found_at AS notFoundAt
         FROM stations s
         LEFT JOIN (SELECT region, max(listed_at) AS listed_at FROM stations GROUP BY region) latest
           ON latest.region = s.region AND latest.listed_at = s.listed_at
         WHERE latest.region IN (SELECT value FROM json_each(?))
            OR s.station_id IN (SELECT value FROM json_each(?))
         ORDER BY id`,
      )
      .all(JSON.stringify(regions), JSON.stringify(ids)) as {
      id: string;
      at: string | null;
      notFoundAt: string | null;
    }[];
    return rows.map((r) => ({ id: r.id, lastFetchedAt: toDate(r.at), notFoundAt: toDate(r.notFoundAt) }));
  }

  async markNotFound(stationId: string, at: Date) {
    this.#db.prepare("UPDATE stations SET not_found_at = ? WHERE station_id = ?").run(isoSeconds(at), stationId);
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

  async dateRanges() {
    const rows = this.#db
      .prepare(
        `SELECT station_id AS id, name,
                (SELECT min(observed_at) FROM observations o WHERE o.station_id = s.station_id) AS first,
                (SELECT max(observed_at) FROM observations o WHERE o.station_id = s.station_id) AS last
         FROM stations s ORDER BY station_id`,
      )
      .all() as { id: string; name: string; first: string | null; last: string | null }[];
    return rows.map((r) => ({ ...r, first: toDate(r.first), last: toDate(r.last) }));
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
