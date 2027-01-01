<script lang="ts">
  import ChartsPage from "./ChartsPage.svelte";
  import type { PageProps } from "./$types";

  let { data }: PageProps = $props();
</script>

<svelte:head><title>Charts · Weather data</title></svelte:head>

<h1>Charts</h1>
{#await data.stations}
  <p class="note">Loading…</p>
{:then stations}
  {#if stations.length}
    <ChartsPage {stations} />
  {:else}
    <p class="note">There are no stations yet.</p>
  {/if}
{:catch error}
  <p class="error" role="alert">Couldn't load the stations: {error.message}. Reload to try again.</p>
{/await}

<style>
  .note {
    color: var(--text-secondary);
  }

  .error {
    color: var(--error);
  }
</style>
