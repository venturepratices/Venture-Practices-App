import { describe, expect, it } from "vitest";
import { dateInputValue, endOfDay } from "@/lib/utils";
import {
  activitiesOnStageEntry,
  checkDeliveryGate,
  checkStageMove,
  isStalled,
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

  it("does not block when the pipeline has no production stage or the target is unknown", () => {
    expect(checkDeliveryGate({ pipelineKey: "client-delivery", targetStageKey: "reporting", stageKeysInOrder: ["a", "reporting"], fieldValues: {} })).toBeNull();
    expect(gate("somewhere-else", {})).toBeNull();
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
