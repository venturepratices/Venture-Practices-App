import { describe, expect, it } from "vitest";

import {
  activeLeadsFilterCount,
  DEFAULT_LEADS_FILTER,
  hasActiveLeadsFilter,
  leadsFilterToSearch,
  parseLeadsFilter,
  rangeDays,
} from "@/lib/sales/leads-filter";
import { leadsQueryToSearch, parseLeadsQuery } from "@/lib/sales/leads-query";

describe("parseLeadsFilter", () => {
  it("defaults to open, every owner and source, all time", () => {
    expect(parseLeadsFilter({})).toEqual(DEFAULT_LEADS_FILTER);
  });

  it("reads every filter", () => {
    expect(parseLeadsFilter({ owner: "u1", status: "converted", source: "Check Availability", range: "7d" })).toEqual({
      owner: "u1",
      status: "converted",
      source: "Check Availability",
      range: "7d",
    });
  });

  it("falls back to defaults on bad values", () => {
    expect(parseLeadsFilter({ status: "OPEN", range: "1y" })).toEqual(DEFAULT_LEADS_FILTER);
    expect(parseLeadsFilter({ status: "bogus", range: "" })).toEqual(DEFAULT_LEADS_FILTER);
    expect(parseLeadsFilter({ owner: "   ", source: "" })).toEqual(DEFAULT_LEADS_FILTER);
    expect(parseLeadsFilter({ owner: "x".repeat(65), source: "y".repeat(101) })).toEqual(DEFAULT_LEADS_FILTER);
  });

  it("takes the first of a repeated param and trims text", () => {
    const filter = parseLeadsFilter({ range: ["30d", "7d"], source: ["  Web  ", "Other"], status: ["all"] });
    expect(filter).toMatchObject({ range: "30d", source: "Web", status: "all" });
  });

  it("accepts every status and range", () => {
    for (const status of ["open", "converted", "archived", "all"]) expect(parseLeadsFilter({ status }).status).toBe(status);
    for (const range of ["all", "today", "7d", "30d", "90d"]) expect(parseLeadsFilter({ range }).range).toBe(range);
  });
});

describe("leadsFilterToSearch", () => {
  it("writes nothing for the defaults", () => {
    expect(leadsFilterToSearch(DEFAULT_LEADS_FILTER)).toBe("");
  });

  it("writes only non-default values, in a fixed order", () => {
    expect(leadsFilterToSearch({ owner: "u1", status: "all", source: "Web", range: "90d" })).toBe(
      "owner=u1&status=all&source=Web&range=90d",
    );
    expect(leadsFilterToSearch({ ...DEFAULT_LEADS_FILTER, range: "today" })).toBe("range=today");
  });

  it("round-trips through the parser, including awkward source text", () => {
    const filter = { owner: "cm1", status: "archived" as const, source: "Ads & Social / FB", range: "30d" as const };
    const search = new URLSearchParams(leadsFilterToSearch(filter));
    expect(parseLeadsFilter(Object.fromEntries(search.entries()))).toEqual(filter);
  });
});

describe("active filter helpers", () => {
  it("counts filters that differ from the default", () => {
    expect(activeLeadsFilterCount(DEFAULT_LEADS_FILTER)).toBe(0);
    expect(hasActiveLeadsFilter(DEFAULT_LEADS_FILTER)).toBe(false);
    expect(activeLeadsFilterCount({ owner: "u1", status: "all", source: null, range: "7d" })).toBe(3);
    expect(hasActiveLeadsFilter({ ...DEFAULT_LEADS_FILTER, source: "Web" })).toBe(true);
  });
});

describe("rangeDays", () => {
  it("maps each preset", () => {
    expect(rangeDays("all")).toBeNull();
    expect(rangeDays("today")).toBe(0);
    expect(rangeDays("7d")).toBe(7);
    expect(rangeDays("30d")).toBe(30);
    expect(rangeDays("90d")).toBe(90);
  });
});

describe("Inbox query integration", () => {
  it("leaves the query unchanged when no filter is set", () => {
    expect(parseLeadsQuery({ scope: "mine", q: "oak" })).toEqual({ scope: "mine", q: "oak", cursor: null });
    expect(parseLeadsQuery({})).not.toHaveProperty("filter");
  });

  it("carries filters through parse and serialize, with scope and search", () => {
    const query = parseLeadsQuery({ scope: "mine", q: "oak", owner: "u1", status: "all", range: "7d" });
    expect(query.filter).toEqual({ owner: "u1", status: "all", source: null, range: "7d" });
    expect(leadsQueryToSearch(query)).toBe("scope=mine&q=oak&owner=u1&status=all&range=7d");
  });
});
