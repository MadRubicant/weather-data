import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { chromium, type Browser } from "playwright";
import { SqliteDb } from "./db/sqlite.ts";
import { frontend } from "./frontend.ts";
import { RawArchive } from "./raw.ts";
import { createApp } from "./server.ts";

const scratch = mkdtempSync(join(tmpdir(), "weather-frontend-"));
after(() => rmSync(scratch, { recursive: true }));

test("serves files, and the app for addresses that could be pages", async () => {
  const dir = join(scratch, "build");
  mkdirSync(join(dir, "_app/immutable"), { recursive: true });
  writeFileSync(join(dir, "app.html"), "the app");
  writeFileSync(join(dir, "favicon.svg"), "<svg/>");
  writeFileSync(join(dir, "_app/immutable/a.js"), "1");
  writeFileSync(join(scratch, "secret"), "secret");
  const app = new Hono().route("/next", frontend("/next", dir));
  const get = async (path: string) => {
    const res = await app.request(path);
    return [res.status, res.headers.get("cache-control"), res.status === 200 ? await res.text() : null];
  };

  assert.deepEqual(await get("/next/_app/immutable/a.js"), [200, "public, max-age=31536000, immutable", "1"]);
  assert.deepEqual(await get("/next/favicon.svg"), [200, "no-cache", "<svg/>"]);
  for (const page of ["/next", "/next/", "/next/charts", "/next/station/KSFO"]) {
    assert.deepEqual(await get(page), [200, "no-cache", "the app"]);
  }
  assert.equal((await get("/next/_app/immutable/old.js"))[0], 404);
  for (const sneaky of ["/next/%2e%2e/secret", "/next/..%2fsecret", "/next/%2e%2e%2fsecret"]) {
    assert.notEqual((await get(sneaky))[2], "secret");
  }

  const unbuilt = await new Hono().route("/next", frontend("/next", join(scratch, "none"))).request("/next");
  assert.equal(unbuilt.status, 503);
  assert.match(await unbuilt.text(), /pnpm build/);
});

// ---- In a real browser ---------------------------------------------------------

let browser: Browser;
before(async () => {
  browser = await chromium.launch().catch((e) => {
    throw new Error("can't start the test browser; run `pnpm setup:browser` once to install it", { cause: e });
  });
});
after(() => browser?.close());

/** Opens the built frontend, served by the real server with two stations. */
async function open(t: TestContext, path: string, { width = 1280, height = 800, expectErrors = false } = {}) {
  const db = new SqliteDb(":memory:", new RawArchive(join(scratch, "raw")));
  const station = { region: "CA", timeZone: null, elevationM: 0, latitude: 37.6, longitude: -122.4 };
  await db.upsertStation({ ...station, id: "KSFO", name: "San Francisco" });
  await db.upsertStation({ ...station, id: "KOAK", name: "Oakland" });
  const server = serve({ fetch: createApp(db).fetch, port: 0, hostname: "127.0.0.1" });
  await new Promise((resolve) => server.once("listening", resolve));
  const page = await browser.newPage({
    baseURL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    viewport: { width, height },
  });
  page.setDefaultTimeout(5000);
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
  t.after(async () => {
    await page.close();
    server.close();
    await db.close();
    if (!expectErrors) assert.deepEqual(errors, []);
  });
  return { page, db, goto: () => page.goto(path) };
}

test("browser: navigating between pages, and reloading one", async (t) => {
  const { page, goto } = await open(t, "/next");
  await goto();
  await page.getByText("There are 2 stations").waitFor();
  assert.equal(await page.title(), "Map · Weather data");
  const current = () => page.locator("nav a[aria-current=page]").allTextContents();
  assert.deepEqual(await current(), ["Map"]);

  await page.getByRole("link", { name: "Charts" }).click();
  await page.getByRole("heading", { name: "Charts" }).waitFor();
  assert.equal(new URL(page.url()).pathname, "/next/charts");
  assert.deepEqual(await current(), ["Charts"]);

  await page.reload();
  await page.getByRole("heading", { name: "Charts" }).waitFor();
  await page.goBack();
  await page.getByText("There are 2 stations").waitFor();
});

test("browser: says so when a page doesn't exist or the API fails", async (t) => {
  const { page, db, goto } = await open(t, "/next/nope", { expectErrors: true });
  t.mock.method(console, "error", () => {});
  await goto();
  await page.getByRole("heading", { name: "Page not found" }).waitFor();

  t.mock.method(db, "stations", () => Promise.reject(new Error("down")));
  await page.getByRole("link", { name: "Go to the map" }).click();
  await page.getByRole("alert").getByText("Couldn't load the stations: internal server error").waitFor();
});

test("browser: fits a phone, and follows dark mode", async (t) => {
  const { page, goto } = await open(t, "/next", { width: 360, height: 740 });
  const background = () => page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  await goto();
  await page.getByText("There are 2 stations").waitFor();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  const light = await background();
  await page.emulateMedia({ colorScheme: "dark" });
  assert.notEqual(await background(), light);
});
