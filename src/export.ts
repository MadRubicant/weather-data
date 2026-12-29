// Renders the database into one self-contained HTML page (see export-template.html).

import { readFileSync } from "node:fs";
import { MEASUREMENT_COLUMNS, type Db } from "./db/index.ts";
import { isoSeconds } from "./nws.ts";

const TEMPLATE = new URL("./export-template.html", import.meta.url);
const PLACEHOLDER = "/*__DATA__*/null";

const round3 = (v: number | null) => (v === null ? null : Math.round(v * 1000) / 1000);

export async function renderHtml(db: Db, source: string): Promise<string> {
  const stations = await db.stations();
  // One array per column, rather than one object per row, keeps the embedded JSON small.
  const series: Record<string, object> = {};
  for (const s of stations) {
    const rows = await db.observations(s.id);
    series[s.id] = {
      t: rows.map((r) => r.observed_at.getTime() / 1000),
      description: rows.map((r) => r.description),
      ...Object.fromEntries(MEASUREMENT_COLUMNS.map((c) => [c, rows.map((r) => round3(r[c]))])),
    };
  }
  const data = { generated: isoSeconds(new Date()), source, stations, series };
  // Escape "<" so text from the API can't close the <script> tag it's embedded in.
  const json = JSON.stringify(data).replaceAll("<", "\\u003c");
  return readFileSync(TEMPLATE, "utf8").replace(PLACEHOLDER, () => json);
}
