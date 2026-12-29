// The web server's routes. main.ts's `serve` command runs it.

import { readFile } from "node:fs/promises";
import { Hono } from "hono";
import { weatherApi } from "./api/weather.ts";
import type { Db } from "./db/index.ts";
import { isoSeconds } from "./nws.ts";

const PAGE = new URL("./web/index.html", import.meta.url);

export function createApp(db: Db) {
  const app = new Hono();

  app.get("/", async (c) => {
    c.header("Cache-Control", "no-cache");
    return c.html(await readFile(PAGE, "utf8"));
  });

  app.route("/api/weather", weatherApi(db));

  /**
   * For monitoring: succeeds if the server is up and can reach its database. Every station
   * has been fetched since `fetched_at`; if that's over an hour or so ago, fetches are failing.
   */
  app.get("/healthz", async (c) => {
    const oldest = await db.oldestFetch();
    return c.json({ ok: true, fetched_at: oldest && isoSeconds(oldest) });
  });

  app.notFound((c) => c.json({ error: "not found" }, 404));

  app.onError((e, c) => {
    // Details go to the log, not to visitors.
    console.error(`${c.req.method} ${c.req.path}:`, e);
    return c.json({ error: "internal server error" }, 500);
  });

  return app;
}
