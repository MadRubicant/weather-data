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
    BAR_WIDTH,
    barLayers,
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
    /** A part was selected by dragging over it. */
    onzoom: (from: number, to: number) => void;
    /** It was double-clicked. */
    onreset: () => void;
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
    onreset,
  }: Props = $props();

  // LayerChart remembers what color each style and class has, and doesn't forget them when dark
  // mode is switched. So the lines get another class then.
  const dark = new MediaQuery("prefers-color-scheme: dark");

  const HEIGHT = 190;
  const LEFT = 48;
  const TOP = 8;
  const BOTTOM = 24;
  const MIN_ZOOM = HOUR;
  const MIN_DRAG = 5; // pixels; less is a click
  // The crosshair shows each station's nearest reading, unless it's further away than this.
  const MAX_DISTANCE = 0.75 * HOUR;

  let cardWidth = $state(0);
  // Name the lines at their ends if there are a few. The legend above the charts has them all.
  const nameEnds = $derived(kind === "line" && series.length >= 2 && series.length <= 4);
  const right = $derived(nameEnds ? 52 : 12);
  const width = $derived(Math.max(1, cardWidth - LEFT - right));
  const height = HEIGHT - TOP - BOTTOM;

  const drawn = $derived.by(() => {
    if (kind === "bars") {
      return barLayers(series, from, to, width).map(({ depth, series: i, points }) => {
        const { id, color } = series[i]!;
        return { key: `${id} ${depth}`, color, points, lone: [] };
      });
    }
    return series.map((s) => {
      const points = linePoints(s, from, to, width);
      return { key: s.id, color: s.color, points, lone: lonePoints(points) };
    });
  });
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
      const last = indexAt(s.t, to + 1) - 1;
      return last >= 0 && s.t[last]! >= from ? [{ id: s.id, v: s.v[last]! }] : [];
    });
  });
  /** Nothing if any would overlap. */
  function endLabels(yOf: (v: number) => number) {
    const labels = ends.map(({ id, v }) => ({ id, y: yOf(v) })).sort((a, b) => a.y - b.y);
    return labels.some((l, i) => i > 0 && l.y - labels[i - 1]!.y < 12) ? [] : labels;
  }

  /** Where the crosshair is, if that's in view. */
  const time = $derived(hover.time !== null && hover.time >= from && hover.time <= to ? hover.time : null);
  const readings = $derived.by(() => {
    if (time === null) return [];
    return series.map((s) => {
      const i = nearestIndex(s.t, time, MAX_DISTANCE);
      return { id: s.id, color: s.color, t: s.t[i] ?? 0, v: s.v[i] ?? null };
    });
  });
  const active = $derived(hover.chart === title && time !== null);
  let tooltipWidth = $state(0);
  /** To the right of the crosshair at `x`, or to the left if it doesn't fit, or else wherever it does. */
  function tooltipLeft(x: number) {
    if (x + 12 + tooltipWidth <= cardWidth) return x + 12;
    return Math.max(0, Math.min(x - 12, cardWidth) - tooltipWidth);
  }

  const summary = $derived(
    time === null
      ? "Use the arrow keys to step through times"
      : `${formatTime(time, utc)}: ${readings.map((r) => `${r.id} ${format(r.v)}`).join(", ")} ${unit}`,
  );

  /** The time of the reading nearest `t` of those in view, from any station. */
  function snap(t: number): number | null {
    let best: number | null = null;
    for (const s of series) {
      const first = indexAt(s.t, from);
      const last = indexAt(s.t, to + 1) - 1;
      if (first > last) continue;
      const time = s.t[Math.min(last, Math.max(first, nearestIndex(s.t, t)))]!;
      if (best === null || Math.abs(time - t) < Math.abs(best - t)) best = time;
    }
    return best;
  }

  // The part being selected, as two times in either order. LayerChart can do this as well, but it
  // keeps touches from scrolling the page, and selects everything on a double click.
  let drag = $state<{ start: number; end: number } | null>(null);

  type PlotEvent = PointerEvent & { currentTarget: HTMLElement };

  function timeAt(e: PlotEvent) {
    const x = e.clientX - e.currentTarget.getBoundingClientRect().left - LEFT;
    return from + (Math.min(width, Math.max(0, x)) / width) * (to - from);
  }

  let tapped = false; // or else pointed at with a mouse

  function point(e: PlotEvent) {
    tapped = false;
    hover.time = snap(timeAt(e));
    hover.chart = title;
  }

  // Where a finger touched the chart, until it's clear what it's doing: a tap shows the tooltip,
  // moving sideways selects, and moving up or down is for the browser, which scrolls the page.
  let touch: { x: number; y: number; time: number; moved: boolean } | null = null;
  const TOUCH_SLOP = 6; // pixels; browsers decide to scroll at about 10

  let pressed: number | null = null; // the pointer that did, since a second finger has its own

  function press(e: PlotEvent) {
    if (!e.isPrimary) return cancel();
    if (e.button !== 0 || e.ctrlKey) return;
    pressed = e.pointerId;
    e.currentTarget.setPointerCapture(e.pointerId); // to follow it outside the chart
    const time = timeAt(e);
    if (e.pointerType === "touch") {
      leave();
      touch = { x: e.clientX, y: e.clientY, time, moved: false };
    } else {
      point(e);
      drag = { start: time, end: time };
    }
  }

  function move(e: PlotEvent) {
    if (e.pointerType !== "touch") point(e);
    else if (e.pointerId !== pressed) return;
    else if (touch) {
      const [dx, dy] = [Math.abs(e.clientX - touch.x), Math.abs(e.clientY - touch.y)];
      if (Math.max(dx, dy) < TOUCH_SLOP) return;
      touch.moved = true;
      // Until the browser starts to scroll, and cancels this, it can still turn sideways.
      if (dx <= dy) return;
      drag = { start: touch.time, end: touch.time };
      touch = null;
    }
    if (drag) drag.end = timeAt(e);
  }

  function release(e: PlotEvent) {
    if (e.pointerId !== pressed) return;
    pressed = null;
    if (touch && !touch.moved) {
      point(e);
      tapped = true;
    }
    touch = null;
    if (!drag) return;
    const [a, b] = [Math.min(drag.start, drag.end), Math.max(drag.start, drag.end)];
    drag = null;
    if (b - a < MIN_ZOOM || xOf(b) - xOf(a) < MIN_DRAG) return;
    leave(); // what was pointed at is somewhere else now
    onzoom(a, b);
  }

  /** Keeps the browser from scrolling, or going back a page, while a finger is selecting. */
  function holdTouches(plot: HTMLElement) {
    const hold = (e: TouchEvent) => {
      if (drag && e.cancelable) e.preventDefault();
    };
    // Not `ontouchmove`, which can't prevent anything.
    plot.addEventListener("touchmove", hold, { passive: false });
    return () => plot.removeEventListener("touchmove", hold);
  }

  /** Forgets the press, like when the browser takes over a touch to scroll the page. */
  function cancel() {
    pressed = null;
    touch = null;
    drag = null;
    leave();
  }

  function leave() {
    hover.time = null;
    hover.chart = null;
  }

  function step(e: KeyboardEvent) {
    if (e.key === "Escape") return cancel();
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    if (e.altKey || e.ctrlKey || e.metaKey) return; // the browser's, like going back
    e.preventDefault();
    hover.chart = title;
    if (time === null) {
      hover.time = snap(e.key === "ArrowLeft" ? to : from);
      return;
    }
    let next: number | null = null;
    for (const s of series) {
      const t =
        e.key === "ArrowLeft" ? s.t[indexAt(s.t, time) - 1] : s.t[indexAt(s.t, time + 1)];
      if (t === undefined || t < from || t > to) continue;
      if (next === null || Math.abs(t - time) < Math.abs(next - time)) next = t;
    }
    hover.time = next ?? time;
  }
</script>

<!-- There's no pointer to move away after a tap, so scrolling hides its tooltip. -->
<svelte:window onscroll={() => active && tapped && leave()} />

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
    aria-valuenow={time ?? to}
    aria-valuetext={summary}
    onpointerdown={press}
    onpointermove={move}
    onpointerup={release}
    onpointercancel={cancel}
    ondblclick={onreset}
    {@attach holdTouches}
    onpointerleave={(e) => e.pointerType === "mouse" && leave()}
    onblur={() => hover.chart === title && leave()}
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
              {#each drawn as s (s.key)}
                <Spline
                  data={s.points}
                  class={dark.current ? "dark" : "light"}
                  stroke={s.color}
                  strokeWidth={kind === "bars" ? BAR_WIDTH : 2}
                  fill="none"
                  defined={(p: Point) => p.v !== null}
                />
              {/each}
            </ChartClipPath>
          </Canvas>
          <Svg>
            {#if drag}
              {const x = $derived(xOf(Math.min(drag.start, drag.end)))}
              <rect class="selected" {x} y="0" width={Math.abs(xOf(drag.end) - xOf(drag.start))} {height} />
            {/if}
            {#each drawn as s (s.key)}
              {#each s.lone as p (p.t)}
                {#if p.t >= from && p.t <= to}
                  <circle cx={xOf(p.t)} cy={context.yScale(p.v)} r="3" fill={s.color} />
                {/if}
              {/each}
            {/each}
            {#each endLabels(context.yScale) as label (label.id)}
              <text class="end" x={width + 6} y={label.y + 4}>{label.id}</text>
            {/each}
            {#if time !== null}
              <line class="crosshair" x1={xOf(time)} x2={xOf(time)} y1="0" y2={height} />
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
    {#if active && time !== null}
      <div class="tooltip" bind:offsetWidth={tooltipWidth} style:left="{tooltipLeft(LEFT + xOf(time))}px">
        <div class="secondary">{formatTime(time, utc)}</div>
        {#each readings as r (r.id)}
          <div class="reading-row">
            <span class="key" style:background={r.color}></span>
            <strong>{format(r.v)}{r.v === null ? "" : ` ${unit}`}</strong>
            <span class="secondary">{r.id}</span>
          </div>
        {/each}
        {#if describe?.(time)}<div class="secondary">{describe(time)}</div>{/if}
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
    touch-action: pan-y; /* swiping up and down still scrolls the page */
    -webkit-user-select: none;
    user-select: none;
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

  .selected {
    fill: var(--hover);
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
