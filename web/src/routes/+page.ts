import { getStations } from "#lib/api.ts";
import type { PageLoad } from "./$types";

// Not awaited, so the page can show that it's loading.
export const load: PageLoad = ({ fetch }) => {
  const stations = getStations(fetch);
  stations.catch(() => {}); // the page shows it
  return { stations };
};
