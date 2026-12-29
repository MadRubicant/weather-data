// Copies new observations from the NWS API into the database.

import { setTimeout as sleep } from "node:timers/promises";
import type { Db } from "./db/index.ts";
import { isoSeconds, type NwsClient } from "./nws.ts";
import type { RawArchive } from "./raw.ts";

const HOUR = 3_600_000;

/** Fetches a station's observations since the last one we have. */
export async function fetchStation(db: Db, nws: NwsClient, id: string, backfillDays = 7) {
  // Re-fetch a little overlap so late or revised observations get picked up.
  const latest = await db.latestObservation(id);
  const since = new Date(latest ? latest.getTime() - 3 * HOUR : Date.now() - backfillDays * 24 * HOUR);
  const observations = await nws.observationsSince(id, since);
  const changed = await db.upsertObservations(id, observations);
  console.log(`${id}: ${observations.length} observations since ${isoSeconds(since)}, ${changed} new or revised`);
}

/** Fetches every tracked station. Failures are logged; the next run will catch up. */
async function fetchAll(db: Db, nws: NwsClient) {
  try {
    for (const { id } of await db.stations()) {
      try {
        await fetchStation(db, nws, id);
      } catch (e) {
        console.error(`${id}: fetch failed:`, e);
      }
    }
  } catch (e) {
    console.error("could not list stations:", e);
  }
}

/**
 * Keeps every station's data at most about an hour old, until `signal` aborts. Fetches right
 * away if it's older than that already, so restarting doesn't fetch more than necessary.
 */
export async function keepFresh(db: Db, nws: NwsClient, archive: RawArchive, signal?: AbortSignal) {
  const last = await db.oldestFetch();
  let wait = last ? Math.max(0, last.getTime() + HOUR - Date.now()) : 0;
  if (wait > 0) console.log(`data is fresh; next fetch in ${Math.ceil(wait / 60_000)} minutes`);
  while (!signal?.aborted) {
    await sleep(wait, undefined, { signal });
    await fetchAll(db, nws);
    await archive.compressFinished().catch((e) => console.error("could not compress the raw archive:", e));
    wait = HOUR;
  }
}
