import { describe, expect, test } from "vitest";
import { buildJourney } from "@/lib/sales/timeline-journey";
import type { DealFacts } from "@/lib/sales/timeline-snapshot";
import type { TimelineEventKind, TimelineEventV2 } from "@/lib/sales/timeline-sources";

const NOW = new Date("2026-12-02T12:00:00Z");

let seq = 0;
function ev(
  kind: TimelineEventKind,
  occurredAt: string,
  direction: "in" | "out" | null = null,
  title = "",
): TimelineEventV2 {
  seq += 1;
  return {
    id: `${kind}:${seq}`,
    sourceId: String(seq),
    kind,
    occurredAt,
    direction,
    actor: { id: null, name: "x", role: "team" },
    title,
    preview: "",
    source: "activity",
    raw: {},
  };
}

const OPEN: DealFacts = { valueCents: 100000, status: "OPEN", wonAt: null };
const WON: DealFacts = { valueCents: 100000, status: "WON", wonAt: new Date("2026-11-07T14:14:00Z") };
const LOST: DealFacts = { valueCents: 100000, status: "LOST", wonAt: null };

// Newest first, like the aggregator returns.
const WON_EVENTS = [
  ev("email", "2026-11-01T15:00:00Z", "out", "Your proposal"),
  ev("call", "2026-10-25T15:00:00Z", "in"),
  ev("form", "2026-10-16T15:00:00Z", "in"),
  ev("ad", "2026-10-15T15:00:00Z", null),
];

describe("buildJourney", () => {
  test("steps are done when a matching event exists", () => {
    const j = buildJourney(WON_EVENTS, WON, NOW);
    expect(j.steps.map((s) => [s.key, s.state])).toEqual([
      ["ad", "done"],
      ["form", "done"],
      ["walkthrough", "done"],
      ["proposal", "done"],
      ["won", "done"],
      ["review", "upcoming"],
    ]);
  });

  test("active step is the first step with no matching event", () => {
    const j = buildJourney(WON_EVENTS.slice(2), OPEN, NOW);
    expect(j.steps.map((s) => s.state)).toEqual(["done", "done", "active", "upcoming", "upcoming", "upcoming"]);
  });

  test("whenLabel uses MMM D for matched steps", () => {
    const j = buildJourney(WON_EVENTS, WON, NOW);
    expect(j.steps[0].whenLabel).toBe("Oct 15");
    expect(j.steps[0].jumpEventId).toBe(WON_EVENTS[3].id);
    expect(j.steps[4].whenLabel).toBe("Nov 7");
    expect(j.steps[4].jumpEventId).toBeNull();
    expect(j.steps[5].whenLabel).toBe("");
  });

  test("subtitle for a won deal counts days from ad to won", () => {
    expect(buildJourney(WON_EVENTS, WON, NOW).subtitle).toBe("Ad view to Won in 22 days");
  });

  test("builds a 5-step shape for an unconverted lead", () => {
    const j = buildJourney(
      [ev("booking", "2026-11-20T10:00:00Z"), ev("text", "2026-11-18T10:00:00Z", "in"), ev("ad", "2026-11-12T12:00:00Z")],
      null,
      NOW,
    );
    expect(j.steps.map((s) => [s.key, s.state])).toEqual([
      ["ad", "done"],
      ["form", "active"],
      ["reply", "done"],
      ["booking", "done"],
      ["next", "upcoming"],
    ]);
    expect(j.subtitle).toBe("20 days active");
  });

  test("subtitle for an open deal counts days since the oldest event", () => {
    expect(buildJourney(WON_EVENTS, OPEN, NOW).subtitle).toBe("47 days in pipeline");
    expect(buildJourney(WON_EVENTS, OPEN, NOW).steps[4].state).toBe("active");
  });

  test("lead with only an ad event", () => {
    const j = buildJourney([ev("ad", "2026-12-01T12:00:00Z")], null, NOW);
    expect(j.steps.map((s) => s.state)).toEqual(["done", "active", "upcoming", "upcoming", "upcoming"]);
    expect(j.subtitle).toBe("1 days active");
    expect(buildJourney([], null, NOW).subtitle).toBe("");
  });
});
