<script lang="ts">
  import type { PageProps } from "./$types";

  let { data }: PageProps = $props();
</script>

<svelte:head><title>Map · Weather data</title></svelte:head>

<h1>Map</h1>
{#await data.stations}
  <p class="note">Loading…</p>
{:then stations}
  <p class="note">
    The map goes here. There are {stations.length.toLocaleString()} stations to show on it,
    {stations.filter((s) => s.last_observed_at).length.toLocaleString()} of them with data.
  </p>
{:catch error}
  <p class="error" role="alert">Couldn't load the stations: {error.message}</p>
{/await}

<style>
  .note {
    color: var(--text-secondary);
  }

  .error {
    color: var(--error);
  }
</style>
