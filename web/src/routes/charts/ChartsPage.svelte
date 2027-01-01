<script lang="ts">
  import { untrack } from "svelte";
  import { goto } from "$app/navigation";
  import { page } from "$app/state";
  import type { Station } from "#lib/api.ts";
  import TimeChart, { type Hover } from "#lib/charts/TimeChart.svelte";
  import { extent, nearestIndex, presentReadings } from "#lib/charts/points.ts";
  import { formatValue, MEASUREMENTS, unitOf } from "#lib/measurements.ts";
  import { ObservationCache } from "#lib/observations.svelte.ts";
  import ObservationsTable from "#lib/ObservationsTable.svelte";
  import Segmented from "#lib/Segmented.svelte";
  import { settings } from "#lib/settings.svelte.ts";
  import StationPicker from "#lib/StationPicker.svelte";
  import { assignSlots } from "#lib/stations.ts";
  import { DAY, formatTime } from "#lib/time.ts";

  let { stations }: { stations: Station[] } = $props();

  const MAX_STATIONS = 8; // as many as there are series colors in theme.css
  const DEFAULT_STATIONS = 5;
  const RANGES = [
    { value: "1d", label: "Last 24 h", length: DAY },
    { value: "3d", label: "Last 3 days", length: 3 * DAY },
    { value: "7d", label: "Last 7 days", length: 7 * DAY },
  ] as const;
  const LONGEST = RANGES[2];

  // One range for every station, whenever it's added. It stays put, so the charts don't move.
  const now = Date.now();
  const cache = new ObservationCache(now - LONGEST.length, now);

  // ---- What to show. It's in the address, like ?stations=KSEA,KBFI&range=3d, so it can be shared.

  const byId = $derived(new Map(stations.map((s) => [s.station, s])));
  const defaults = $derived.by(() => {
    const recent = stations.filter((s) => s.last_observed_at && Date.parse(s.last_observed_at) >= now - LONGEST.length);
    return (recent.length ? recent : stations).slice(0, DEFAULT_STATIONS).map((s) => s.station);
  });
  const asked = $derived.by(() => {
    const text = page.url.searchParams.get("stations");
    if (text === null) return defaults;
    return [...new Set(text.toUpperCase().split(",").map((id) => id.trim()).filter(Boolean))];
  });
  const unknown = $derived(asked.filter((id) => !byId.has(id)));
  const known = $derived(asked.filter((id) => byId.has(id)));
  const chosen = $derived(known.slice(0, MAX_STATIONS));
  const tooMany = $derived(known.slice(MAX_STATIONS));
  const range = $derived(RANGES.find((r) => r.value === page.url.searchParams.get("range")) ?? LONGEST);

  // A part of the range, chosen by dragging over a chart.
  let zoomed = $state<{ from: number; to: number } | null>(null);
  const view = $derived(zoomed ?? { from: now - range.length, to: now });

  function change(params: Record<string, string>) {
    const query = new URLSearchParams(page.url.searchParams.toString());
    for (const [name, value] of Object.entries(params)) query.set(name, value);
    // A comma doesn't need escaping, and the address is easier to read without.
    return goto(`?${query.toString().replaceAll("%2C", ",")}`, { replace: true, reset: false });
  }
  /** Those left out stay in the address, and take the place of any that are removed. */
  const choose = (ids: string[]) => change({ stations: [...ids, ...tooMany].join(",") });

  // ---- Their data

  $effect(() => {
    for (const id of chosen) untrack(() => cache.load(byId.get(id)!));
  });
  let slots = new Map<string, number>();
  const colors = $derived.by(() => {
    slots = assignSlots(slots, chosen);
    return new Map([...slots].map(([id, slot]) => [id, `var(--series-${slot + 1})`]));
  });
  const ready = $derived(chosen.flatMap((id) => cache.loaded.get(id) ?? []));
  const failed = $derived(chosen.filter((id) => cache.errors.has(id)));
  const loading = $derived(ready.length + failed.length < chosen.length);
  const count = $derived(ready.reduce((sum, s) => sum + s.times.length, 0));
  const latest = $derived(Math.max(...ready.map((s) => s.times.at(-1) ?? -Infinity)));

  const charts = $derived(
    MEASUREMENTS.filter((m) => m.chart !== null).map((m) => {
      const unit = unitOf(m, settings.units);
      const series = ready.map((s) => ({
        id: s.id,
        color: colors.get(s.id)!,
        ...presentReadings(s.times, s.columns[m.key], unit.convert),
      }));
      return { m, unit, series };
    }),
  );
  const isEmpty = (c: (typeof charts)[number]) => extent(c.series, view.from, view.to) === null;
  const empty = $derived(charts.filter(isEmpty));
  const shown = $derived(charts.filter((c) => !empty.includes(c)));

  const hover: Hover = $state({ time: null, chart: null });

  /** The weather, if there's only one station to describe. */
  function describe(time: number) {
    const [only, ...others] = ready;
    if (!only || others.length) return null;
    return only.columns.description[nearestIndex(only.times, time)] ?? null;
  }

  const summary = $derived.by(() => {
    if (!chosen.length) return `${stations.length.toLocaleString()} stations to choose from. Add one to see its data.`;
    if (!ready.length) return loading ? "Loading…" : "";
    const parts = [
      ready.length === 1
        ? `${ready[0]!.id} (${ready[0]!.name})`
        : `${ready.length} of ${stations.length.toLocaleString()} stations`,
      `${count ? count.toLocaleString() : "no"} observations in the last 7 days`,
    ];
    if (count) parts.push(`latest ${formatTime(latest, settings.utc)}`);
    if (loading) parts.push("loading more…");
    return parts.join(" · ");
  });
</script>

<p class="secondary" role="status">{summary}</p>

<div class="filters">
  <Segmented
    label="Range"
    options={RANGES.map(({ value, label }) => ({ value, label }))}
    value={zoomed ? null : range.value}
    onchange={(value) => {
      zoomed = null;
      change({ range: value });
    }}
  />
  <div class="stations">
    <span class="label">Stations</span>
    {#each chosen as id (id)}
      <span class={["chip", { loading: !cache.loaded.has(id) }]} title={byId.get(id)!.name}>
        <span class="key" style:background={colors.get(id)}></span>
        {id}
        <button type="button" aria-label="Remove {id}" onclick={() => choose(chosen.filter((c) => c !== id))}>×</button>
      </span>
    {/each}
    <StationPicker {stations} {chosen} max={MAX_STATIONS} onchange={choose} />
  </div>
  <Segmented
    label="Units"
    options={[
      { value: "metric", label: "Metric" },
      { value: "us", label: "US" },
    ]}
    value={settings.units}
    onchange={(units) => (settings.units = units)}
  />
  <Segmented
    label="Time"
    options={[
      { value: "local", label: "Local" },
      { value: "utc", label: "UTC" },
    ]}
    value={settings.utc ? "utc" : "local"}
    onchange={(zone) => (settings.utc = zone === "utc")}
  />
</div>

<div role="status">
  {#each unknown as id (id)}<p class="secondary">There's no data for {id}.</p>{/each}
  {#if tooMany.length}
    <p class="secondary">{tooMany.join(", ")} left out: only {MAX_STATIONS} stations fit.</p>
  {/if}
  {#each failed as id (id)}
    <p class="error">
      Couldn't load {id}: {cache.errors.get(id)}.
      <button type="button" onclick={() => cache.load(byId.get(id)!)}>Try again</button>
    </p>
  {/each}
</div>

{#if zoomed}
  <p class="zoom">
    <span>{formatTime(zoomed.from, settings.utc)} – {formatTime(zoomed.to, settings.utc)}</span>
    <button type="button" onclick={() => (zoomed = null)}>Reset zoom</button>
  </p>
{/if}

{#if count}
  {#if ready.length > 1}
    <ul class="legend">
      {#each ready as s (s.id)}
        <li><span class="key" style:background={colors.get(s.id)}></span>{s.id} · {s.name}</li>
      {/each}
    </ul>
  {/if}

  <div class="charts">
    {#each shown as { m, unit, series } (m.key)}
      <TimeChart
        title={m.label}
        unit={unit.name}
        {series}
        kind={m.chart!}
        fromZero={"fromZero" in m}
        from={view.from}
        to={view.to}
        utc={settings.utc}
        {hover}
        format={(v) => formatValue(v, { ...unit, convert: (x) => x })}
        {describe}
        onzoom={(from, to) => (zoomed = { from, to })}
        onreset={() => (zoomed = null)}
      />
    {/each}
  </div>
  {#if empty.length}
    <p class="secondary after">No readings in this range for: {empty.map((c) => c.m.label).join(", ")}.</p>
  {/if}

  <h2>Observations</h2>
  <ObservationsTable stations={ready} from={view.from} to={view.to} units={settings.units} utc={settings.utc} />
{/if}

<style>
  .filters {
    position: sticky;
    top: 0;
    z-index: 5;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-2) var(--space-4);
    margin-bottom: var(--space-3);
    padding-block: var(--space-2);
    background: var(--page);
    border-bottom: 1px solid var(--border);
  }

  /* On a phone they'd cover half the screen. */
  @media (max-width: 640px) {
    .filters {
      position: static;
    }
  }

  /* At the bottom of the window, so that it's in reach from every chart and doesn't move them. */
  .zoom {
    position: fixed;
    bottom: var(--space-3);
    left: 50%;
    z-index: 5;
    display: flex;
    align-items: center;
    gap: var(--space-3);
    width: max-content;
    max-width: calc(100vw - 2 * var(--space-3));
    margin: 0;
    padding: var(--space-2) var(--space-3);
    font-size: var(--font-size-small);
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    box-shadow: var(--shadow);
    transform: translateX(-50%);
  }

  .zoom button {
    flex: none;
  }

  .stations {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-2);
  }

  .label,
  .secondary,
  .legend {
    color: var(--text-secondary);
  }

  .label,
  .legend {
    font-size: var(--font-size-small);
  }

  .error {
    color: var(--error);
  }

  .error button {
    color: var(--text);
  }

  .chip {
    display: inline-flex;
    align-items: center;
    gap: var(--space-2);
    padding-left: var(--space-2);
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius);
  }

  .chip.loading {
    opacity: 0.55;
  }

  .chip button {
    color: var(--text-secondary);
    background: none;
    border: 0;
  }

  .key {
    display: inline-block;
    width: 14px;
    height: 2px;
  }

  .legend {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-1) var(--space-3);
    margin: 0 0 var(--space-3);
    padding: 0;
    list-style: none;
  }

  .legend li {
    display: inline-flex;
    align-items: center;
    gap: var(--space-2);
  }

  .charts {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(min(520px, 100%), 1fr));
    gap: var(--space-3);
  }

  .after {
    margin-top: var(--space-2);
  }
</style>
