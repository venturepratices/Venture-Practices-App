import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));

import { isMoveTargetStage, movePipelineSchema, pipelineChangedAudit } from "@/lib/sales/stage-moves";

describe("moving a deal to another pipeline", () => {
  it("builds the history row with names on both sides", () => {
    const event = pipelineChangedAudit(
      { pipelineId: "p1", pipelineName: "New Mover Mail", stageId: "s1", stageName: "Lead" },
      { pipelineId: "p2", pipelineName: "Referrals", stageId: "s2", stageName: "Contacted" },
    );
    expect(event.action).toBe("pipeline_changed");
    expect(event.before).toEqual({ pipelineId: "p1", pipelineName: "New Mover Mail", stageId: "s1", stageName: "Lead" });
    expect(event.after.pipelineName).toBe("Referrals");
    expect(event.after.stageName).toBe("Contacted");
  });

  it("only allows open stages as a destination", () => {
    expect(isMoveTargetStage({ isWon: false, isLost: false })).toBe(true);
    expect(isMoveTargetStage({ isWon: true, isLost: false })).toBe(false);
    expect(isMoveTargetStage({ isWon: false, isLost: true })).toBe(false);
  });

  it("needs both ids and nothing else", () => {
    expect(movePipelineSchema.safeParse({ pipelineId: "p", stageId: "s" }).success).toBe(true);
    expect(movePipelineSchema.safeParse({ pipelineId: "p" }).success).toBe(false);
    expect(movePipelineSchema.safeParse({ pipelineId: "p", stageId: "s", extra: 1 }).success).toBe(false);
  });
});
