<script lang="ts">
  import "../theme.css";
  import "../base.css";
  import { resolve } from "$app/paths";
  import { page } from "$app/state";
  import type { LayoutProps } from "./$types";

  let { children }: LayoutProps = $props();

  const links = [
    { href: resolve("/"), label: "Map" },
    { href: resolve("/charts"), label: "Charts" },
  ];
  const withoutSlash = (path: string) => path.replace(/\/$/, "");
  const isCurrent = (href: string) => withoutSlash(page.url.pathname) === withoutSlash(href);
</script>

<header>
  <nav aria-label="Main">
    <span class="site">Weather data</span>
    {#each links as { href, label } (href)}
      <a {href} aria-current={isCurrent(href) ? "page" : undefined}>{label}</a>
    {/each}
  </nav>
</header>
<main>
  {@render children()}
</main>

<style>
  header {
    background: var(--surface);
    border-bottom: 1px solid var(--border);
  }

  nav,
  main {
    max-width: var(--page-width);
    margin: 0 auto;
    padding-inline: var(--space-4);
  }

  nav {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-1);
    padding-block: var(--space-2);
  }

  main {
    padding-block: var(--space-4) var(--space-5);
  }

  .site {
    margin-right: var(--space-3);
    font-weight: var(--weight-strong);
  }

  a {
    padding: var(--space-1) var(--space-2);
    border-radius: var(--radius);
    color: var(--text-secondary);
    text-decoration: none;
  }

  a:hover {
    background: var(--hover);
  }

  a[aria-current] {
    color: var(--text);
    font-weight: var(--weight-strong);
  }
</style>
