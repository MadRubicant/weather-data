// Postgres storage, used in production.

import pg from "pg";
import type { Observation, Station } from "../nws.ts";
import type { RawArchive } from "../raw.ts";
import {
  INSERT_COLUMNS,
  MEASUREMENT_COLUMNS,
  archiveRawJson,
  changedObservations,
  observationValues,
  type Db,
  type ObservationRow,
  type StationSummary,
  type StationToFetch,
  type TimeRange,
} from "./types.ts";

/**
 * Each entry upgrades the schema by one version. Append new ones; never edit old ones.
 * Schema changes usually need a matching migration in sqlite.ts.
 */
export const MIGRATIONS: (string | ((client: Queryable, archive: RawArchive) => Promise<void>))[] = [
  `
    CREATE TABLE stations (
        station_id   text PRIMARY KEY,
        name         text NOT NULL,
        latitude     double precision,
        longitude    double precision,
        elevation_m  double precision,
        time_zone    text,
        added_at     timestamptz NOT NULL DEFAULT now()
    );

    CREATE TABLE observations (
        station_id          text NOT NULL REFERENCES stations(station_id),
        observed_at         timestamptz NOT NULL,
        description         text,
        temperature_c       double precision,
        dewpoint_c          double precision,
        relative_humidity   double precision,   -- percent
        wind_direction_deg  double precision,
        wind_speed_kmh      double precision,
        wind_gust_kmh       double precision,
        pressure_pa         double precision,
        sea_level_pressure_pa double precision,
        visibility_m        double precision,
        precip_1h_mm        double precision,
        precip_3h_mm        double precision,
        precip_6h_mm        double precision,
        wind_chill_c        double precision,
        heat_index_c        double precision,
        raw_json            jsonb NOT NULL,     -- full payload, for fields we don't extract yet
        fetched_at          timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (station_id, observed_at)
    );
    CREATE INDEX observations_time ON observations(observed_at);
  `,
  `ALTER TABLE stations ADD COLUMN last_fetched_at timestamptz;`,
  // Move raw_json to the raw archive, and extract the parts we use.
  async (client, archive) => {
    await client.query(`
      ALTER TABLE observations
        ADD COLUMN metar_text      text,
        ADD COLUMN cloud_layers    jsonb,  -- [{ amount, base_m }]
        ADD COLUMN present_weather jsonb,  -- as in the API
        ADD COLUMN raw_hash        bytea   -- see raw.ts
    `);
    const { rows } = await client.query("SELECT station_id, observed_at, fetched_at, raw_json AS raw FROM observations");
    const payloads = rows as { station_id: string; observed_at: Date; fetched_at: Date; raw: unknown }[];
    const archived = archiveRawJson(payloads, archive);
    // Dropped before the updates, so that the rows they rewrite no longer contain it.
    await client.query("ALTER TABLE observations DROP COLUMN raw_json");
    for (const { row, extra, hash } of archived) {
      await client.query(
        `UPDATE observations SET metar_text = $1, cloud_layers = $2, present_weather = $3, raw_hash = $4
         WHERE station_id = $5 AND observed_at = $6`,
        [...extra, Buffer.from(hash, "hex"), row.station_id, row.observed_at],
      );
    }
    await client.query("ALTER TABLE observations ALTER COLUMN raw_hash SET NOT NULL");
  },
  `ALTER TABLE stations
     ADD COLUMN region    text,         -- state or territory code
     ADD COLUMN listed_at timestamptz   -- when it was last in the station list`,
  `ALTER TABLE stations ADD COLUMN not_found_at timestamptz;  -- when NWS last said it doesn't have it`,
];

// Any fixed number works; it only has to be the same in every process that migrates.
const MIGRATION_LOCK = 7_283_001;

/** The parts of pg's pool we use, so tests can substitute an in-process Postgres. */
interface Queryable {
  query(sql: string, params?: unknown[]): Promise<{ rows: unknown[] }>;
}
export interface PgPool extends Queryable {
  connect(): Promise<
    Queryable & {
      release(discard?: boolean): void;
      on(event: "error", listener: (e: Error) => void): unknown;
      off(event: "error", listener: (e: Error) => void): unknown;
    }
  >;
  end(): Promise<void>;
}

export class PostgresDb implements Db {
  readonly #pool: PgPool;
  readonly #archive: RawArchive;

  private constructor(pool: PgPool, archive: RawArchive) {
    this.#pool = pool;
    this.#archive = archive;
  }

  static async connect(url: string, archive: RawArchive): Promise<PostgresDb> {
    const pool = new pg.Pool({ connectionString: url, max: 5, connectionTimeoutMillis: 10_000 });
    // Without a listener, losing an idle connection (say, Postgres restarts) would crash us.
    // The pool replaces it on the next query.
    pool.on("error", (e) => console.error("lost a Postgres connection:", e.message));
    try {
      (await pool.connect()).release();
    } catch (e) {
      await pool.end();
      throw new Error("could not connect to Postgres", { cause: e });
    }
    return PostgresDb.fromPool(pool, archive);
  }

  /** Takes ownership of the pool, and migrates the schema. */
  static async fromPool(pool: PgPool, archive: RawArchive): Promise<PostgresDb> {
    const db = new PostgresDb(pool, archive);
    try {
      await db.#migrate();
    } catch (e) {
      await pool.end();
      throw e;
    }
    return db;
  }

  close() {
    return this.#pool.end();
  }

  async #rows<T>(sql: string, params: unknown[] = []): Promise<T[]> {
    return (await this.#pool.query(sql, params)).rows as T[];
  }

  /** Runs `fn` in a transaction. It must make its queries on the client it's given. */
  async #transaction(fn: (client: Queryable) => Promise<void>) {
    const client = await this.#pool.connect();
    let broken = false;
    // Losing the connection makes the query in progress fail, which is handled below. It's also
    // emitted as an event, and if nothing listened to that, it would crash the process.
    const onError = () => (broken = true);
    client.on("error", onError);
    try {
      await client.query("BEGIN");
      await fn(client);
      await client.query("COMMIT");
    } catch (e) {
      // If the rollback fails too, the connection is unusable. The first error is the useful one.
      await client.query("ROLLBACK").catch(() => (broken = true));
      throw e;
    } finally {
      if (!broken) client.off("error", onError); // a broken one may have more to say
      client.release(broken);
    }
  }

  #migrate() {
    return this.#transaction(async (client) => {
      // Held until the transaction ends, so two processes can't migrate at once.
      await client.query(`SELECT pg_advisory_xact_lock(${MIGRATION_LOCK})`);
      const found = await client.query("SELECT to_regclass('schema_migrations') IS NOT NULL AS exists");
      if (!(found.rows[0] as { exists: boolean }).exists) {
        await client.query(
          `CREATE TABLE schema_migrations (
             version integer PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`,
        );
      }
      const current = await client.query("SELECT coalesce(max(version), 0) AS version FROM schema_migrations");
      const { version } = current.rows[0] as { version: number };
      for (const [i, migration] of MIGRATIONS.entries()) {
        if (i < version) continue;
        if (typeof migration === "string") await client.query(migration);
        else await migration(client, this.#archive);
        await client.query("INSERT INTO schema_migrations (version) VALUES ($1)", [i + 1]);
      }
    });
  }

  async upsertStation(s: Station) {
    await this.#pool.query(
      `INSERT INTO stations (station_id, name, latitude, longitude, elevation_m, time_zone, region)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (station_id) DO UPDATE SET
         name = excluded.name, latitude = excluded.latitude, longitude = excluded.longitude,
         elevation_m = excluded.elevation_m, time_zone = excluded.time_zone,
         region = coalesce(stations.region, excluded.region)`,
      [s.id, s.name, s.latitude, s.longitude, s.elevationM, s.timeZone, s.region],
    );
  }

  stations() {
    return this.#rows<Station>(
      `SELECT station_id AS id, name, latitude, longitude,
              elevation_m AS "elevationM", time_zone AS "timeZone", region
       FROM stations ORDER BY station_id`,
    );
  }

  async latestObservation(stationId: string) {
    const [row] = await this.#rows<{ latest: Date | null }>(
      "SELECT max(observed_at) AS latest FROM observations WHERE station_id = $1",
      [stationId],
    );
    return row!.latest;
  }

  async upsertObservations(stationId: string, observations: Observation[], fetchedAt = new Date()) {
    const sql = `INSERT INTO observations (${INSERT_COLUMNS.join(", ")})
       VALUES (${INSERT_COLUMNS.map((_, i) => `$${i + 1}`).join(", ")})
       ON CONFLICT (station_id, observed_at) DO UPDATE SET
         ${INSERT_COLUMNS.slice(2).map((c) => `${c} = excluded.${c}`).join(", ")}`;
    let count = 0;
    await this.#transaction(async (client) => {
      const times = observations.map((o) => o.timestamp).sort((a, b) => a.getTime() - b.getTime());
      const { rows } = await client.query(
        `SELECT observed_at, raw_hash FROM observations
         WHERE station_id = $1 AND observed_at BETWEEN $2 AND $3`,
        [stationId, times[0] ?? null, times.at(-1) ?? null],
      );
      const stored = rows as { observed_at: Date; raw_hash: Uint8Array }[];
      const { changed, payloads } = changedObservations(
        observations,
        new Map(stored.map((r) => [r.observed_at.getTime(), Buffer.from(r.raw_hash).toString("hex")])),
      );
      count = changed.length;
      this.#archive.append(payloads, fetchedAt);
      for (const o of changed) {
        await client.query(sql, [
          stationId,
          o.timestamp,
          ...observationValues(o),
          Buffer.from(o.hash, "hex"),
          fetchedAt,
        ]);
      }
      await client.query("UPDATE stations SET last_fetched_at = $1, not_found_at = NULL WHERE station_id = $2", [fetchedAt, stationId]);
    });
    return count;
  }

  async listStations(stations: Station[], at: Date) {
    await this.#transaction(async (client) => {
      for (const s of stations) {
        await client.query(
          `INSERT INTO stations (station_id, name, latitude, longitude, elevation_m, region, listed_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           ON CONFLICT (station_id) DO UPDATE SET region = excluded.region, listed_at = excluded.listed_at`,
          [s.id, s.name, s.latitude, s.longitude, s.elevationM, s.region, at],
        );
      }
    });
  }

  async regionsListedAt() {
    const rows = await this.#rows<{ region: string; at: Date }>(
      "SELECT region, max(listed_at) AS at FROM stations WHERE listed_at IS NOT NULL GROUP BY region",
    );
    return new Map(rows.map((r) => [r.region, r.at]));
  }

  stationsToFetch(regions: string[], ids: string[]) {
    return this.#rows<StationToFetch>(
      `SELECT s.station_id AS id, s.last_fetched_at AS "lastFetchedAt", s.not_found_at AS "notFoundAt"
       FROM stations s
       LEFT JOIN (SELECT region, max(listed_at) AS listed_at FROM stations GROUP BY region) latest
         ON latest.region = s.region AND latest.listed_at = s.listed_at
       WHERE latest.region = ANY($1) OR s.station_id = ANY($2)
       ORDER BY id`,
      [regions, ids],
    );
  }

  async markNotFound(stationId: string, at: Date) {
    await this.#pool.query("UPDATE stations SET not_found_at = $1 WHERE station_id = $2", [at, stationId]);
  }

  observations(stationId: string, range?: TimeRange) {
    return this.#rows<ObservationRow>(
      `SELECT observed_at, description, ${MEASUREMENT_COLUMNS.join(", ")}
       FROM observations
       WHERE station_id = $1 ${range ? "AND observed_at >= $2 AND observed_at < $3" : ""}
       ORDER BY observed_at`,
      range ? [stationId, range.from, range.to] : [stationId],
    );
  }

  dateRanges() {
    return this.#rows<Omit<StationSummary, "count">>(
      `SELECT station_id AS id, name,
              (SELECT min(observed_at) FROM observations o WHERE o.station_id = s.station_id) AS first,
              (SELECT max(observed_at) FROM observations o WHERE o.station_id = s.station_id) AS last
       FROM stations s ORDER BY station_id`,
    );
  }

  summary() {
    // count() is a bigint, which pg returns as a string; an integer is plenty here.
    return this.#rows<StationSummary>(
      `SELECT s.station_id AS id, s.name, count(o.observed_at)::integer AS count,
              min(o.observed_at) AS first, max(o.observed_at) AS last
       FROM stations s LEFT JOIN observations o USING (station_id)
       GROUP BY s.station_id ORDER BY s.station_id`,
    );
  }
}
