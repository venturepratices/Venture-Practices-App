import { describe, expect, it, vi } from "vitest";

// The pure rules behind the automations: when an asset counts as approved,
// when a task's priority is raised, and a campaign's back-scheduled dates.

vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/campaign-advance", () => ({ maybeCompleteApprovalTasksForProofAsset: vi.fn() }));

import type { AssetDecisionValue } from "@/generated/prisma/enums";
import { computeVersionStatus } from "@/lib/asset-status";
import { computeCampaignDueDates } from "@/lib/date-math";
import { computeTargetPriorityLevel, shouldEscalate } from "@/lib/priority-auto-escalate";

const decisions = (...values: AssetDecisionValue[]) => values.map((decision) => ({ decision }));

describe("computeVersionStatus", () => {
  it("stays in review until every reviewer has approved", () => {
    expect(computeVersionStatus(2, [])).toBe("IN_REVIEW");
    expect(computeVersionStatus(2, decisions("APPROVED"))).toBe("IN_REVIEW");
    expect(computeVersionStatus(2, decisions("APPROVED", "APPROVED_WITH_CHANGES"))).toBe("APPROVED");
  });

  it("lets one request for changes outweigh any number of approvals", () => {
    expect(computeVersionStatus(3, decisions("APPROVED", "APPROVED", "CHANGES_REQUESTED"))).toBe("CHANGES_REQUESTED");
  });

  it("never approves an asset that has no reviewers", () => {
    expect(computeVersionStatus(0, [])).toBe("IN_REVIEW");
  });
});

describe("automatic priority", () => {
  const LOW = { id: "low", sequenceNumber: 1, autoApplyDaysBeforeDue: null };
  const HIGH = { id: "high", sequenceNumber: 3, autoApplyDaysBeforeDue: 3 };
  const URGENT = { id: "urgent", sequenceNumber: 4, autoApplyDaysBeforeDue: 1 };
  const levels = [LOW, URGENT, HIGH];

  it("picks the most urgent level whose window has opened", () => {
    expect(computeTargetPriorityLevel(levels, 4)).toBeNull();
    expect(computeTargetPriorityLevel(levels, 3)).toBe(HIGH);
    expect(computeTargetPriorityLevel(levels, 1)).toBe(URGENT);
    expect(computeTargetPriorityLevel(levels, -2)).toBe(URGENT);
  });

  it("only ever raises the priority", () => {
    expect(shouldEscalate(null, null)).toBe(false);
    expect(shouldEscalate(HIGH, null)).toBe(true);
    expect(shouldEscalate(HIGH, 1)).toBe(true);
    expect(shouldEscalate(HIGH, 3)).toBe(false);
    expect(shouldEscalate(HIGH, 4)).toBe(false);
  });
});

describe("computeCampaignDueDates", () => {
  it("counts back 4, 3 and 2 weeks from the mail date", () => {
    expect(computeCampaignDueDates(new Date("2026-11-30T00:00:00.000Z"))).toEqual({
      creativeDueDate: new Date("2026-11-02T00:00:00.000Z"),
      approvalDueDate: new Date("2026-11-09T00:00:00.000Z"),
      printDueDate: new Date("2026-11-16T00:00:00.000Z"),
    });
  });

  it("has no dates without a mail date", () => {
    expect(computeCampaignDueDates(null)).toEqual({ creativeDueDate: null, approvalDueDate: null, printDueDate: null });
  });
});
