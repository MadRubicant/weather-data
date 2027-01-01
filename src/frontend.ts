// Serves the built frontend (web/, built by `pnpm build`).

import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";

const BUILD = fileURLToPath(new URL("../web/build", import.meta.url));

/** `base` is where it's mounted, which has to match `paths.base` in web/vite.config.ts. */
export function frontend(base = "/next", dir = BUILD) {
  const app = new Hono();

  app.use(
    "/*",
    serveStatic({
      root: dir,
      rewriteRequestPath: (path) => path.slice(base.length),
      onFound: (_path, c) => {
        // These have a hash of their content in their name, so they never change.
        const immutable = c.req.path.startsWith(`${base}/_app/immutable/`);
        c.header("Cache-Control", immutable ? "public, max-age=31536000, immutable" : "no-cache");
      },
    }),
  );

  // A missing script is an error, but any other address may be a page, which app.html shows.
  app.get("/_app/*", (c) => c.notFound());
  app.get("/*", async (c) => {
    const page = await readFile(`${dir}/app.html`, "utf8").catch(() => null);
    if (page === null) return c.text("The frontend isn't built. Run `pnpm build`.", 503);
    c.header("Cache-Control", "no-cache");
    return c.html(page);
  });

  return app;
}
