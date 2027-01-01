<script lang="ts">
  import { resolve } from "$app/paths";
  import { page } from "$app/state";
</script>

<svelte:head><title>Error · Weather data</title></svelte:head>

{#if page.status === 404}
  <h1>Page not found</h1>
  <p><a href={resolve("/")}>Go to the map</a></p>
{:else}
  <h1>Something went wrong</h1>
  <p>{page.error?.message}</p>
{/if}
