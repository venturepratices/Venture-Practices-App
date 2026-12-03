import { describe, expect, test } from "vitest";
import { computeSnapshot, type DealFacts } from "@/lib/sales/timeline-snapshot";
import type { TimelineEventKind, TimelineEventV2 } from "@/lib/sales/timeline-sources";

const NOW = new Date("2026-12-02T12:00:00Z");

let seq = 0;
function ev(kind: TimelineEventKind, occurredAt: string, direction: "in" | "out" | null = null): TimelineEventV2 {
  seq += 1;
  return {
    id: `${kind}:${seq}`,
    sourceId: String(seq),
    kind,
    occurredAt,
    direction,
    actor: { id: null, name: "x", role: "team" },
    title: "",
    preview: "",
    source: "activity",
    raw: {},
  };
}

const WON: DealFacts = { valueCents: 2850000, status: "WON", wonAt: new Date("2026-11-07T14:14:00Z") };

describe("computeSnapshot", () => {
  test("dealValue reads from deal.valueCents formatted compactly", () => {
    expect(computeSnapshot([], WON, NOW).dealValue).toEqual({ amountLabel: "$28.5k", status: "Closed Won Nov 7" });
  });

  test("dealValue is null with no deal and 'In pipeline' when open", () => {
    expect(computeSnapshot([], null, NOW).dealValue).toBeNull();
    expect(computeSnapshot([], { valueCents: 500000, status: "OPEN", wonAt: null }, NOW).dealValue?.status).toBe("In pipeline");
  });

  test("totalTouches counts events excluding kind 'stage'", () => {
    const events = [ev("text", "2026-11-01T12:00:00Z", "out"), ev("stage", "2026-11-02T12:00:00Z"), ev("call", "2026-11-03T12:00:00Z", "out")];
    expect(computeSnapshot(events, null, NOW).totalTouches.count).toBe(2);
  });

  test("responseRate counts outbound outreach and inbound replies within 72h", () => {
    const events = [
      ev("text", "2026-11-01T10:00:00Z", "out"),
      ev("text", "2026-11-01T12:00:00Z", "in"),
      ev("email", "2026-11-10T10:00:00Z", "out"),
      ev("email", "2026-11-20T10:00:00Z", "in"),
      ev("call", "2026-11-25T10:00:00Z", "out"),
      ev("note", "2026-11-25T11:00:00Z", "in"),
    ];
    expect(computeSnapshot(events, null, NOW).responseRate).toEqual({ percent: 33, detail: "1 of 3 outreach" });
  });

  test("avgReply uses the mean reply gap, fastest uses the min", () => {
    const events = [
      ev("text", "2026-11-01T10:00:00Z", "out"),
      ev("text", "2026-11-01T11:00:00Z", "in"),
      ev("text", "2026-11-05T10:00:00Z", "out"),
      ev("text", "2026-11-05T15:00:00Z", "in"),
    ];
    expect(computeSnapshot(events, null, NOW).avgReply).toEqual({ label: "3h 0m", fastestLabel: "Fastest 1h 0m" });
  });

  test("journeyDays is between first 'ad' event and won date, or null when either is missing", () => {
    const ad = ev("ad", "2026-10-18T14:14:00Z");
    expect(computeSnapshot([ad], WON, NOW).journeyDays).toEqual({ count: 20, detail: "Ad to signed contract" });
    expect(computeSnapshot([], WON, NOW).journeyDays).toBeNull();
    expect(computeSnapshot([ad], { ...WON, status: "OPEN", wonAt: null }, NOW).journeyDays).toBeNull();
  });

  test("spanLabel reads 'Across X days' from first event to now", () => {
    const events = [ev("text", "2026-10-15T12:00:00Z", "out")];
    expect(computeSnapshot(events, null, NOW).totalTouches.spanLabel).toBe("Across 48 days");
  });

  test("no outreach gives zero rate and empty reply labels", () => {
    const snap = computeSnapshot([], null, NOW);
    expect(snap.totalTouches).toEqual({ count: 0, spanLabel: "No touches yet" });
    expect(snap.responseRate).toEqual({ percent: 0, detail: "No outreach yet" });
    expect(snap.avgReply).toEqual({ label: "No replies yet", fastestLabel: "" });
  });
});
