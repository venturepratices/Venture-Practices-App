// The Marketing Inbox filters read from its URL: owner, status, source and a
// created-date range. No prisma and no server imports, so the server page, the
// filter bar and the "Show more" fetch share one parser and one serializer.
// Anything missing or invalid falls back to its default, so a hand-edited or
// stale link never fails.

export const LEAD_STATUS_FILTERS = ["open", "converted", "archived", "all"] as const;
export const LEAD_RANGES = ["all", "today", "7d", "30d", "90d"] as const;

const ID_MAX = 64;
const SOURCE_MAX = 100;

export type LeadsFilter = {
  /** A team member id, or null for every owner. */
  owner: string | null;
  /** "open" is what the Inbox always showed; "all" lists every status. */
  status: (typeof LEAD_STATUS_FILTERS)[number];
  /** An exact `SalesLead.source`, or null for every source. */
  source: string | null;
  /** Leads created within this window. */
  range: (typeof LEAD_RANGES)[number];
};

export const DEFAULT_LEADS_FILTER: LeadsFilter = { owner: null, status: "open", source: null, range: "all" };

type RawParams = Record<string, string | string[] | undefined>;

function first(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/** A trimmed value of 1 to `max` characters, else null. */
function text(value: string | string[] | undefined, max: number): string | null {
  const trimmed = (first(value) ?? "").trim();
  return trimmed.length >= 1 && trimmed.length <= max ? trimmed : null;
}

/** Reads the filters from URL params; anything invalid becomes its default. */
export function parseLeadsFilter(params: RawParams): LeadsFilter {
  const status = first(params.status);
  const range = first(params.range);
  return {
    owner: text(params.owner, ID_MAX),
    status: LEAD_STATUS_FILTERS.find((candidate) => candidate === status) ?? DEFAULT_LEADS_FILTER.status,
    source: text(params.source, SOURCE_MAX),
    range: LEAD_RANGES.find((candidate) => candidate === range) ?? DEFAULT_LEADS_FILTER.range,
  };
}

/** How many filters differ from their default. */
export function activeLeadsFilterCount(filter: LeadsFilter): number {
  return [
    filter.owner !== null,
    filter.status !== DEFAULT_LEADS_FILTER.status,
    filter.source !== null,
    filter.range !== DEFAULT_LEADS_FILTER.range,
  ].filter(Boolean).length;
}

/** True when any filter differs from its default. */
export function hasActiveLeadsFilter(filter: LeadsFilter): boolean {
  return activeLeadsFilterCount(filter) > 0;
}

/** Writes only the values that differ from the defaults, in the order owner, status, source, range. */
export function writeLeadsFilter(filter: LeadsFilter, search: URLSearchParams): void {
  if (filter.owner) search.set("owner", filter.owner);
  if (filter.status !== DEFAULT_LEADS_FILTER.status) search.set("status", filter.status);
  if (filter.source) search.set("source", filter.source);
  if (filter.range !== DEFAULT_LEADS_FILTER.range) search.set("range", filter.range);
}

/** The filters as a query string (no leading "?"). */
export function leadsFilterToSearch(filter: LeadsFilter): string {
  const search = new URLSearchParams();
  writeLeadsFilter(filter, search);
  return search.toString();
}

/** Whole days a range reaches back, 0 for "today" (the caller starts at midnight), null for "all". */
export function rangeDays(range: LeadsFilter["range"]): number | null {
  switch (range) {
    case "today":
      return 0;
    case "7d":
      return 7;
    case "30d":
      return 30;
    case "90d":
      return 90;
    case "all":
      return null;
  }
}
