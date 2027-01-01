// What's measured, and how to show it. The API's units are in the key names.

export type Units = "metric" | "us";

interface Unit {
  name: string;
  /** From the API's unit. */
  convert: (value: number) => number;
  decimals: number;
}

const same = (v: number) => v;
const UNITS = {
  temperature: {
    metric: { name: "°C", convert: same, decimals: 1 },
    us: { name: "°F", convert: (v) => (v * 9) / 5 + 32, decimals: 1 },
  },
  percent: {
    metric: { name: "%", convert: same, decimals: 0 },
    us: { name: "%", convert: same, decimals: 0 },
  },
  speed: {
    metric: { name: "km/h", convert: same, decimals: 0 },
    us: { name: "mph", convert: (v) => v * 0.621371, decimals: 0 },
  },
  pressure: {
    metric: { name: "hPa", convert: (v) => v / 100, decimals: 1 },
    us: { name: "inHg", convert: (v) => v / 3386.389, decimals: 2 },
  },
  distance: {
    metric: { name: "km", convert: (v) => v / 1000, decimals: 1 },
    us: { name: "mi", convert: (v) => v / 1609.344, decimals: 1 },
  },
  rain: {
    metric: { name: "mm", convert: same, decimals: 1 },
    us: { name: "in", convert: (v) => v / 25.4, decimals: 2 },
  },
  angle: {
    metric: { name: "°", convert: same, decimals: 0 },
    us: { name: "°", convert: same, decimals: 0 },
  },
} satisfies Record<string, Record<Units, Unit>>;

interface Measurement {
  key: string;
  label: string;
  kind: keyof typeof UNITS;
  /** Not every measurement makes sense as a line: a direction goes around in a circle. */
  chart: "line" | "bars" | null;
  /** The chart's axis starts at 0. */
  fromZero?: boolean;
}

export const MEASUREMENTS = [
  { key: "temperature_c", label: "Temperature", kind: "temperature", chart: "line" },
  { key: "dewpoint_c", label: "Dew point", kind: "temperature", chart: "line" },
  { key: "relative_humidity", label: "Relative humidity", kind: "percent", chart: "line", fromZero: true },
  { key: "wind_speed_kmh", label: "Wind speed", kind: "speed", chart: "line", fromZero: true },
  { key: "wind_gust_kmh", label: "Wind gust", kind: "speed", chart: "line", fromZero: true },
  { key: "pressure_pa", label: "Pressure", kind: "pressure", chart: "line" },
  { key: "sea_level_pressure_pa", label: "Sea-level pressure", kind: "pressure", chart: "line" },
  { key: "visibility_m", label: "Visibility", kind: "distance", chart: "line", fromZero: true },
  { key: "precip_1h_mm", label: "Precipitation, last hour", kind: "rain", chart: "bars", fromZero: true },
  { key: "precip_3h_mm", label: "Precipitation, last 3 hours", kind: "rain", chart: "bars", fromZero: true },
  { key: "precip_6h_mm", label: "Precipitation, last 6 hours", kind: "rain", chart: "bars", fromZero: true },
  { key: "wind_chill_c", label: "Wind chill", kind: "temperature", chart: "line" },
  { key: "heat_index_c", label: "Heat index", kind: "temperature", chart: "line" },
  { key: "wind_direction_deg", label: "Wind direction", kind: "angle", chart: null },
] as const satisfies Measurement[];

export type MeasurementKey = (typeof MEASUREMENTS)[number]["key"];

export function unitOf(m: { kind: keyof typeof UNITS }, units: Units): Unit {
  return UNITS[m.kind][units];
}

/** For showing to people. */
export function formatValue(value: number | null, unit: Unit): string {
  if (value === null) return "–";
  return unit
    .convert(value)
    .toLocaleString(undefined, { minimumFractionDigits: unit.decimals, maximumFractionDigits: unit.decimals });
}
