import type { Station } from "./api.ts";

/**
 * Stations matching every word typed. Ids that start with it come first, with or without the K
 * that most US ids start with, then ones in a state that was typed, then the rest by id.
 */
export function matchStations(stations: Station[], text: string): Station[] {
  const query = text.trim().toLowerCase();
  const words = query.split(/\s+/);
  const rank = ({ station, region }: Station) => {
    const id = station.toLowerCase();
    if (id.startsWith(query) || id.slice(1).startsWith(query)) return 0;
    return words.includes(region?.toLowerCase() ?? "") ? 1 : 2;
  };
  return stations
    .filter((s) => {
      const searched = `${s.station} ${s.name} ${s.region ?? ""}`.toLowerCase();
      return words.every((w) => searched.includes(w));
    })
    .sort((a, b) => rank(a) - rank(b) || (a.station < b.station ? -1 : 1));
}

/**
 * Gives each station a color slot, from 0. A station keeps its slot for as long as it's chosen,
 * so its color never changes when others come and go.
 */
export function assignSlots(previous: ReadonlyMap<string, number>, ids: string[]): Map<string, number> {
  const slots = new Map(ids.flatMap((id) => (previous.has(id) ? [[id, previous.get(id)!]] : [])));
  for (const id of ids) {
    if (slots.has(id)) continue;
    const used = new Set(slots.values());
    let slot = 0;
    while (used.has(slot)) slot++;
    slots.set(id, slot);
  }
  return slots;
}
