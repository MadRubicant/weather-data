// The web server's routes. main.ts's `serve` command runs it.

import { readFile } from "node:fs/promises";
import { Hono } from "hono";
import { frontend } from "./frontend.ts";
import { weatherApi } from "./api/weather.ts";
import type { Db } from "./db/index.ts";
import { isMissing, selectedStations, type Selection } from "./stations.ts";

const PAGE = new URL("./web/index.html", import.meta.url);

const OVERDUE_MS = 2 * 3_600_000;

/** `selection` is what's being fetched. */
export function createApp(db: Db, selection: Selection = { regions: [], stations: [] }) {
  const app = new Hono();

  app.get("/", async (c) => {
    c.header("Cache-Control", "no-cache");
    return c.html(await readFile(PAGE, "utf8"));
  });

  app.route("/next", frontend());

  app.route("/api/weather", weatherApi(db));

  /**
   * For monitoring: succeeds if the server is up and can reach its database. Stations should be
   * fetched every hour, so if many are `overdue` (two hours), fetches are failing.
   * `not_found` are ones that NWS doesn't have, which aren't overdue.
   */
  app.get("/healthz", async (c) => {
    const stations = await selectedStations(db, selection);
    const missing = stations.filter((s) => isMissing(s));
    const overdue = stations.filter((s) => !isMissing(s) && Date.now() - (s.lastFetchedAt?.getTime() ?? 0) > OVERDUE_MS);
    return c.json({
      ok: true,
      regions: selection.regions,
      stations: stations.length,
      overdue: overdue.length,
      not_found: missing.length,
    });
  });

  app.notFound((c) => c.json({ error: "not found" }, 404));

  app.onError((e, c) => {
    // Details go to the log, not to visitors.
    console.error(`${c.req.method} ${c.req.path}:`, e);
    return c.json({ error: "internal server error" }, 500);
  });

  return app;
}
