// Which stations to fetch: every airport weather station in a list of states and territories,
// plus any others that are asked for by id.
//
// The list comes from the Aviation Weather Center (part of NWS), which publishes one file with
// every station and its state: https://aviationweather.gov/data/api/ under "Cache Files".

import { gunzipSync } from "node:zlib";
import { z } from "zod";
import type { Db, StationToFetch } from "./db/index.ts";
import type { Station } from "./nws.ts";

export const STATION_LIST_URL = "https://aviationweather.gov/data/cache/stations.cache.json.gz";

/** The list has these as countries of their own, rather than as states of the US. */
const TERRITORIES = ["AS", "GU", "MP", "PR", "UM", "VI"];
const REGIONS = new Set([
  ..."AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV".split(" "),
  ..."NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY".split(" "),
  ...TERRITORIES,
]);

export interface Selection {
  /** State and territory codes. */
  regions: string[];
  /** Ids of stations to fetch wherever they are, even if the station list doesn't have them. */
  stations: string[];
}

const codes = (text: string) => [...new Set(text.toUpperCase().split(/[\s,]+/).filter(Boolean))];

/** Parses a list of station ids, like "KSEA, KBFI". May be empty. */
export function parseStationIds(text: string): string[] {
  const ids = codes(text);
  const bad = ids.filter((id) => !/^[A-Z0-9]{3,10}$/.test(id));
  if (bad.length) throw new Error(`not a station id: ${bad.join(", ")}`);
  return ids;
}

/** The selected stations. Ones asked for by id are included even if we don't have them yet. */
export async function selectedStations(db: Db, { regions, stations }: Selection): Promise<StationToFetch[]> {
  const known = await db.stationsToFetch(regions, stations);
  const ids = new Set(known.map((s) => s.id));
  return [...known, ...stations.filter((id) => !ids.has(id)).map((id) => ({ id, lastFetchedAt: null, notFoundAt: null }))];
}

const DAY = 86_400_000;

/**
 * Whether to leave a station alone because NWS doesn't have it. The station list has a few that
 * the API doesn't, so they're only tried once a day.
 */
export const isMissing = (s: StationToFetch, now = Date.now()) =>
  s.notFoundAt !== null && now - s.notFoundAt.getTime() < DAY;

/** Parses a list of state and territory codes, like "CA, OR, PR". May be empty. */
export function parseRegions(text: string): string[] {
  const regions = codes(text);
  const unknown = regions.filter((c) => !REGIONS.has(c));
  if (unknown.length) throw new Error(`not a US state or territory code: ${unknown.join(", ")}`);
  return regions;
}

const listedStation = z.object({
  icaoId: z.string().nullish(),
  site: z.string().nullish(),
  lat: z.number().nullish(),
  lon: z.number().nullish(),
  elev: z.number().nullish(),
  state: z.string().nullish(),
  country: z.string().nullish(),
  siteType: z.array(z.string()),
});

/** Every US station that sends METARs, with its region. */
export async function downloadStationList(userAgent: string, url = STATION_LIST_URL): Promise<Station[]> {
  const res = await fetch(url, { headers: { "User-Agent": userAgent }, signal: AbortSignal.timeout(60_000) });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  const entries = z.array(z.unknown()).parse(JSON.parse(gunzipSync(await res.arrayBuffer()).toString()));
  const list = entries.flatMap((entry) => {
    const { success, data } = listedStation.safeParse(entry);
    return success ? [data] : [];
  });
  // A few odd entries are left out. If there are many, the format has probably changed, and
  // going on would look like our stations had left the list.
  const bad = entries.length - list.length;
  if (bad > entries.length / 100) throw new Error(`${url}: can't read ${bad} of ${entries.length} stations`);
  if (bad > 0) console.warn(`warning: skipped ${bad} unreadable entries in the station list`);
  return list.flatMap((s) => {
    const region = s.country === "US" ? s.state : TERRITORIES.find((t) => t === s.country);
    if (!s.icaoId || !region || !s.siteType.includes("METAR")) return [];
    return {
      id: s.icaoId,
      name: s.site || s.icaoId,
      region,
      timeZone: null,
      elevationM: s.elev ?? null,
      longitude: s.lon ?? null,
      latitude: s.lat ?? null,
    };
  });
}
