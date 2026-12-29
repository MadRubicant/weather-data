// The web server's routes. main.ts's `serve` command runs it.

import { Hono } from "hono";
import { weatherApi } from "./api/weather.ts";
import type { Db } from "./db/index.ts";

export function createApp(db: Db) {
  const app = new Hono();

  app.route("/api/weather", weatherApi(db));

  /** For monitoring: succeeds if the server is up and can reach its database. */
  app.get("/healthz", async (c) => {
    await db.stations();
    return c.json({ ok: true });
  });

  app.notFound((c) => c.json({ error: "not found" }, 404));

  app.onError((e, c) => {
    // Details go to the log, not to visitors.
    console.error(`${c.req.method} ${c.req.path}:`, e);
    return c.json({ error: "internal server error" }, 500);
  });

  return app;
}
