// Postgres storage, used in production.

import pg from "pg";
import type { Observation, Station } from "../nws.ts";
import {
  INSERT_COLUMNS,
  MEASUREMENTS,
  MEASUREMENT_COLUMNS,
  type Db,
  type ObservationRow,
  type StationSummary,
  type TimeRange,
} from "./types.ts";

/**
 * Each entry upgrades the schema by one version. Append new ones; never edit old ones.
 * Schema changes usually need a matching migration in sqlite.ts.
 */
const MIGRATIONS = [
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
];

// Any fixed number works; it only has to be the same in every process that migrates.
const MIGRATION_LOCK = 7_283_001;

/** The parts of pg's pool we use, so tests can substitute an in-process Postgres. */
interface Queryable {
  query(sql: string, params?: unknown[]): Promise<{ rows: unknown[] }>;
}
export interface PgPool extends Queryable {
  connect(): Promise<Queryable & { release(discard?: boolean): void }>;
  end(): Promise<void>;
}

export class PostgresDb implements Db {
  readonly #pool: PgPool;

  private constructor(pool: PgPool) {
    this.#pool = pool;
  }

  static async connect(url: string): Promise<PostgresDb> {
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
    return PostgresDb.fromPool(pool);
  }

  /** Takes ownership of the pool, and migrates the schema. */
  static async fromPool(pool: PgPool): Promise<PostgresDb> {
    const db = new PostgresDb(pool);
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
    try {
      await client.query("BEGIN");
      await fn(client);
      await client.query("COMMIT");
    } catch (e) {
      // If the rollback fails too, the connection is unusable. The first error is the useful one.
      await client.query("ROLLBACK").catch(() => (broken = true));
      throw e;
    } finally {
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
      for (const [i, sql] of MIGRATIONS.entries()) {
        if (i < version) continue;
        await client.query(sql);
        await client.query("INSERT INTO schema_migrations (version) VALUES ($1)", [i + 1]);
      }
    });
  }

  async upsertStation(s: Station) {
    await this.#pool.query(
      `INSERT INTO stations (station_id, name, latitude, longitude, elevation_m, time_zone)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (station_id) DO UPDATE SET
         name = excluded.name, latitude = excluded.latitude, longitude = excluded.longitude,
         elevation_m = excluded.elevation_m, time_zone = excluded.time_zone`,
      [s.id, s.name, s.latitude, s.longitude, s.elevationM, s.timeZone],
    );
  }

  stations() {
    return this.#rows<Station>(
      `SELECT station_id AS id, name, latitude, longitude,
              elevation_m AS "elevationM", time_zone AS "timeZone"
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

  async upsertObservations(stationId: string, observations: Observation[]) {
    const updates = INSERT_COLUMNS.slice(2).map((c) => `${c} = excluded.${c}`);
    const sql = `INSERT INTO observations (${INSERT_COLUMNS.join(", ")})
       VALUES (${INSERT_COLUMNS.map((_, i) => `$${i + 1}`).join(", ")})
       ON CONFLICT (station_id, observed_at) DO UPDATE SET
         ${updates.join(", ")}, fetched_at = now()`;
    await this.#transaction(async (client) => {
      for (const o of observations) {
        await client.query(sql, [
          stationId,
          o.timestamp,
          o.textDescription || null,
          ...MEASUREMENT_COLUMNS.map((c) => o[MEASUREMENTS[c]]),
          JSON.stringify(o.raw),
        ]);
      }
      await client.query("UPDATE stations SET last_fetched_at = now() WHERE station_id = $1", [stationId]);
    });
  }

  async oldestFetch() {
    const [row] = await this.#rows<{ oldest: Date | null }>(
      "SELECT CASE WHEN count(*) = count(last_fetched_at) THEN min(last_fetched_at) END AS oldest FROM stations",
    );
    return row!.oldest;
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
