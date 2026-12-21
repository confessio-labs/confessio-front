import { cache } from "react";
import { components } from "./types";

const API_URL = "https://confessio.fr/front/api";

// Overridable on non-prod hosts (e.g. a test domain) via NEXT_PUBLIC_SITE_URL.
export const SITE_URL =
  process.env.NEXT_PUBLIC_SITE_URL ?? "https://confessio.fr";

// The welcome page lives at /home until it takes over / from the map.
export const HOME_PATH = "/home";

export const MOBILE_BREAKPOINT = 768;

// Anchoring "today" here rather than to the runtime keeps SSR (prod server runs
// UTC) identical to hydration (French visitors run Paris); a bare `new Date()`
// diverges across the day boundary and causes hydration mismatches.
export const APP_TIME_ZONE = "Europe/Paris";

// "YYYY-MM-DD" for today in APP_TIME_ZONE — same instant, same zone on both
// sides, so server and client agree.
export const appTodayKey = (): string =>
  new Date().toLocaleDateString("en-CA", { timeZone: APP_TIME_ZONE });

// "YYYY-MM-DD" from a Date's local fields. Deterministic only for dates built
// from explicit fields (e.g. `new Date(y, m, d)`), not from parsed instants.
export const localDateKey = (d: Date): string =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(
    d.getDate(),
  ).padStart(2, "0")}`;

export type Bounds = {
  south: number;
  north: number;
  east: number;
  west: number;
};

export const fetchApi = async (url: string, options: RequestInit = {}) => {
  const response = await fetch(`${API_URL}${url}`, options);
  // fetch() only rejects on network failure, not on HTTP error status, so a
  // 4xx/5xx would otherwise resolve with the error body parsed as if it were a
  // success payload. Surface it as a thrown error instead.
  if (!response.ok) {
    throw new Error(`API request to ${url} failed (${response.status})`);
  }
  return response.json();
};

// Autocomplete results bundled with the request that produced them. Clicking a
// result reports a "hit" carrying that exact (query, map center) tuple: the
// query key omits the center, and `placeholderData` keeps the previous items on
// screen while a newer query is in flight, so neither can be re-read at click
// time without drifting from the list the user actually saw.
export type AutocompleteResults = {
  query: string;
  latitude: number | null;
  longitude: number | null;
  items: components["schemas"]["AutocompleteItem"][];
};

export type AggregatedSearchResults = {
  aggregations: components["schemas"]["SearchResultOut"]["aggregations"];
  churches: (components["schemas"]["SearchResultOut"]["churches"][number] & {
    eventsByDay?: Record<string, components["schemas"]["EventOut"][]>;
  })[];
};

// Builds a partial ChurchDetails from a search-result summary so the church
// card can render instantly (name, address, day tabs, event times) before the
// full record arrives. Fields the summary lacks (website reports, schedule
// explanations, source parsings) are left empty; ChurchCard optional-chains
// all of them, so they simply appear once the real fetch resolves. The
// `schedules` key must be present so ChurchCard's `"schedules" in church`
// guard treats this as valid initialData.
export const summaryToCard = (
  church: AggregatedSearchResults["churches"][number],
): components["schemas"]["ChurchDetails"] => ({
  uuid: church.uuid,
  name: church.name,
  latitude: church.latitude,
  longitude: church.longitude,
  address: church.address,
  zipcode: church.zipcode,
  city: church.city,
  events: church.events,
  website: null as unknown as components["schemas"]["WebsiteOut"],
  schedules: [],
  parsings: [],
});

export const computeEventsByDay = (
  events: components["schemas"]["EventOut"][],
): Record<string, components["schemas"]["EventOut"][]> => {
  const today = new Date();
  const sorted = [...events].sort(
    (a, b) => new Date(a.start).getTime() - new Date(b.start).getTime(),
  );

  const eventsByDay: Record<string, components["schemas"]["EventOut"][]> = {};
  for (const event of sorted) {
    const end = event.end ? new Date(event.end) : new Date(event.start);
    if (end < today) continue;
    const dayKey = new Date(event.start).toDateString();
    if (!eventsByDay[dayKey]) eventsByDay[dayKey] = [];
    eventsByDay[dayKey].push(event);
  }
  return eventsByDay;
};

// Ordered by priority — the first matching period names the warning reason.
const HOLIDAY_WARN_PERIODS: {
  period: components["schemas"]["PeriodEnum"];
  label: string;
}[] = [
  { period: "holy_week", label: "pendant la Semaine sainte" },
  { period: "advent", label: "pendant l'Avent" },
  { period: "lent", label: "pendant le Carême" },
  { period: "summer", label: "pendant l'été" },
  { period: "school_holidays", label: "pendant les vacances scolaires" },
];

export const getHolidayWarningReason = (
  periods: components["schemas"]["PeriodEnum"][] | undefined,
): string | null => {
  const active = periods ?? [];
  return (
    HOLIDAY_WARN_PERIODS.find((p) => active.includes(p.period))?.label ?? null
  );
};

// Also caps the number of groups before the backend falls back to dioceses.
// Chosen with bench/aggregation-limit; see its REPORT.md.
const SEARCH_LIMIT = 150;

export const fetchChurchesWithWebsites = async ({
  min_lat,
  min_lng,
  max_lat,
  max_lng,
  date_filter,
  signal,
}: {
  min_lat: number;
  min_lng: number;
  max_lat: number;
  max_lng: number;
  date_filter?: string;
  signal?: AbortSignal;
}): Promise<AggregatedSearchResults> => {
  const searchParams = new URLSearchParams({
    min_lat: min_lat.toString(),
    min_lng: min_lng.toString(),
    max_lat: max_lat.toString(),
    max_lng: max_lng.toString(),
    limit: SEARCH_LIMIT.toString(),
  });

  if (date_filter) {
    searchParams.append("date_filter", date_filter);
  }

  const response: components["schemas"]["SearchResultOut"] = await fetchApi(
    `/search?${searchParams.toString()}`,
    { signal },
  );
  const churches = response.churches.map((church) => ({
    ...church,
    eventsByDay: computeEventsByDay(church.events),
  }));
  return {
    churches,
    aggregations: response.aggregations,
  };
};

/**
 * Removes the "Église " at the beginning of the name, for readability
 */
export const cleanupChurchName = (churchName: string) =>
  churchName.replace("Église ", "");

export const getFrenchTimeString = (dateString: string) => {
  const date = new Date(dateString);
  return date.toTimeString().split(":00 ")[0]?.replace(":", "h");
};

/**
 * Label shown on a church map pin for its next confession.
 * - With an active date filter: the time (e.g. "10h30").
 * - Otherwise, based on how many calendar days away it is (local time):
 *   - today: the time
 *   - tomorrow: "Demain"
 *   - 2–6 days: the French weekday + day (e.g. "Sam. 15")
 *   - 7+ days: the date as DD/MM (e.g. "02/09")
 * Returns null when there is no upcoming confession.
 */
export const getChurchMarkerLabel = (
  startDateString: string | undefined,
  dateFilterActive: boolean,
): string | null => {
  if (!startDateString) return null;

  const eventDate = new Date(startDateString);
  if (isNaN(eventDate.getTime())) return null;

  if (dateFilterActive) return getFrenchTimeString(startDateString) ?? null;

  const startOfDay = (d: Date) =>
    new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const daysAway = Math.round(
    (startOfDay(eventDate) - startOfDay(new Date())) / 86_400_000,
  );

  if (daysAway <= 0) return getFrenchTimeString(startDateString) ?? null;
  if (daysAway === 1) return "Demain";
  if (daysAway <= 6) {
    const label = eventDate.toLocaleDateString("fr-FR", {
      weekday: "short",
      day: "numeric",
    });
    return label.charAt(0).toUpperCase() + label.slice(1);
  }
  const dd = String(eventDate.getDate()).padStart(2, "0");
  const mm = String(eventDate.getMonth() + 1).padStart(2, "0");
  return `${dd}/${mm}`;
};

/**
 * Creates a nice string to better describe confession times
 */
export const getConfessionTimeString = ({
  start,
  end,
}: {
  start: string;
  end: string | null;
}) =>
  end === null
    ? `à ${getFrenchTimeString(start)}`
    : `de ${getFrenchTimeString(start)} à ${getFrenchTimeString(end)}`;

export const fetchDioceses = cache(
  async (): Promise<components["schemas"]["DioceseOut"][]> => {
    return fetchApi("/dioceses", { cache: "force-cache" });
  },
);

export const fetchDioceseBySlug = cache(
  async (
    slug: string,
  ): Promise<components["schemas"]["DioceseOut"] | null> => {
    const dioceses = await fetchDioceses();
    return dioceses.find((d) => d.slug === slug) ?? null;
  },
);

export const dioceseToBounds = (
  diocese: components["schemas"]["DioceseOut"],
): Bounds => ({
  south: diocese.min_latitude,
  north: diocese.max_latitude,
  west: diocese.min_longitude,
  east: diocese.max_longitude,
});

// Date-filtered on purpose: an unfiltered search over a whole diocese comes
// back as location aggregations rather than individual churches.
export const fetchDioceseTodaySnapshot = cache(
  (diocese: components["schemas"]["DioceseOut"]) => {
    const bounds = dioceseToBounds(diocese);
    return fetchChurchesWithWebsites({
      min_lat: bounds.south,
      max_lat: bounds.north,
      min_lng: bounds.west,
      max_lng: bounds.east,
      date_filter: appTodayKey(),
    });
  },
);

// Diocese names come from the API as "Diocèse de Paris", "Diocèse d'Agen"…
export const inDioceseLabel = (
  diocese: components["schemas"]["DioceseOut"],
): string =>
  `dans le ${diocese.name.charAt(0).toLowerCase()}${diocese.name.slice(1)}`;

export const boundsToString = (bounds: Bounds): string =>
  `${bounds.south.toFixed(6)},${bounds.west.toFixed(6)},${bounds.north.toFixed(6)},${bounds.east.toFixed(6)}`;

export const parseBoundsParam = (boundsParam: string | null): Bounds | null => {
  if (!boundsParam) return null;

  const [south, west, north, east] = boundsParam.split(",").map(Number);
  if (
    south === undefined ||
    north === undefined ||
    east === undefined ||
    west === undefined
  )
    return null;

  return { south, west, north, east };
};
