import { describe, expect, it } from "vitest";
import { dateInputValue, endOfDay } from "@/lib/utils";
import {
  activitiesOnStageEntry,
  checkDeliveryGate,
  checkStageMove,
  isStalled,
  lostFollowUpDueAt,
  territoryHoldCheckDate,
  territoryHoldCheckDueAt,
} from "@/lib/sales/rules";

describe("checkDeliveryGate", () => {
  const stageKeysInOrder = [
    "agreement-signed",
    "payment-confirmed",
    "onboarding",
    "creative-and-approvals",
    "production",
    "first-mailing-live",
    "reporting",
  ];
  const BOTH = { "signed-agreement": "Yes", "payment-processed": "Yes" };
  const gate = (targetStageKey: string, fieldValues: Record<string, string | null>, pipelineKey = "client-delivery") =>
    checkDeliveryGate({ pipelineKey, targetStageKey, stageKeysInOrder, fieldValues });
  const MESSAGE = "Production needs a signed agreement and a processed payment. Set both to Yes first.";

  it.each(["production", "first-mailing-live", "reporting"])("blocks %s without both flags", (target) => {
    expect(gate(target, {})).toEqual({ code: "DELIVERY_GATE", message: MESSAGE });
    expect(gate(target, { "signed-agreement": null, "payment-processed": null })?.code).toBe("DELIVERY_GATE");
  });

  it.each([
    [{ "signed-agreement": "Yes" }],
    [{ "payment-processed": "Yes" }],
    [{ "signed-agreement": "Yes", "payment-processed": "No" }],
    [{ "signed-agreement": "No", "payment-processed": "Yes" }],
    [{ "signed-agreement": "yes", "payment-processed": "Yes" }],
  ])("blocks Production when only one flag is Yes (%j)", (values) => {
    expect(gate("production", values)?.code).toBe("DELIVERY_GATE");
  });

  it.each(["production", "first-mailing-live", "reporting"])("allows %s with both flags Yes", (target) => {
    expect(gate(target, BOTH)).toBeNull();
  });

  it.each(["agreement-signed", "payment-confirmed", "onboarding", "creative-and-approvals"])(
    "never blocks %s, whatever the flags",
    (target) => {
      expect(gate(target, {})).toBeNull();
      expect(gate(target, { "signed-agreement": "No", "payment-processed": "No" })).toBeNull();
    },
  );

  it("never blocks another pipeline, even into a stage named production", () => {
    expect(gate("production", {}, "consulting-delivery")).toBeNull();
    expect(gate("production", {}, "direct-mail")).toBeNull();
  });

  it("does not block a target the stage list does not know, while Production is there to judge by", () => {
    expect(gate("somewhere-else", {})).toBeNull();
  });

  it("fails closed when the pipeline has no live production stage: every move waits for both flags", () => {
    const noProduction = (targetStageKey: string, fieldValues: Record<string, string | null>) =>
      checkDeliveryGate({ pipelineKey: "client-delivery", targetStageKey, stageKeysInOrder: ["agreement-signed", "reporting"], fieldValues });

    for (const target of ["agreement-signed", "reporting"]) {
      expect(noProduction(target, {})).toEqual({ code: "DELIVERY_GATE", message: MESSAGE });
      expect(noProduction(target, { "signed-agreement": "Yes", "payment-processed": "No" })?.code).toBe("DELIVERY_GATE");
      expect(noProduction(target, BOTH)).toBeNull();
    }
  });
});

describe("checkStageMove", () => {
  const needsValue = { requiresValue: true };

  it("blocks a $0 deal entering a stage that requires value", () => {
    expect(checkStageMove({ valueCents: 0, mrrCents: 0 }, needsValue)).toEqual({
      code: "PROPOSAL_NEEDS_VALUE",
      message: "Add the total value and monthly value before moving to Proposal Sent.",
    });
  });

  it("blocks when the total is set but the monthly value is $0", () => {
    expect(checkStageMove({ valueCents: 500000, mrrCents: 0 }, needsValue)?.code).toBe("PROPOSAL_NEEDS_VALUE");
  });

  it("blocks when the monthly value is set but the total is $0", () => {
    expect(checkStageMove({ valueCents: 0, mrrCents: 150000 }, needsValue)?.code).toBe("PROPOSAL_NEEDS_VALUE");
  });

  it("allows the move when both values are set", () => {
    expect(checkStageMove({ valueCents: 500000, mrrCents: 150000 }, needsValue)).toBeNull();
  });

  it("allows a $0 deal into a stage that does not require value", () => {
    expect(checkStageMove({ valueCents: 0, mrrCents: 0 }, { requiresValue: false })).toBeNull();
  });
});

describe("activitiesOnStageEntry", () => {
  it("creates nothing for an ordinary stage", () => {
    expect(activitiesOnStageEntry({ isNoShow: false }, new Date("2026-11-05T15:00:00Z"))).toEqual([]);
  });

  it("creates one reschedule call due end of today for No Show", () => {
    // 22:30Z is 5:30pm in New York, so "today" is still Nov 5 there (UTC is already Nov 5 too).
    const result = activitiesOnStageEntry({ isNoShow: true }, new Date("2026-11-05T22:30:00Z"));
    expect(result).toEqual([
      {
        type: "CALL",
        subject: "Reschedule the missed demo",
        dueAt: endOfDay("2026-11-05"),
        hasTime: false,
        createdBy: "rule:no-show",
      },
    ]);
    expect(dateInputValue(result[0].dueAt)).toBe("2026-11-05");
  });

  it("uses the app calendar day, not the UTC day, late in the evening", () => {
    // 02:30Z on Nov 6 is 9:30pm on Nov 5 in New York.
    const [activity] = activitiesOnStageEntry({ isNoShow: true }, new Date("2026-11-06T02:30:00Z"));
    expect(dateInputValue(activity.dueAt)).toBe("2026-11-05");
  });
});

describe("territoryHoldCheckDate", () => {
  it("is 7 days before the expiry, at the end of that day", () => {
    const check = territoryHoldCheckDate(endOfDay("2026-11-19"));
    expect(dateInputValue(check)).toBe("2026-11-12");
    expect(check.getTime()).toBe(endOfDay("2026-11-12").getTime());
  });

  it("lands on the right calendar day across the March daylight saving change", () => {
    // Clocks spring forward on 2026-03-08 in New York: a week before Mar 11 is Mar 4,
    // but a plain 7 x 24 hour subtraction would give 11pm on Mar 3.
    const check = territoryHoldCheckDate(endOfDay("2026-03-11"));
    expect(dateInputValue(check)).toBe("2026-03-04");
    expect(check.getTime()).toBe(endOfDay("2026-03-04").getTime());
  });

  it("handles an expiry on the daylight saving change day itself", () => {
    const check = territoryHoldCheckDate(endOfDay("2026-03-08"));
    expect(dateInputValue(check)).toBe("2026-03-01");
    expect(check.getTime()).toBe(endOfDay("2026-03-01").getTime());
  });
});

describe("territoryHoldCheckDueAt", () => {
  // 10 AM Eastern on Nov 5.
  const now = new Date("2026-11-05T15:00:00Z");

  it("reads the stored YYYY-MM-DD expiry in app time and checks 7 days before", () => {
    expect(territoryHoldCheckDueAt("2026-11-19", now)).toEqual(endOfDay("2026-11-12"));
  });

  it("is the end of today when 7 days before has already passed", () => {
    expect(territoryHoldCheckDueAt("2026-11-08", now)).toEqual(endOfDay("2026-11-05"));
    expect(territoryHoldCheckDueAt("2026-11-01", now)).toEqual(endOfDay("2026-11-05"));
  });

  it("uses the app calendar day late in the evening, not the UTC day", () => {
    // 04:30Z on Nov 6 is 11:30 PM on Nov 5 in New York.
    expect(territoryHoldCheckDueAt("2026-11-08", new Date("2026-11-06T04:30:00Z"))).toEqual(endOfDay("2026-11-05"));
  });
});

describe("lostFollowUpDueAt", () => {
  it.each([
    ["Dec 15 2026 -> Jan 15 next year", "2026-12-15T17:00:00Z", "2027-01-15"],
    ["Jan 31 2027 -> Feb 28 (shorter month)", "2027-01-31T17:00:00Z", "2027-02-28"],
    ["Jan 31 2028 -> Feb 29 (leap year)", "2028-01-31T17:00:00Z", "2028-02-29"],
    ["Mar 31 -> Apr 30", "2027-03-31T17:00:00Z", "2027-04-30"],
    ["Dec 31 -> Jan 31 next year", "2026-12-31T17:00:00Z", "2027-01-31"],
  ])("%s, end of that day in app time", (_label, lostAt, expected) => {
    expect(lostFollowUpDueAt(new Date(lostAt))).toEqual(endOfDay(expected));
  });

  it("reads the lost day in app time, not UTC: 11:30 PM on Dec 15 in New York is already Dec 16 in UTC", () => {
    expect(lostFollowUpDueAt(new Date("2026-12-16T04:30:00Z"))).toEqual(endOfDay("2027-01-15"));
  });

  it("keeps a late-evening Jan 31 in New York on Jan 31 (clamped to Feb 28), not Feb 1 in UTC (which would be Mar 1)", () => {
    // 04:30Z on Feb 1 2027 is 11:30 PM on Jan 31 in New York.
    expect(lostFollowUpDueAt(new Date("2027-02-01T04:30:00Z"))).toEqual(endOfDay("2027-02-28"));
  });
});

describe("isStalled", () => {
  it("is true for an open deal with no open activities", () => {
    expect(isStalled(0, "OPEN")).toBe(true);
  });

  it("is false for an open deal with at least one open activity", () => {
    expect(isStalled(1, "OPEN")).toBe(false);
  });

  it("is false for won and lost deals", () => {
    expect(isStalled(0, "WON")).toBe(false);
    expect(isStalled(0, "LOST")).toBe(false);
  });

  it("reads a lead's status too: only an open lead with nothing planned is stalled (A11)", () => {
    expect(isStalled(0, "OPEN")).toBe(true);
    expect(isStalled(1, "OPEN")).toBe(false);
    expect(isStalled(0, "CONVERTED")).toBe(false);
    expect(isStalled(0, "ARCHIVED")).toBe(false);
    expect(isStalled(0, "WON")).toBe(false);
  });
});
