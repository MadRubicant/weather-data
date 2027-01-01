<!-- A search box that adds and removes stations. It stays open, and keeps the search, to pick several. -->
<script lang="ts">
  import { Combobox } from "bits-ui";
  import type { Station } from "#lib/api.ts";
  import { matchStations } from "#lib/stations.ts";

  interface Props {
    stations: Station[];
    chosen: string[];
    max: number;
    onchange: (chosen: string[]) => void;
  }
  let { stations, chosen, max, onchange }: Props = $props();

  const MAX_OPTIONS = 50;
  let search = $state("");
  let open = $state(false);
  let input = $state<HTMLInputElement | null>(null);

  const full = $derived(chosen.length >= max);
  const matches = $derived(open ? matchStations(stations, search) : []);
  const note = $derived.by(() => {
    if (!matches.length) return "No station matches.";
    if (full) return "Remove a station to add another.";
    const more = matches.length - MAX_OPTIONS;
    return more > 0 ? `${more.toLocaleString()} more. Keep typing to narrow it down.` : "";
  });
</script>

<Combobox.Root type="multiple" bind:open bind:value={() => chosen, onchange}>
  <div class="box">
    <Combobox.Input
      bind:ref={input}
      aria-label="Add a station"
      autocomplete="off"
      spellcheck="false"
      placeholder={full ? `${max} is the most that fit` : "Add a station…"}
      onfocus={() => (open = true)}
      onclick={() => (open = true)}
      oninput={(e) => (search = e.currentTarget.value)}
    >
      <!-- The value is ours, since Bits UI would replace the search with the chosen station. -->
      {#snippet child({ props })}<input {...props} type="text" value={search} />{/snippet}
    </Combobox.Input>
    {#if search}
      <button
        type="button"
        aria-label="Clear search"
        title="Clear search"
        onpointerdown={(e) => e.preventDefault()}
        onclick={() => {
          search = "";
          input?.focus();
        }}>×</button
      >
    {/if}
  </div>
  <Combobox.Portal>
    <Combobox.Content sideOffset={4} align="start" collisionPadding={12}>
      {#snippet child({ wrapperProps, props })}
        <div {...wrapperProps}>
          <div {...props} class="menu">
            <Combobox.Viewport>
              {#snippet child({ props })}
                <div {...props} class="options">
                  {#each matches.slice(0, MAX_OPTIONS) as s (s.station)}
                    <Combobox.Item value={s.station} disabled={full && !chosen.includes(s.station)}>
                      {#snippet child({ props, selected })}
                        <div {...props} class="option">
                          <span class="check">{selected ? "✓" : ""}</span>
                          <span class="id">{s.station}</span>
                          <span class="name">{s.name}</span>
                          <span class="region">{s.region ?? ""}</span>
                        </div>
                      {/snippet}
                    </Combobox.Item>
                  {/each}
                </div>
              {/snippet}
            </Combobox.Viewport>
            {#if note}<p>{note}</p>{/if}
          </div>
        </div>
      {/snippet}
    </Combobox.Content>
  </Combobox.Portal>
</Combobox.Root>

<style>
  .box {
    position: relative;
  }

  input {
    width: 200px;
    padding: var(--space-1) 28px var(--space-1) var(--space-2);
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius);
  }

  input::placeholder {
    color: var(--text-secondary);
    opacity: 1;
  }

  button {
    position: absolute;
    inset: 0 0 0 auto;
    color: var(--text-secondary);
    background: none;
    border: 0;
  }

  .menu {
    z-index: 10; /* above the filters, which stay at the top of the page */
    width: min(380px, calc(100vw - 2 * var(--space-4)));
    font-size: var(--font-size);
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    box-shadow: var(--shadow);
  }

  .options {
    max-height: 300px;
    padding: var(--space-1);
    overflow-y: auto;
  }

  .option {
    display: flex;
    gap: var(--space-2);
    padding: var(--space-1) var(--space-2);
    border-radius: var(--radius);
    cursor: pointer;
  }

  .option[data-highlighted] {
    background: var(--hover);
  }

  .option[data-disabled] {
    opacity: 0.45;
    cursor: default;
  }

  .check {
    flex: none;
    width: 12px;
  }

  .id {
    min-width: 42px;
    font-weight: var(--weight-strong);
  }

  .name {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .name,
  .region,
  p {
    color: var(--text-secondary);
  }

  .region {
    margin-left: auto;
  }

  p {
    margin: 0;
    padding: var(--space-1) var(--space-3) var(--space-2);
    font-size: var(--font-size-small);
  }
</style>
