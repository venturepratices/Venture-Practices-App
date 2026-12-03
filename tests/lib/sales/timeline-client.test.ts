import { describe, expect, it } from "vitest";
import { applyFilters, groupByDay, isInRecent, monthsFromGroups, splitRecentAndEarlier, teamActorKey, type TimelineFilterState } from "@/lib/sales/timeline-client";
import type { TimelineEventV2 } from "@/lib/sales/timeline-sources";

const NOW = new Date(2026, 9, 21, 12, 0, 0);
const at = (y: number, m: number, d: number, h = 9) => new Date(y, m, d, h).toISOString();

function ev(over: Partial<TimelineEventV2> & { occurredAt: string }): TimelineEventV2 {
  return {
    id: `${over.kind ?? "note"}:${Math.random()}`,
    sourceId: "s",
    kind: "note",
    direction: null,
    actor: { id: "u1", name: "Ann", role: "team" },
    title: "Title",
    preview: "",
    ...over,
  } as TimelineEventV2;
}
const all = (over: Partial<TimelineFilterState> = {}): TimelineFilterState => ({ query: "", kinds: new Set(["all"]), actors: new Set(), ...over });

describe("applyFilters", () => {
  const events = [
    ev({ kind: "call", title: "Called Bob", occurredAt: at(2026, 9, 20) }),
    ev({ kind: "note", title: "Pricing note", preview: "Wants DISCOUNT", occurredAt: at(2026, 9, 20), actor: { id: null, name: "HighLevel", role: "auto" } }),
  ];
  it("treats an empty kinds set as all", () => {
    expect(applyFilters(events, all({ kinds: new Set() }))).toHaveLength(2);
  });
  it("matches title and preview case-insensitively", () => {
    expect(applyFilters(events, all({ query: "called" }))).toHaveLength(1);
    expect(applyFilters(events, all({ query: "discount" }))).toHaveLength(1);
  });
  it("restricts by kind set", () => {
    expect(applyFilters(events, all({ kinds: new Set(["call"]) })).map((e) => e.kind)).toEqual(["call"]);
  });
  it("restricts by actor key with role:name fallback", () => {
    expect(applyFilters(events, all({ actors: new Set(["auto:HighLevel"]) })).map((e) => e.kind)).toEqual(["note"]);
    expect(applyFilters(events, all({ actors: new Set(["u1"]) })).map((e) => e.kind)).toEqual(["call"]);
  });
});

describe("groupByDay", () => {
  const events = [
    ev({ kind: "call", occurredAt: at(2026, 9, 21, 10) }),
    ev({ kind: "note", occurredAt: at(2026, 9, 21, 8) }),
    ev({ kind: "text", occurredAt: at(2026, 9, 20) }),
    ev({ kind: "text", occurredAt: at(2026, 9, 18) }),
  ];
  it("groups same-day events and keeps order", () => {
    const g = groupByDay(events, NOW);
    expect(g).toHaveLength(3);
    expect(g[0].events.map((e) => e.kind)).toEqual(["call", "note"]);
    expect(g[0].countsByKind).toEqual({ call: 1, note: 1 });
  });
  it("sets monthKey from the local date", () => {
    const g = groupByDay([ev({ occurredAt: new Date(2026, 10, 1, 0, 30).toISOString() })], NOW);
    expect(g[0].monthKey).toBe("2026-11");
  });
  it("labels relative days", () => {
    const g = groupByDay(events, NOW);
    expect(g.map((d) => d.relLabel)).toEqual(["Today", "Yesterday", "3 days ago"]);
  });
});

describe("splitRecentAndEarlier", () => {
  it("cuts at 30 days", () => {
    const g = groupByDay([ev({ occurredAt: at(2026, 9, 21) }), ev({ occurredAt: at(2026, 8, 21, 12) }), ev({ occurredAt: at(2026, 8, 20) })], NOW);
    const { recent, earlier } = splitRecentAndEarlier(g, NOW);
    expect(recent).toHaveLength(2);
    expect(earlier).toHaveLength(1);
  });
});

describe("monthsFromGroups", () => {
  it("dedupes and aggregates counts", () => {
    const g = groupByDay([ev({ occurredAt: at(2026, 9, 21) }), ev({ occurredAt: at(2026, 9, 20) }), ev({ occurredAt: at(2026, 8, 5) })], NOW);
    expect(monthsFromGroups(g)).toEqual([
      { key: "2026-10", label: "October 2026", count: 2 },
      { key: "2026-09", label: "September 2026", count: 1 },
    ]);
  });
});

describe("teamActorKey", () => {
  it("falls back to role:name", () => {
    expect(teamActorKey({ actorId: null, name: "HighLevel", role: "auto" })).toBe("auto:HighLevel");
    expect(teamActorKey({ actorId: "u9", name: "X", role: "team" })).toBe("u9");
  });
});

describe("earlier history", () => {
  it("filtered events that are old land in earlier", () => {
    const events = [ev({ kind: "call", occurredAt: at(2026, 9, 21) }), ev({ kind: "call", occurredAt: at(2026, 5, 1) }), ev({ kind: "note", occurredAt: at(2026, 5, 2) })];
    const { recent, earlier } = splitRecentAndEarlier(groupByDay(applyFilters(events, all({ kinds: new Set(["call"]) })), NOW), NOW);
    expect(recent).toHaveLength(1);
    expect(earlier.map((d) => d.monthKey)).toEqual(["2026-06"]);
  });
  it("isInRecent only matches months present in recent", () => {
    const { recent } = splitRecentAndEarlier(groupByDay([ev({ occurredAt: at(2026, 9, 21) }), ev({ occurredAt: at(2026, 5, 1) })], NOW), NOW);
    expect(isInRecent("2026-10", recent)).toBe(true);
    expect(isInRecent("2026-06", recent)).toBe(false);
  });
});
