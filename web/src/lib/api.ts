// Talks to our own API (src/api/ in the repo's root).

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
