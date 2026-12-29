// Minimal client for the National Weather Service API (https://api.weather.gov).
//
// The API is free and keyless, but NWS asks every client to send a descriptive
// User-Agent (ideally with contact info) and will throttle anonymous-looking
// traffic. Set NWS_USER_AGENT to something like "weather-data (you@example.com)".

import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";

export const DEFAULT_BASE_URL = "https://api.weather.gov";

// ---- Response shapes, validated at runtime ----------------------------------

/** Measurements arrive as `{ unitCode, value }`, and are often null or missing. */
const measure = z
  .object({ value: z.number().nullish() })
  .nullish()
  .transform((m) => m?.value ?? null);

const stationFeature = z
  .object({
    geometry: z.object({ coordinates: z.tuple([z.number(), z.number()]) }).nullish(),
    properties: z.object({
      stationIdentifier: z.string(),
      name: z.string(),
      timeZone: z.string().nullish(),
      elevation: measure,
    }),
  })
  .transform(({ geometry, properties: p }) => ({
    id: p.stationIdentifier,
    name: p.name,
    timeZone: p.timeZone ?? null,
    elevationM: p.elevation,
    longitude: geometry?.coordinates[0] ?? null,
    latitude: geometry?.coordinates[1] ?? null,
  }));

export type Station = z.output<typeof stationFeature>;

/** Units are SI: degC, km/h, Pa, m, mm, percent. */
const observation = z.object({
  timestamp: z.iso.datetime({ offset: true }).transform((s) => new Date(s)),
  textDescription: z.string().nullish(),
  temperature: measure,
  dewpoint: measure,
  relativeHumidity: measure,
  windDirection: measure,
  windSpeed: measure,
  windGust: measure,
  barometricPressure: measure,
  seaLevelPressure: measure,
  visibility: measure,
  precipitationLastHour: measure,
  precipitationLast3Hours: measure,
  precipitationLast6Hours: measure,
  windChill: measure,
  heatIndex: measure,
  /** The METAR this came from, if it did: readings between METARs have none. */
  rawMessage: z.string().nullish(),
  cloudLayers: z
    .array(z.object({ amount: z.string(), base: measure }))
    .nullish()
    .transform((layers) => (layers ?? []).map((l) => ({ amount: l.amount, base_m: l.base }))),
  presentWeather: z.array(z.unknown()).nullish().transform((w) => w ?? []),
});

/** `raw` is the untouched payload, which goes in the raw archive (see raw.ts). */
export type Observation = z.output<typeof observation> & { raw: unknown };

export const parseObservation = (raw: unknown): Observation => ({ ...observation.parse(raw), raw });

const point = z.object({ properties: z.object({ observationStations: z.string() }) });
const stationList = z.object({ features: z.array(stationFeature) });
const observationPage = z.object({
  features: z.array(z.object({ properties: z.unknown() })),
  pagination: z.object({ next: z.string().nullish() }).nullish(),
});

// ---- Client -------------------------------------------------------------------

/** UTC ISO-8601 without milliseconds: the one timestamp format used everywhere. */
export const isoSeconds = (d: Date) => d.toISOString().slice(0, 19) + "Z";

export class NwsClient {
  readonly #baseUrl: string;
  readonly #userAgent: string;
  readonly #retryBaseMs: number;

  constructor(opts: { baseUrl: string; userAgent: string; retryBaseMs?: number }) {
    this.#baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.#userAgent = opts.userAgent;
    this.#retryBaseMs = opts.retryBaseMs ?? 1000;
  }

  /**
   * GET a URL (absolute, or a path relative to the base URL) with a few retries,
   * since the NWS API intermittently returns 5xx under load.
   */
  async #get<S extends z.ZodType>(urlOrPath: string, schema: S): Promise<z.output<S>> {
    const url = urlOrPath.startsWith("http") ? urlOrPath : this.#baseUrl + urlOrPath;
    let lastError: unknown;
    for (let attempt = 0; attempt < 4; attempt++) {
      if (attempt > 0) await sleep(this.#retryBaseMs * 2 ** attempt);

      let res: Response, body: string;
      try {
        res = await fetch(url, {
          headers: { "User-Agent": this.#userAgent, Accept: "application/geo+json" },
          signal: AbortSignal.timeout(30_000),
        });
        body = await res.text();
      } catch (e) {
        lastError = new Error(`${url}: request failed`, { cause: e });
        continue;
      }
      if (res.status >= 500 || res.status === 429) {
        lastError = new Error(`${url}: HTTP ${res.status}`);
        continue;
      }
      if (!res.ok) throw new Error(`${url}: HTTP ${res.status}: ${body}`);
      try {
        return schema.parse(JSON.parse(body));
      } catch (e) {
        throw new Error(`${url}: unexpected response`, { cause: e });
      }
    }
    throw lastError;
  }

  station(id: string): Promise<Station> {
    return this.#get(`/stations/${encodeURIComponent(id)}`, stationFeature);
  }

  /** Observation stations near a lat/lon, nearest first. */
  async stationsNear(lat: number, lon: number): Promise<Station[]> {
    const p = await this.#get(`/points/${lat.toFixed(4)},${lon.toFixed(4)}`, point);
    return (await this.#get(p.properties.observationStations, stationList)).features;
  }

  /**
   * All observations for a station at or after `since`, newest first.
   * NWS only keeps roughly the last 7 days here, so run this regularly.
   */
  async observationsSince(stationId: string, since: Date): Promise<Observation[]> {
    const out: Observation[] = [];
    let url: string | null | undefined =
      `/stations/${encodeURIComponent(stationId)}/observations?start=${isoSeconds(since)}`;
    while (url) {
      const page: z.output<typeof observationPage> = await this.#get(url, observationPage);
      if (page.features.length === 0) break;
      // The "next" cursor drops our start time, so stop once a page goes past it.
      let reachedEnd = false;
      for (const { properties: raw } of page.features) {
        const obs = parseObservation(raw);
        if (obs.timestamp < since) reachedEnd = true;
        else out.push(obs);
      }
      url = reachedEnd ? null : page.pagination?.next;
    }
    return out;
  }
}
