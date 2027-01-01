import { SvelteMap, SvelteSet } from "svelte/reactivity";
import { getObservations } from "./api.ts";
import type { StationObservations } from "./table.ts";

/** Loads stations' observations for one range of time, and keeps them. */
export class ObservationCache {
  readonly loaded = new SvelteMap<string, StationObservations>();
  /** What went wrong, by station. */
  readonly errors = new SvelteMap<string, string>();
  #loading = new SvelteSet<string>();
  #from: Date;
  #to: Date;

  constructor(from: number, to: number) {
    this.#from = new Date(from);
    this.#to = new Date(to);
  }

  /** Loads a station, unless it has been already. Call it again after an error to retry. */
  async load({ station: id, name }: { station: string; name: string }) {
    if (this.loaded.has(id) || this.#loading.has(id)) return;
    this.#loading.add(id);
    this.errors.delete(id);
    try {
      const { columns } = await getObservations(fetch, id, this.#from, this.#to);
      this.loaded.set(id, { id, name, times: columns.observed_at.map((t) => Date.parse(t)), columns });
    } catch (e) {
      this.errors.set(id, e instanceof Error ? e.message : String(e));
    } finally {
      this.#loading.delete(id);
    }
  }
}
