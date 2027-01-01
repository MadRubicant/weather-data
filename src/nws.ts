// Minimal client for the National Weather Service API (https://api.weather.gov).
//
// The API is free and keyless, but NWS asks every client to send a descriptive
// User-Agent (ideally with contact info) and will throttle anonymous-looking
// traffic. Set NWS_USER_AGENT to something like "weather-data (you@example.com)".

import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { rawHash } from "./raw.ts";

export const DEFAULT_BASE_URL = "https://api.weather.gov";

// ---- Response shapes, validated at runtime ----------------------------------

/** Measurements arrive as `{ unitCode, value }`, and are often null or missing. */
const measurement = z.object({ unitCode: z.string().nullish(), value: z.number().nullish() }).nullish();

/**
 * A measurement that we expect in a certain unit. NWS doesn't promise which it uses, so in any
 * other unit it's treated as missing: a gap is better than a number that's quietly wrong.
 */
const measure = (unit: string) =>
  measurement.transform((m) => (m?.unitCode === unit ? (m.value ?? null) : null));

const stationFeature = z
  .object({
    geometry: z.object({ coordinates: z.tuple([z.number(), z.number()]) }).nullish(),
    properties: z.object({
      stationIdentifier: z.string(),
      name: z.string(),
      timeZone: z.string().nullish(),
      elevation: measure("wmoUnit:m"),
      county: z.string().nullish(),
    }),
  })
  .transform(({ geometry, properties: p }) => ({
    id: p.stationIdentifier,
    name: p.name,
    /** State or territory code. County ids start with it, e.g. .../zones/county/CAC081. */
    region: /\/([A-Z]{2})C\d+$/.exec(p.county ?? "")?.[1] ?? null,
    timeZone: p.timeZone ?? null,
    elevationM: p.elevation,
    longitude: geometry?.coordinates[0] ?? null,
    latitude: geometry?.coordinates[1] ?? null,
  }));

export type Station = z.output<typeof stationFeature>;

/** The unit each measurement is stored in, and has always arrived in. */
const UNITS = {
  temperature: "wmoUnit:degC",
  dewpoint: "wmoUnit:degC",
  relativeHumidity: "wmoUnit:percent",
  windDirection: "wmoUnit:degree_(angle)",
  windSpeed: "wmoUnit:km_h-1",
  windGust: "wmoUnit:km_h-1",
  barometricPressure: "wmoUnit:Pa",
  seaLevelPressure: "wmoUnit:Pa",
  visibility: "wmoUnit:m",
  precipitationLastHour: "wmoUnit:mm",
  precipitationLast3Hours: "wmoUnit:mm",
  precipitationLast6Hours: "wmoUnit:mm",
  windChill: "wmoUnit:degC",
  heatIndex: "wmoUnit:degC",
} as const;
const CLOUD_BASE_UNIT = "wmoUnit:m";

const observation = z.object({
  timestamp: z.iso.datetime({ offset: true }).transform((s) => new Date(s)),
  textDescription: z.string().nullish(),
  temperature: measure(UNITS.temperature),
  dewpoint: measure(UNITS.dewpoint),
  relativeHumidity: measure(UNITS.relativeHumidity),
  windDirection: measure(UNITS.windDirection),
  windSpeed: measure(UNITS.windSpeed),
  windGust: measure(UNITS.windGust),
  barometricPressure: measure(UNITS.barometricPressure),
  seaLevelPressure: measure(UNITS.seaLevelPressure),
  visibility: measure(UNITS.visibility),
  precipitationLastHour: measure(UNITS.precipitationLastHour),
  precipitationLast3Hours: measure(UNITS.precipitationLast3Hours),
  precipitationLast6Hours: measure(UNITS.precipitationLast6Hours),
  windChill: measure(UNITS.windChill),
  heatIndex: measure(UNITS.heatIndex),
  /** The METAR this came from, if it did: readings between METARs have none. */
  rawMessage: z.string().nullish(),
  cloudLayers: z
    .array(z.object({ amount: z.string(), base: measure(CLOUD_BASE_UNIT) }))
    .nullish()
    .transform((layers) => (layers ?? []).map((l) => ({ amount: l.amount, base_m: l.base }))),
  presentWeather: z.array(z.unknown()).nullish().transform((w) => w ?? []),
});

/** `raw` is the untouched payload, which goes in the raw archive (see raw.ts). */
export type Observation = z.output<typeof observation> & { raw: unknown };

export const parseObservation = (raw: unknown): Observation => ({ ...observation.parse(raw), raw });

/** How far ahead of our clock a reading can be. Later than that, its date must be wrong. */
const MAX_AHEAD_MS = 3_600_000;

/** Parses a payload, or says when it's from and what's wrong with it. */
function readObservation(raw: unknown): { obs: Observation; problem?: never } | { obs?: never; problem: string } {
  const when = String((raw as { timestamp?: unknown } | null)?.timestamp ?? "an unknown time");
  const { success, data, error } = observation.safeParse(raw);
  if (!success) {
    return { problem: `${when}: ${error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}` };
  }
  // Each fetch starts from the newest reading we have, so storing this would stop the station.
  if (data.timestamp.getTime() > Date.now() + MAX_AHEAD_MS) return { problem: `${when}: it's in the future` };
  return { obs: { ...data, raw } };
}

/** Names the measurements that parsing dropped because of their unit, for the log. */
function unexpectedUnits(raw: unknown): string[] {
  const fields = raw as Record<string, unknown> & { cloudLayers?: { base?: unknown }[] | null };
  const found = [
    ...Object.entries(UNITS).map(([name, unit]) => ({ name, unit: unit as string, value: fields[name] })),
    ...(fields.cloudLayers ?? []).map((l) => ({ name: "cloud base", unit: CLOUD_BASE_UNIT, value: l.base })),
  ];
  return found.flatMap(({ name, unit, value }) => {
    const m = measurement.parse(value);
    return m?.value == null || m.unitCode === unit ? [] : `${name} in ${m.unitCode ?? "no unit"} instead of ${unit}`;
  });
}

const point = z.object({ properties: z.object({ observationStations: z.string() }) });
const stationList = z.object({ features: z.array(stationFeature) });
const observationPage = z.object({
  features: z.array(z.object({ properties: z.unknown() })),
  pagination: z.object({ next: z.string().nullish() }).nullish(),
});

// ---- Client -------------------------------------------------------------------

/** UTC ISO-8601 without milliseconds: the one timestamp format used everywhere. */
export const isoSeconds = (d: Date) => d.toISOString().slice(0, 19) + "Z";

/** NWS says that what we asked for doesn't exist. */
export class NotFoundError extends Error {}

export class NwsClient {
  readonly #baseUrl: string;
  readonly #userAgent: string;
  readonly #retryBaseMs: number;
  readonly #minGapMs: number;
  #nextRequestAt = 0;
  /** Hashes of the bad readings we've already reported. */
  readonly #reported = new Set<string>();

  constructor(opts: { baseUrl: string; userAgent: string; retryBaseMs?: number; minGapMs?: number }) {
    this.#baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.#userAgent = opts.userAgent;
    this.#retryBaseMs = opts.retryBaseMs ?? 1000;
    this.#minGapMs = opts.minGapMs ?? 1000;
  }

  /**
   * Keeps us to one request a second. NWS doesn't publish its limit; the Aviation Weather
   * Center, also part of NWS, allows 100 a minute.
   */
  async #waitForTurn() {
    const at = Math.max(Date.now(), this.#nextRequestAt);
    this.#nextRequestAt = at + this.#minGapMs;
    await sleep(at - Date.now());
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
      await this.#waitForTurn();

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
      if (res.status === 404) throw new NotFoundError(`${url}: HTTP 404: ${body}`);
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
   *
   * Ones we can't make sense of are logged and left out, and their payloads returned in
   * `skipped`. They're served again until they're too old, but only reported the first time.
   */
  async observationsSince(stationId: string, since: Date) {
    const observations: Observation[] = [];
    const skipped: unknown[] = [];
    const dropped = new Map<string, number>();
    let bad = 0;
    let url: string | null | undefined =
      `/stations/${encodeURIComponent(stationId)}/observations?start=${isoSeconds(since)}`;
    while (url) {
      const page: z.output<typeof observationPage> = await this.#get(url, observationPage);
      if (page.features.length === 0) break;
      // The "next" cursor drops our start time, so stop once a page goes past it.
      let reachedEnd = false;
      for (const { properties: raw } of page.features) {
        const { obs, problem } = readObservation(raw);
        if (!obs) {
          bad++;
          const hash = rawHash(raw);
          if (this.#reported.has(hash)) continue;
          this.#reported.add(hash);
          skipped.push(raw);
          console.warn(`warning: ${stationId}: skipped the reading at ${problem}`);
        } else if (obs.timestamp < since) {
          reachedEnd = true;
        } else {
          observations.push(obs);
          for (const what of unexpectedUnits(raw)) dropped.set(what, (dropped.get(what) ?? 0) + 1);
        }
      }
      url = reachedEnd ? null : page.pagination?.next;
    }
    for (const [what, n] of dropped) console.warn(`warning: ${stationId}: ignored ${n} readings of ${what}`);
    return { observations, skipped, bad };
  }
}
