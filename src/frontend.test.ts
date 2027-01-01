import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { chromium, type Browser } from "playwright";
import { SqliteDb } from "./db/sqlite.ts";
import { frontend } from "./frontend.ts";
import type { Observation } from "./nws.ts";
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

const HOUR = 3_600_000;
const STATIONS = [
  ["KBFI", "Seattle Boeing Field", "WA"],
  ["KOAK", "Oakland", "CA"],
  ["KSEA", "Seattle-Tacoma", "WA"],
  ["KSFO", "San Francisco", "CA"],
] as const;

/** Three days of hourly observations, with a temperature of `base` plus the hours ago. */
function observations(base: number): Observation[] {
  const hour = Math.floor(Date.now() / HOUR) * HOUR;
  return Array.from({ length: 72 }, (_, ago) => ({
    timestamp: new Date(hour - ago * HOUR),
    textDescription: "Light Rain, Fog",
    temperature: base + ago,
    dewpoint: null,
    relativeHumidity: 50,
    windDirection: 90,
    windSpeed: 10,
    windGust: null,
    barometricPressure: 101_325,
    seaLevelPressure: null,
    visibility: 16_000,
    precipitationLastHour: 0.5,
    precipitationLast3Hours: null,
    precipitationLast6Hours: null,
    windChill: null,
    heatIndex: null,
    cloudLayers: [],
    presentWeather: [],
    raw: { ago },
  }));
}

/** Opens the built frontend, served by the real server with four stations. */
async function open(t: TestContext, path: string, { width = 1280, height = 800, expectErrors = false } = {}) {
  const db = new SqliteDb(":memory:", new RawArchive(mkdtempSync(join(scratch, "raw-"))));
  for (const [i, [id, name, region]] of STATIONS.entries()) {
    await db.upsertStation({ id, name, region, timeZone: null, elevationM: 0, latitude: 37.6, longitude: -122.4 });
    await db.upsertObservations(id, observations(i * 100));
  }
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
  await page.getByText("There are 4 stations").waitFor();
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
  await page.getByText("There are 4 stations").waitFor();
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
  await page.getByText("There are 4 stations").waitFor();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  const light = await background();
  await page.emulateMedia({ colorScheme: "dark" });
  assert.notEqual(await background(), light);
});

// ---- The charts page -----------------------------------------------------------

test("charts: stations come from the address, and can be added and removed", async (t) => {
  const { page, goto } = await open(t, "/next/charts?stations=ksea,KOAK");
  await goto();
  await page.getByText("2 of 4 stations · 144 observations in the last 7 days").waitFor();
  const colors = () =>
    page.locator(".chip").evaluateAll((chips) =>
      chips.map((c) => [c.textContent!.trim().slice(0, 4), c.querySelector<HTMLElement>(".key")!.style.background]));
  assert.deepEqual(await colors(), [["KSEA", "var(--series-1)"], ["KOAK", "var(--series-2)"]]);

  // Choosing keeps the search and the list, so several can be chosen. Found by id without its K.
  const search = page.getByRole("combobox", { name: "Add a station" });
  const options = page.getByRole("option");
  await search.click();
  await search.pressSequentially("se");
  assert.deepEqual(await options.locator(".id").allTextContents(), ["KSEA", "KBFI"]);
  await options.filter({ hasText: "KBFI" }).click();
  await page.getByText("3 of 4 stations").waitFor();
  assert.equal(await search.inputValue(), "se");
  assert.equal(await options.count(), 2);
  assert.equal(await options.filter({ hasText: "KBFI" }).getAttribute("aria-selected"), "true");
  assert.equal(new URL(page.url()).search, "?stations=KSEA,KOAK,KBFI");

  // With the keyboard, and the clear button.
  await page.getByRole("button", { name: "Clear search" }).click();
  assert.equal(await search.inputValue(), "");
  assert.equal(await options.count(), 4);
  await search.pressSequentially("francisco");
  await search.press("Enter");
  await page.getByText("4 of 4 stations").waitFor();
  await search.press("Escape");
  await options.first().waitFor({ state: "detached" });

  // The others keep their colors, and a new one takes the free one.
  await page.getByRole("button", { name: "Remove KSEA" }).click();
  await page.getByText("3 of 4 stations").waitFor();
  assert.deepEqual(await colors(), [
    ["KOAK", "var(--series-2)"],
    ["KBFI", "var(--series-3)"],
    ["KSFO", "var(--series-4)"],
  ]);

  await page.reload();
  await page.getByText("3 of 4 stations").waitFor();
});

test("charts: pointing at one shows the nearest readings, and the arrow keys step through them", async (t) => {
  const { page, goto } = await open(t, "/next/charts?stations=KBFI,KOAK&range=1d");
  await goto();
  const chart = page.getByRole("slider", { name: "Temperature chart" });
  await chart.focus();
  await chart.press("ArrowLeft");
  const shown = page.locator(".tooltip strong");
  await shown.first().waitFor();
  assert.deepEqual(await shown.allTextContents(), ["0.0 °C", "100.0 °C"]);
  await chart.press("ArrowLeft");
  await shown.getByText("101.0 °C").waitFor();
  assert.match((await chart.getAttribute("aria-valuetext"))!, /: KBFI 1\.0, KOAK 101\.0 °C$/);
  await chart.press("Escape");
  assert.equal(await page.locator(".tooltip").count(), 0);

  const box = (await chart.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + 60);
  await page.locator(".tooltip").waitFor();
  const crosshairs = await page.locator(".crosshair").count();
  assert.ok(crosshairs > 1 && crosshairs === (await page.getByRole("slider").count()), "one on every chart");

  // Charts without any readings are left out.
  await page.getByText("No readings in this range for: Dew point, Wind gust").waitFor();
});

test("charts: ranges and zooming change the charts and the table", async (t) => {
  const { page, goto } = await open(t, "/next/charts?stations=KSEA");
  await goto();
  await page.getByText("of 72 rows").waitFor();
  await page.getByText("Last 24 h").click();
  await page.getByText(/of 2[45] rows/).waitFor();
  assert.equal(new URL(page.url()).searchParams.get("range"), "1d");

  const box = (await page.getByRole("slider").first().boundingBox())!;
  await page.mouse.move(box.x + 150, box.y + 60);
  await page.mouse.down();
  await page.mouse.move(box.x + 250, box.y + 70, { steps: 5 });
  await page.mouse.up();
  await page.getByText(/of [3-9] rows/).waitFor();
  await page.getByRole("button", { name: "Reset zoom" }).click();
  await page.getByText(/of 2[45] rows/).waitFor();
});

test("charts: units and time zone apply everywhere, and are remembered", async (t) => {
  const { page, goto } = await open(t, "/next/charts?stations=KBFI");
  await goto();
  await page.getByText("US", { exact: true }).click();
  await page.getByText("UTC", { exact: true }).click();
  const check = async () => {
    await page.getByRole("heading", { name: "Temperature °F" }).waitFor();
    const first = page.locator("tbody tr").first().locator("td");
    assert.match(await first.nth(0).innerText(), /^20\d\d-\d\d-\d\dT\d\d:00:00Z$/);
    assert.equal(await first.nth(2).innerText(), "32.0");
  };
  await check();
  await page.reload();
  await check();

  await page.getByRole("button", { name: "Temperature °F" }).click();
  assert.equal(await page.locator("tbody tr td").nth(2).innerText(), "159.8"); // 71 °C, the highest
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download CSV" }).click();
  const csv = readFileSync(await (await download).path(), "utf8").split("\n");
  assert.equal(csv.length, 73);
  assert.match(csv[0]!, /^Time \(UTC\),Station,Temperature \(°F\),/);
  assert.match(csv[1]!, /Z,KBFI,159\.8,.*,"Light Rain, Fog"$/);
});

test("charts: says what went wrong, and can retry", async (t) => {
  const { page, db, goto } = await open(t, "/next/charts?stations=KSEA,KNOPE", { expectErrors: true });
  t.mock.method(console, "error", () => {});
  const broken = t.mock.method(db, "observations", () => Promise.reject(new Error("down")));
  await goto();
  await page.getByText("There's no data for KNOPE.").waitFor();
  await page.getByText("Couldn't load KSEA: internal server error.").waitFor();
  broken.mock.restore();
  await page.getByRole("button", { name: "Try again" }).click();
  await page.getByText("72 observations").waitFor();
  assert.equal(await page.getByText("Couldn't load").count(), 0);
});

test("charts: fit a phone, where a tap shows the tooltip", async (t) => {
  const { page, goto } = await open(t, "/next/charts?stations=KSEA,KBFI,KSFO,KOAK", { width: 360, height: 740 });
  await goto();
  const chart = page.getByRole("slider").first();
  const box = (await chart.boundingBox())!;
  for (const x of [60, 150, 250, 300]) {
    await chart.dispatchEvent("pointerdown", { pointerType: "touch", clientX: box.x + x, clientY: box.y + 60 });
    await chart.dispatchEvent("pointerup", { pointerType: "touch" });
    await chart.dispatchEvent("pointerleave", { pointerType: "touch" });
    const tooltip = (await page.locator(".tooltip").boundingBox())!;
    assert.ok(tooltip.x >= 0 && tooltip.x + tooltip.width <= 360, `tooltip at ${x}: ${JSON.stringify(tooltip)}`);
  }
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
});

test("charts: the lines are drawn, and change color with dark mode", async (t) => {
  const { page, goto } = await open(t, "/next/charts?stations=KSEA");
  await goto();
  /** The most common solid color on the first chart. */
  const color = () =>
    page.locator("canvas").first().evaluate((canvas: HTMLCanvasElement) => {
      const { data } = canvas.getContext("2d")!.getImageData(0, 0, canvas.width, canvas.height);
      const counts = new Map<string, number>();
      for (let i = 0; i < data.length; i += 4) {
        if (data[i + 3] !== 255) continue;
        const rgb = data.slice(i, i + 3).join();
        counts.set(rgb, (counts.get(rgb) ?? 0) + 1);
      }
      return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0];
    });
  const becomes = async (expected: string) => {
    for (let i = 0; i < 50 && (await color()) !== expected; i++) await page.waitForTimeout(50);
    assert.equal(await color(), expected);
  };
  await becomes("37,125,224"); // --series-1 in theme.css
  await page.emulateMedia({ colorScheme: "dark" });
  await becomes("51,140,237");
});
