import { describe, expect, it } from "vitest";

// Assumes `mondayOf(date: Date): Date` (UTC Monday 00:00 of that date's week).
import { mondayOf } from "@/lib/sales/hot-100/week";

describe("mondayOf", () => {
  it("returns a Monday as itself at 00:00 UTC", () => {
    const monday = new Date("2026-11-30T15:30:00.000Z");
    expect(mondayOf(monday).toISOString()).toBe("2026-11-30T00:00:00.000Z");
  });

  it("returns the previous Monday for a Thursday", () => {
    const thursday = new Date("2026-12-03T09:00:00.000Z");
    expect(mondayOf(thursday).toISOString()).toBe("2026-11-30T00:00:00.000Z");
  });
});
