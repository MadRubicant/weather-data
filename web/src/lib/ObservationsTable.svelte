<script lang="ts">
  import type { Units } from "#lib/measurements.ts";
  import {
    cellText,
    COLUMNS,
    columnUnit,
    tableRows,
    toCsv,
    type ColumnKey,
    type Sort,
    type StationObservations,
  } from "#lib/table.ts";

  interface Props {
    stations: StationObservations[];
    from: number;
    to: number;
    units: Units;
    utc: boolean;
  }
  let { stations, from, to, units, utc }: Props = $props();

  const PAGE = 100;
  let sort = $state<Sort>({ key: "time", descending: true });
  const rows = $derived(tableRows(stations, from, to, sort));
  const pages = $derived(Math.max(1, Math.ceil(rows.length / PAGE)));
  let chosenPage = $state(0);
  const page = $derived(Math.min(chosenPage, pages - 1));
  const first = $derived(page * PAGE);

  function sortBy(key: ColumnKey) {
    const text = key === "station" || key === "description";
    sort = { key, descending: sort.key === key ? !sort.descending : !text };
    chosenPage = 0;
  }

  function download() {
    const url = URL.createObjectURL(new Blob([toCsv(rows, units, utc)], { type: "text/csv" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = `weather-${new Date(from).toISOString().slice(0, 10)}-to-${new Date(to).toISOString().slice(0, 10)}.csv`;
    link.click();
    URL.revokeObjectURL(url);
  }
</script>

<div class="bar">
  <span>
    {rows.length ? (first + 1).toLocaleString() : 0}–{Math.min(rows.length, first + PAGE).toLocaleString()}
    of {rows.length.toLocaleString()} rows
  </span>
  <button type="button" disabled={page === 0} onclick={() => (chosenPage = page - 1)}>Previous</button>
  <button type="button" disabled={page >= pages - 1} onclick={() => (chosenPage = page + 1)}>Next</button>
  <button type="button" disabled={!rows.length} onclick={download}>Download CSV</button>
</div>
<!-- Focusable, so that it can be scrolled sideways with the keyboard. -->
<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
<div class="scroll" role="region" aria-label="Observations" tabindex="0">
  <table>
    <thead>
      <tr>
        {#each COLUMNS as column (column.key)}
          {const sorted = $derived(sort.key === column.key)}
          <th
            class={{ text: !column.measurement }}
            aria-sort={sorted ? (sort.descending ? "descending" : "ascending") : undefined}
          >
            <button type="button" onclick={() => sortBy(column.key)}>
              {column.label}
              <span class="unit">{columnUnit(column, units, utc)}</span>
              {#if sorted}<span aria-hidden="true">{sort.descending ? "▼" : "▲"}</span>{/if}
            </button>
          </th>
        {/each}
      </tr>
    </thead>
    <tbody>
      {#each rows.slice(first, first + PAGE) as row (`${row.station.id} ${row.i}`)}
        <tr>
          {#each COLUMNS as column (column.key)}
            <td class={{ text: !column.measurement }}>{cellText(row, column, units, utc)}</td>
          {/each}
        </tr>
      {/each}
    </tbody>
  </table>
</div>

<style>
  .bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-2);
    margin-bottom: var(--space-2);
    color: var(--text-secondary);
    font-size: var(--font-size-small);
  }

  .bar button {
    color: var(--text);
  }

  .scroll {
    overflow-x: auto;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius);
  }

  table {
    width: 100%;
    font-size: var(--font-size-small);
    border-collapse: collapse;
  }

  th,
  td {
    padding: var(--space-1) var(--space-2);
    text-align: right;
    white-space: nowrap;
    border-bottom: 1px solid var(--grid);
  }

  .text {
    text-align: left;
  }

  td {
    font-variant-numeric: tabular-nums;
  }

  th button {
    padding: 0;
    font-weight: var(--weight-strong);
    background: none;
    border: 0;
  }

  .unit {
    color: var(--text-secondary);
    font-weight: normal;
  }

  tbody tr:hover {
    background: var(--hover);
  }
</style>
