// /api/weather: weather stations and their observations.
//
// Field names and units are the same as in the database, and times are UTC.

import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import { z } from "zod";
import { MEASUREMENT_COLUMNS, type Db, type ObservationRow } from "../db/index.ts";
import { isoSeconds } from "../nws.ts";

const DAY = 86_400_000;
const MAX_DAYS = 366; // a year, including leap years
const DEFAULT_DAYS = 7;

/** A date (midnight UTC) or a date and time, to the second. */
const time = z
  .union([z.iso.date(), z.iso.datetime({ offset: true })], {
    error: "expected a UTC date like 2026-12-01, or a time like 2026-12-01T08:00:00Z",
  })
  .transform((s) => new Date(Math.floor(Date.parse(s) / 1000) * 1000));

const observationsQuery = z
  .object({
    station: z.string({ error: "required, e.g. KSEA" }).transform((s) => s.toUpperCase()),
    from: time.optional(),
    to: time.optional(),
  })
  .transform(({ station, from, to = new Date() }) => ({
    station,
    from: from ?? new Date(to.getTime() - DEFAULT_DAYS * DAY),
    to,
  }))
  .refine((q) => q.from < q.to, { path: ["from"], error: "must be before `to`" })
  .refine((q) => q.to.getTime() - q.from.getTime() <= MAX_DAYS * DAY, {
    path: ["from"],
    error: `the range can be at most ${MAX_DAYS} days`,
  });

/**
 * Turns rows into one array per column. Position i in every column is the same
 * observation, so each row must add exactly one entry to every column: a missing
 * reading is a null, never a skipped entry.
 */
export function toColumns(rows: ObservationRow[]) {
  const observed_at: string[] = [];
  const description: (string | null)[] = [];
  const measurements = MEASUREMENT_COLUMNS.map((name) => ({ name, values: [] as (number | null)[] }));
  for (const row of rows) {
    observed_at.push(isoSeconds(row.observed_at));
    description.push(row.description);
    for (const { name, values } of measurements) values.push(row[name]);
  }
  return {
    observed_at,
    description,
    ...Object.fromEntries(measurements.map(({ name, values }) => [name, values])),
  };
}

export function weatherApi(db: Db) {
  const app = new Hono();

  app.get("/stations", async (c) => {
    const summaries = new Map((await db.summary()).map((s) => [s.id, s]));
    const stations = (await db.stations()).map((s) => {
      const { count = 0, first = null, last = null } = summaries.get(s.id) ?? {};
      return {
        station: s.id,
        name: s.name,
        latitude: s.latitude,
        longitude: s.longitude,
        elevation_m: s.elevationM,
        time_zone: s.timeZone,
        observation_count: count,
        first_observed_at: first && isoSeconds(first),
        last_observed_at: last && isoSeconds(last),
      };
    });
    return c.json({ stations });
  });

  const validQuery = zValidator("query", observationsQuery, (result, c) => {
    if (result.success) return;
    const error = result.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    return c.json({ error }, 400);
  });

  /** One station's observations with from <= observed_at < to, oldest first. */
  app.get("/observations", validQuery, async (c) => {
    const { station, from, to } = c.req.valid("query");
    if (!(await db.stations()).some((s) => s.id === station)) {
      return c.json({ error: `station ${station} isn't tracked` }, 404);
    }
    const rows = await db.observations(station, { from, to });
    return c.json({
      station,
      from: isoSeconds(from),
      to: isoSeconds(to),
      // The length of every column, so clients can check they got all of each one.
      count: rows.length,
      columns: toColumns(rows),
    });
  });

  return app;
}
