// What the reader prefers, remembered in their browser.

import { browser } from "$app/env";
import type { Units } from "./measurements.ts";

const KEY = "weather-settings";

function saved(): { units?: unknown; utc?: unknown } {
  try {
    return (browser && JSON.parse(localStorage.getItem(KEY) ?? "{}")) || {};
  } catch {
    return {}; // storage is blocked, or has something else in it
  }
}

class Settings {
  #units = $state<Units>("metric");
  #utc = $state(false);

  constructor() {
    const { units, utc } = saved();
    if (units === "us") this.#units = units;
    this.#utc = utc === true;
  }

  get units() {
    return this.#units;
  }
  set units(units) {
    this.#units = units;
    this.#save();
  }

  /** Show times in UTC, and not the browser's time zone. */
  get utc() {
    return this.#utc;
  }
  set utc(utc) {
    this.#utc = utc;
    this.#save();
  }

  #save() {
    try {
      localStorage.setItem(KEY, JSON.stringify({ units: this.#units, utc: this.#utc }));
    } catch {
      // It still applies until the page is closed.
    }
  }
}

export const settings = new Settings();
