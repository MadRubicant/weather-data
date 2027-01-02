// Talks to our own API (src/api/ in the repo's root).

import type { MeasurementKey } from "./measurements.ts";

/** A station, as `GET /api/weather/stations` describes it. */
export interface Station {
  station: string;
  name: string;
  region: string | null;
  latitude: number | null;
  longitude: number | null;
  elevation_m: number | null;
  time_zone: string | null;
  first_observed_at: string | null;
  last_observed_at: string | null;
}

/**
 * Gets JSON from the API. Pass the `fetch` that SvelteKit gives to `load`, which would also work
 * if pages were ever rendered on the server.
 */
async function getJson<T>(fetch: typeof globalThis.fetch, path: string): Promise<T> {
  const res = await fetch(path);
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new Error(body?.error ?? `the server answered ${res.status}`);
  return body;
}

export async function getStations(fetch: typeof globalThis.fetch): Promise<Station[]> {
  return (await getJson<{ stations: Station[] }>(fetch, "/api/weather/stations")).stations;
}

/** Observations as one array per column: entry i of every column is the same observation. */
export interface Observations {
  count: number;
  columns: { observed_at: string[]; description: (string | null)[] } & Record<MeasurementKey, (number | null)[]>;
}

/** One station's observations with from <= time < to, oldest first. */
export async function getObservations(
  fetch: typeof globalThis.fetch,
  station: string,
  from: Date,
  to: Date,
): Promise<Observations> {
  const query = new URLSearchParams({ station, from: from.toISOString(), to: to.toISOString() });
  const observations = await getJson<Observations>(fetch, `/api/weather/observations?${query}`);
  // A short column would pair values with the wrong times. Better to show nothing than that.
  for (const [name, values] of Object.entries(observations.columns)) {
    if (values.length !== observations.count) {
      throw new Error(`${name} has ${values.length} of ${observations.count} values`);
    }
  }
  return observations;
}
