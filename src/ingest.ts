// Copies new observations from the NWS API into the database.

import { setTimeout as sleep } from "node:timers/promises";
import type { Db } from "./db/index.ts";
import { NotFoundError, type NwsClient, type Station } from "./nws.ts";
import type { RawArchive } from "./raw.ts";
import { isMissing, selectedStations, type Selection } from "./stations.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** A station fetched longer ago than this is overdue, and doesn't wait for its turn. */
const OVERDUE = 75 * MINUTE;

/**
 * Fetches a station's observations since the last one we have, or for `backfillDays` if there are
 * none. Returns how many were new or revised.
 */
export async function fetchStation(db: Db, nws: NwsClient, archive: RawArchive, id: string, backfillDays = 7) {
  // Re-fetch a little overlap so late or revised observations get picked up.
  const latest = await db.latestObservation(id);
  const daysAgo = (days: number) => Date.now() - days * DAY;
  const since = new Date(latest ? Math.max(latest.getTime() - 3 * HOUR, daysAgo(7)) : daysAgo(backfillDays));
  const { observations, skipped, bad } = await nws.observationsSince(id, since);
  archive.append(skipped, new Date()); // so they can be looked at, and recovered if we were too strict
  // One bad reading is a fluke, but if they all are, the API has probably changed.
  if (bad > 0 && observations.length === 0) throw new Error(`none of its ${bad} readings made sense`);
  return db.upsertObservations(id, observations);
}

export interface FetchOptions {
  db: Db;
  nws: NwsClient;
  archive: RawArchive;
  /** Which stations to fetch. If it's empty, nothing is. */
  selection: Selection;
  /** Downloads the list of every US station. */
  stationList: () => Promise<Station[]>;
  signal?: AbortSignal;
}

/**
 * Fetches every selected station about once an hour, until `signal` aborts. Requests are
 * spread evenly over the hour, always for the station fetched longest ago. Stations that are
 * overdue, because they're new or we weren't running, are fetched as fast as the client allows.
 */
export async function keepFresh({ db, nws, archive, selection, stationList, signal }: FetchOptions) {
  const { regions } = selection;
  const compress = () =>
    archive.compressFinished().catch((e) => console.error(`could not compress the raw archive: ${errorLine(e)}`));
  if (regions.length === 0 && selection.stations.length === 0) {
    // TODO: show this on the dashboard too.
    console.warn("warning: FETCH_REGIONS and FETCH_STATIONS are empty, so no weather data will be fetched");
    await compress();
    return;
  }

  const attempted = new Map<string, number>(); // so a station that keeps failing waits its turn too
  let stats = { fetched: 0, failed: 0, changed: 0 };
  let nextList = await listDue(db, regions);
  let nextReport = 0, nextTurn: number | null = null;

  while (!signal?.aborted) {
    try {
      if (Date.now() >= nextList) {
        try {
          await updateStationList(db, regions, await stationList());
          nextList = Date.now() + DAY;
        } catch (e) {
          console.error(`could not update the station list, so using the last one: ${errorLine(e)}`);
          nextList = Date.now() + 10 * MINUTE;
        }
      }

      const now = Date.now();
      const selected = await selectedStations(db, selection);
      const stations = selected.filter((s) => !isMissing(s, now)).map(({ id, lastFetchedAt }) => ({
        id,
        isNew: !lastFetchedAt,
        last: Math.max(lastFetchedAt?.getTime() ?? 0, attempted.get(id) ?? 0),
      }));
      if (now >= nextReport) {
        const { fetched, failed, changed } = stats;
        if (nextReport) console.log(`last hour: ${fetched} fetches, ${changed} new or revised observations, ${failed} failures`);
        const overdue = stations.filter((s) => now - s.last > OVERDUE).length;
        const where = [...regions, ...(selection.stations.length ? [`${selection.stations.length} chosen by id`] : [])];
        console.log(`fetching ${stations.length} stations every hour (${where.join(", ")}); ${overdue} are overdue`);
        const missing = selected.length - stations.length;
        if (missing) console.log(`NWS doesn't have ${missing} more, so they're only tried once a day`);
        stats = { fetched: 0, failed: 0, changed: 0 };
        nextReport = now + HOUR;
        await compress();
      }
      const next = stations.reduce<(typeof stations)[number] | null>((a, b) => (a && a.last <= b.last ? a : b), null);
      if (!next) {
        await sleep(MINUTE, undefined, { signal });
        continue;
      }

      const interval = HOUR / stations.length;
      nextTurn ??= now + interval;
      if (now - next.last <= OVERDUE) await sleep(Math.max(0, nextTurn - now), undefined, { signal });
      nextTurn = Date.now() + interval;

      attempted.set(next.id, Date.now());
      try {
        // The API has better names than the station list, and time zones.
        if (next.isNew) await db.upsertStation(await nws.station(next.id));
        stats.changed += await fetchStation(db, nws, archive, next.id);
        stats.fetched++;
      } catch (e) {
        if (e instanceof NotFoundError) await db.markNotFound(next.id, new Date());
        stats.failed++;
        console.error(`${next.id}: fetch failed: ${errorLine(e)}`);
      }
    } catch (e) {
      if (signal?.aborted) break;
      console.error(`fetching is paused for a minute: ${errorLine(e)}`);
      await sleep(MINUTE, undefined, { signal }).catch(() => {});
    }
  }
}

/**
 * When to next update the station list: a day after the last time, or now if a region isn't in it.
 * Never if there are no regions.
 */
async function listDue(db: Db, regions: string[]): Promise<number> {
  try {
    const listed = await db.regionsListedAt();
    return Math.min(...regions.map((r) => (listed.get(r)?.getTime() ?? -DAY) + DAY));
  } catch (e) {
    console.error(`could not check the station list: ${errorLine(e)}`);
    return 0;
  }
}

async function updateStationList(db: Db, regions: string[], all: Station[]) {
  const listed = all.filter((s) => s.region && regions.includes(s.region));
  for (const r of regions) if (!listed.some((s) => s.region === r)) console.warn(`warning: no stations found in ${r}`);
  if (listed.length === 0) throw new Error("the station list has none of our stations"); // keep the ones we had
  await db.listStations(listed, new Date());
  // Stations we have from elsewhere aren't fetched, but it's still good to know where they are.
  const regionOf = new Map(all.map((s) => [s.id, s.region]));
  for (const s of await db.stations()) {
    const region = regionOf.get(s.id);
    if (!s.region && region) await db.upsertStation({ ...s, region });
  }
}

/** An error and its causes, on one line. */
export function errorLine(e: unknown): string {
  const parts = [];
  for (let err = e; err; err = err instanceof Error ? err.cause : undefined) {
    parts.push(err instanceof Error ? err.message : String(err));
  }
  return parts.join(": ").replace(/\s+/g, " ").slice(0, 400);
}
