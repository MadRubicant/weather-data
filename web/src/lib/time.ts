// Showing times, either in the browser's time zone or in UTC. Times are in milliseconds.

export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;

const formats = new Map<string, Intl.DateTimeFormat>();

function format(t: number, utc: boolean, options: Intl.DateTimeFormatOptions) {
  const key = JSON.stringify([options, utc]);
  let f = formats.get(key); // they're slow to make
  if (!f) formats.set(key, (f = new Intl.DateTimeFormat(undefined, { ...options, timeZone: utc ? "UTC" : undefined })));
  return f.format(t);
}

/** Like "Jan 1, 2027, 02:56 PM PST". */
export const formatTime = (t: number, utc: boolean) =>
  format(t, utc, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    timeZoneName: "short",
  });

/** A day at midnight, and otherwise an hour. */
export function formatTick(t: number, utc: boolean) {
  const d = new Date(t);
  const midnight = utc ? t % DAY === 0 : d.getHours() === 0 && d.getMinutes() === 0;
  return midnight
    ? format(t, utc, { month: "short", day: "numeric" })
    : format(t, utc, { hour: "2-digit", minute: "2-digit" });
}

/** Sorts as text, and spreadsheets understand it: 2027-01-01T22:56:00Z, or 2027-01-01 14:56 in local time. */
export function formatSortable(t: number, utc: boolean) {
  const d = new Date(t);
  if (utc) return d.toISOString().replace(".000Z", "Z");
  const two = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
}
