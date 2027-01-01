<!--
  One measurement over time, with a line or bars for each station.

  This is the only component that uses LayerChart, so that it could be replaced. The readings are
  drawn on a canvas. The crosshair is in an SVG on top, so moving it doesn't redraw them.
-->
<script lang="ts" module>
  export interface Series extends Readings {
    id: string;
    color: string;
  }

  /** Where the crosshair is. Shared by all the charts on a page. */
  export interface Hover {
    time: number | null;
    /** The chart being pointed at, which shows the tooltip. */
    chart: string | null;
  }
</script>

<script lang="ts">
  import "layerchart/core.css"; // first, since it sets which of LayerChart's styles win
  import { scaleTime, scaleUtc } from "d3-scale";
  import { MediaQuery } from "svelte/reactivity";
  import { Axis, Canvas, Chart, ChartClipPath, Spline, Svg } from "layerchart";
  import { formatTick, formatTime, HOUR } from "#lib/time.ts";
  import {
    barPoints,
    extent,
    indexAt,
    linePoints,
    lonePoints,
    nearestIndex,
    type Point,
    type Readings,
  } from "./points.ts";

  interface Props {
    title: string;
    unit: string;
    series: Series[];
    kind: "line" | "bars";
    fromZero?: boolean;
    from: number;
    to: number;
    utc: boolean;
    hover: Hover;
    format: (value: number | null) => string;
    /** More to say in the tooltip about a time. */
    describe?: (time: number) => string | null;
    onzoom: (from: number, to: number) => void;
  }
  let {
    title,
    unit,
    series,
    kind,
    fromZero = false,
    from,
    to,
    utc,
    hover,
    format,
    describe,
    onzoom,
  }: Props = $props();

  // LayerChart remembers what color each style and class has, and doesn't forget them when dark
  // mode is switched. So the lines get another class then.
  const dark = new MediaQuery("prefers-color-scheme: dark");

  const HEIGHT = 190;
  const LEFT = 48;
  const TOP = 8;
  const BOTTOM = 24;
  const MIN_ZOOM = HOUR;
  // The crosshair shows each station's nearest reading, unless it's further away than this.
  const MAX_DISTANCE = 0.75 * HOUR;

  let cardWidth = $state(0);
  // Name the lines at their ends if there are a few. The legend above the charts has them all.
  const nameEnds = $derived(kind === "line" && series.length >= 2 && series.length <= 4);
  const right = $derived(nameEnds ? 52 : 12);
  const width = $derived(Math.max(1, cardWidth - LEFT - right));
  const height = HEIGHT - TOP - BOTTOM;

  const drawn = $derived(
    series.map((s) => {
      const points = (kind === "bars" ? barPoints : linePoints)(s, from, to, width);
      return { ...s, points, lone: kind === "bars" ? [] : lonePoints(points) };
    }),
  );
  const yDomain = $derived.by(() => {
    let [lo, hi] = extent(series, from, to) ?? [0, 1];
    if (fromZero) lo = Math.min(0, lo);
    if (lo === hi) return fromZero ? [lo, hi + 1] : [lo - 1, hi + 1];
    return [lo, hi];
  });
  const scale = $derived(utc ? scaleUtc() : scaleTime());
  const xOf = (t: number) => ((t - from) / (to - from)) * width;

  const ends = $derived.by(() => {
    if (!nameEnds) return [];
    return series.flatMap((s) => {
      for (let i = indexAt(s.t, to + 1) - 1; i >= 0 && s.t[i]! >= from; i--) {
        if (s.v[i] !== null) return [{ id: s.id, v: s.v[i]! }];
      }
      return [];
    });
  });
  /** Nothing if any would overlap. */
  function endLabels(yOf: (v: number) => number) {
    const labels = ends.map(({ id, v }) => ({ id, y: yOf(v) })).sort((a, b) => a.y - b.y);
    return labels.some((l, i) => i > 0 && l.y - labels[i - 1]!.y < 12) ? [] : labels;
  }

  const readings = $derived.by(() => {
    const time = hover.time;
    if (time === null) return [];
    return series.map((s) => {
      const i = nearestIndex(s.t, time, MAX_DISTANCE);
      return { id: s.id, color: s.color, t: s.t[i] ?? 0, v: s.v[i] ?? null };
    });
  });
  const active = $derived(hover.chart === title && hover.time !== null);
  let tooltipWidth = $state(0);
  /** To the right of the crosshair at `x`, or to the left if it doesn't fit, or else wherever it does. */
  function tooltipLeft(x: number) {
    if (x + 12 + tooltipWidth <= cardWidth) return x + 12;
    return Math.max(0, Math.min(x - 12, cardWidth) - tooltipWidth);
  }

  const summary = $derived(
    hover.time === null
      ? "Use the arrow keys to step through times"
      : `${formatTime(hover.time, utc)}: ${readings.map((r) => `${r.id} ${format(r.v)}`).join(", ")} ${unit}`,
  );

  /** The observation time nearest `t`, from any station. */
  function snap(t: number): number | null {
    let best: number | null = null;
    for (const s of series) {
      const time = s.t[nearestIndex(s.t, t)];
      if (time === undefined || time < from || time > to) continue;
      if (best === null || Math.abs(time - t) < Math.abs(best - t)) best = time;
    }
    return best;
  }

  function point(e: PointerEvent & { currentTarget: HTMLElement }) {
    const x = e.clientX - e.currentTarget.getBoundingClientRect().left - LEFT;
    hover.time = snap(from + (Math.min(width, Math.max(0, x)) / width) * (to - from));
    hover.chart = title;
  }

  function leave() {
    hover.time = null;
    hover.chart = null;
  }

  function step(e: KeyboardEvent) {
    if (e.key === "Escape") return leave();
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    hover.chart = title;
    if (hover.time === null) {
      hover.time = snap(e.key === "ArrowLeft" ? to : from);
      return;
    }
    let next: number | null = null;
    for (const s of series) {
      const t =
        e.key === "ArrowLeft" ? s.t[indexAt(s.t, hover.time) - 1] : s.t[indexAt(s.t, hover.time + 1)];
      if (t === undefined || t < from || t > to) continue;
      if (next === null || Math.abs(t - hover.time) < Math.abs(next - hover.time)) next = t;
    }
    hover.time = next ?? hover.time;
  }

  function zoom(selected: [unknown, unknown]) {
    const [a, b] = selected.map(Number) as [number, number];
    if (b - a >= MIN_ZOOM) onzoom(a, b);
  }
</script>

<section>
  <h3>{title} <span class="unit">{unit}</span></h3>
  <div
    class="plot"
    style:height="{HEIGHT}px"
    bind:clientWidth={cardWidth}
    role="slider"
    tabindex="0"
    aria-label="{title} chart"
    aria-valuemin={from}
    aria-valuemax={to}
    aria-valuenow={hover.time ?? to}
    aria-valuetext={summary}
    onpointerdowncapture={point}
    onpointermove={point}
    onpointerleave={(e) => e.pointerType === "mouse" && leave()}
    onblur={leave}
    onkeydown={step}
  >
    {#if cardWidth > 0}
      <Chart
        data={[]}
        x="t"
        y="v"
        xScale={scale}
        xDomain={[new Date(from), new Date(to)]}
        {yDomain}
        yNice={4}
        padding={{ left: LEFT, right, top: TOP, bottom: BOTTOM }}
        brush={{
          axis: "x",
          zoomOnBrush: false,
          onBrushEnd: ({ brush }) => {
            if (brush.x[0] != null && brush.x[1] != null) zoom([brush.x[0], brush.x[1]]);
            brush.reset();
          },
        }}
      >
        {#snippet children({ context })}
          <Svg>
            <Axis placement="left" grid ticks={4} format={(v: number) => v.toLocaleString()} />
            <Axis
              placement="bottom"
              rule
              ticks={Math.max(2, Math.floor(width / 80))}
              format={(d: Date) => formatTick(+d, utc)}
            />
          </Svg>
          <Canvas>
            <ChartClipPath>
              <!-- Without a fill, they're filled with black in dev: LayerChart only has the style
                that prevents it in its SVG component, which isn't loaded then. -->
              {#each drawn as s (s.id)}
                <Spline
                  data={s.points}
                  class={dark.current ? "dark" : "light"}
                  stroke={s.color}
                  strokeWidth={2}
                  fill="none"
                  defined={(p: Point) => p.v !== null}
                />
              {/each}
            </ChartClipPath>
          </Canvas>
          <Svg>
            {#each drawn as s (s.id)}
              {#each s.lone as p (p.t)}
                {#if p.t >= from && p.t <= to}
                  <circle cx={xOf(p.t)} cy={context.yScale(p.v)} r="3" fill={s.color} />
                {/if}
              {/each}
            {/each}
            {#each endLabels(context.yScale) as label (label.id)}
              <text class="end" x={width + 6} y={label.y + 4}>{label.id}</text>
            {/each}
            {#if hover.time !== null}
              <line class="crosshair" x1={xOf(hover.time)} x2={xOf(hover.time)} y1="0" y2={height} />
              {#each readings as r (r.id)}
                {#if r.v !== null && r.t >= from && r.t <= to}
                  <circle class="reading" cx={xOf(r.t)} cy={context.yScale(r.v)} r="4" fill={r.color} />
                {/if}
              {/each}
            {/if}
          </Svg>
        {/snippet}
      </Chart>
    {/if}
    {#if active && hover.time !== null}
      <div class="tooltip" bind:offsetWidth={tooltipWidth} style:left="{tooltipLeft(LEFT + xOf(hover.time))}px">
        <div class="secondary">{formatTime(hover.time, utc)}</div>
        {#each readings as r (r.id)}
          <div class="reading-row">
            <span class="key" style:background={r.color}></span>
            <strong>{format(r.v)}{r.v === null ? "" : ` ${unit}`}</strong>
            <span class="secondary">{r.id}</span>
          </div>
        {/each}
        {#if describe?.(hover.time)}<div class="secondary">{describe(hover.time)}</div>{/if}
      </div>
    {/if}
  </div>
</section>

<style>
  section {
    min-width: 0;
    padding: var(--space-3);
    padding-bottom: var(--space-1);
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius);
  }

  .unit {
    color: var(--text-secondary);
    font-weight: normal;
  }

  .plot {
    position: relative;
    /* Names that LayerChart uses */
    --color-surface-content: var(--text-secondary);
    --color-surface-100: var(--surface);
  }

  .plot :global(:is(.lc-axis-tick-label, .end)) {
    fill: var(--text-secondary);
    font-size: 11px;
    font-weight: normal;
    font-variant-numeric: tabular-nums;
  }

  .plot :global(.lc-axis-grid) {
    stroke: var(--grid);
  }

  .plot :global(:is(.lc-axis-rule, .lc-axis-tick)) {
    stroke: var(--axis);
  }

  .crosshair {
    stroke: var(--text-secondary);
  }

  .reading {
    stroke: var(--surface);
    stroke-width: 2;
  }

  .tooltip {
    position: absolute;
    top: 0;
    z-index: 3;
    padding: var(--space-2);
    font-size: var(--font-size-small);
    white-space: nowrap;
    pointer-events: none;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    box-shadow: var(--shadow);
  }

  .reading-row {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    font-variant-numeric: tabular-nums;
  }

  .key {
    width: 14px;
    height: 2px;
  }

  .secondary {
    color: var(--text-secondary);
  }
</style>
