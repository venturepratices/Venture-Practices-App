import { describe, expect, it } from "vitest";

import { heatOf } from "@/lib/sales/hot-100/heat";
import { scoreOf, type ScoreInputs } from "@/lib/sales/hot-100/score";
import { streakOf } from "@/lib/sales/hot-100/streak";

const DAY_MS = 86_400_000;
const NOW = new Date("2026-12-02T12:00:00.000Z");

function daysAgo(days: number): Date {
  return new Date(NOW.getTime() - days * DAY_MS);
}

describe("heatOf", () => {
  it("is hot up to and including 7 days", () => {
    expect(heatOf(daysAgo(0), NOW)).toBe("hot");
    expect(heatOf(daysAgo(7), NOW)).toBe("hot");
  });

  it("is warm from just over 7 days to 14 days", () => {
    expect(heatOf(daysAgo(7.5), NOW)).toBe("warm");
    expect(heatOf(daysAgo(14), NOW)).toBe("warm");
  });

  it("is stale after 14 days or when never touched", () => {
    expect(heatOf(daysAgo(15), NOW)).toBe("stale");
    expect(heatOf(null, NOW)).toBe("stale");
  });
});

describe("scoreOf", () => {
  const base: ScoreInputs = {
    source: "Website",
    stagePosition: 2,
    stageCount: 5,
    ownerMatchesViewer: true,
    activityCountLast14d: 4,
    daysSinceLastTouch: 3,
  };

  it("gives whole numbers from 0 to 100", () => {
    const cases: ScoreInputs[] = [
      base,
      { ...base, source: null, stagePosition: null, stageCount: 0, ownerMatchesViewer: false, activityCountLast14d: 0, daysSinceLastTouch: null },
      { ...base, source: "Referral", stagePosition: 5, activityCountLast14d: 999, daysSinceLastTouch: 0 },
    ];
    for (const inputs of cases) {
      const { total, fit, intent } = scoreOf(inputs);
      for (const value of [total, fit, intent]) {
        expect(Number.isInteger(value)).toBe(true);
        expect(value).toBeGreaterThanOrEqual(0);
        expect(value).toBeLessThanOrEqual(100);
      }
    }
  });

  it("boosts fit for a Referral over other sources", () => {
    const referral = scoreOf({ ...base, source: "Referral" });
    const other = scoreOf({ ...base, source: "Website" });
    expect(referral.fit).toBeGreaterThan(other.fit);
  });

  it("makes intent high for a touch today and low when never touched", () => {
    const today = scoreOf({ ...base, daysSinceLastTouch: 0 });
    const never = scoreOf({ ...base, daysSinceLastTouch: null });
    expect(today.intent).toBeGreaterThan(never.intent);
  });
});

describe("streakOf", () => {
  it("is 0 for no Do-It days", () => {
    expect(streakOf([], NOW)).toBe(0);
  });

  it("counts today, yesterday and 2 days ago as 3", () => {
    expect(streakOf([daysAgo(0), daysAgo(1), daysAgo(2)], NOW)).toBe(3);
  });

  it("breaks on a gap", () => {
    expect(streakOf([daysAgo(0), daysAgo(1), daysAgo(3)], NOW)).toBe(2);
  });
});
