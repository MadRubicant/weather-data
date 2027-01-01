import adapter from "@sveltejs/adapter-static";
import { sveltekit } from "@sveltejs/kit/vite";
import { defineConfig } from "vite";

// The same settings as the API, which is where PORT may be set.
try {
  process.loadEnvFile("../.env");
} catch {
  // There is no .env, so it uses the defaults too.
}

/** Where `pnpm dev` runs the API. */
const API = `http://localhost:${process.env.PORT || 3000}`;

export default defineConfig({
  plugins: [
    sveltekit({
      // Plain files, which src/server.ts serves. Addresses without a file of their own get
      // app.html, which works out in the browser what to show.
      adapter: adapter({ fallback: "app.html" }),
      // Until it replaces the old page at /.
      paths: { base: "/next" },
    }),
  ],
  // The last one is the old page.
  server: { proxy: { "/api": API, "/healthz": API, "^/(\\?.*)?$": API } },
});
