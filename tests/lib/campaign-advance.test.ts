import { beforeEach, describe, expect, it, vi } from "vitest";

// Direct Mail auto-advance: finishing the last task of a campaign's stage
// moves the campaign on, once, and tells the right people. The real
// campaign-advance.ts runs against a small in-memory campaign.

const h = vi.hoisted(() => ({
  db: {
    campaign: { findUnique: vi.fn(), findFirst: vi.fn(), updateMany: vi.fn() },
    task: { findMany: vi.fn(), updateMany: vi.fn() },
  },
  notify: vi.fn(),
  notifyChannel: vi.fn(),
  logActivity: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({ prisma: h.db }));
vi.mock("@/lib/notify", () => ({ notify: h.notify, notifyChannel: h.notifyChannel }));
vi.mock("@/lib/activity-log", () => ({ logActivity: h.logActivity }));
vi.mock("@/lib/slack", () => ({ mentionOrName: async (_member: unknown, name: string) => name }));
vi.mock("@/lib/task-status", () => ({ getCompleteStatusId: async () => "COMPLETE" }));

const { maybeAdvanceCampaignStage, maybeCompleteApprovalTasksForProofAsset } = await import("@/lib/campaign-advance");

type FakeTask = {
  id: string;
  title: string;
  statusId: string;
  campaignStage: string | null;
  clientId: string;
  deadline: null;
  assignees: unknown[];
};

const member = (id: string) => ({ teamMemberId: id, teamMember: { id, name: id, email: `${id}@example.com`, slackUserId: null } });

function task(id: string, campaignStage: string | null, statusId: string, assigneeId = `${id}-owner`): FakeTask {
  return { id, title: `Task ${id}`, statusId, campaignStage, clientId: "client-a", deadline: null, assignees: [member(assigneeId)] };
}

/** Puts a campaign in the fake database and returns its live row. */
function campaign(tasks: FakeTask[], currentStage = "PLANNING") {
  const row = {
    id: "campaign-1",
    name: "Spring mailer",
    sequenceNumber: 1,
    client: { id: "client-a", name: "Client A" },
    currentStage,
    tasks,
  };
  h.db.campaign.findUnique.mockImplementation(async () => ({ ...row }));
  h.db.campaign.updateMany.mockImplementation(async ({ where, data }: { where: { currentStage: string }; data: object }) => {
    if (where.currentStage !== row.currentStage) return { count: 0 };
    Object.assign(row, data);
    return { count: 1 };
  });
  return row;
}

const notified = (type: string) => h.notify.mock.calls.map((c) => c[0]).filter((n) => n.type === type).map((n) => n.recipientId);

beforeEach(() => {
  vi.resetAllMocks();
});

describe("maybeAdvanceCampaignStage", () => {
  it("does nothing while a task in the current stage is still open", async () => {
    campaign([task("a", "PLANNING", "COMPLETE"), task("b", "PLANNING", "NEXT_UP"), task("c", "CREATIVE", "NEXT_UP")]);

    expect(await maybeAdvanceCampaignStage("campaign-1", "actor-1")).toBeNull();
    expect(h.db.campaign.updateMany).not.toHaveBeenCalled();
    expect(h.notify).not.toHaveBeenCalled();
  });

  it("moves one stage on, telling the new stage's people and everyone else on the campaign", async () => {
    const row = campaign([
      task("a", "PLANNING", "COMPLETE", "ann"),
      task("b", "CREATIVE", "NEXT_UP", "bob"),
      task("c", "CREATIVE", "NEXT_UP", "actor-1"),
    ]);

    expect(await maybeAdvanceCampaignStage("campaign-1", "actor-1")).toEqual({ newStage: "CREATIVE" });
    expect(row.currentStage).toBe("CREATIVE");
    expect(notified("CAMPAIGN_TASK_ASSIGNED")).toEqual(["bob"]);
    expect(notified("CAMPAIGN_STAGE_ADVANCED")).toEqual(["ann"]);
    expect(h.notifyChannel).toHaveBeenCalledOnce();
    expect(h.logActivity).toHaveBeenCalledOnce();
  });

  it("counts a task with no stage as Planning", async () => {
    const row = campaign([task("a", null, "COMPLETE"), task("b", "CREATIVE", "NEXT_UP")]);

    await maybeAdvanceCampaignStage("campaign-1", null);

    expect(row.currentStage).toBe("CREATIVE");
  });

  it("stays put at the last stage", async () => {
    campaign([task("a", "RESULTS", "COMPLETE")], "RESULTS");

    expect(await maybeAdvanceCampaignStage("campaign-1", null)).toBeNull();
    expect(h.db.campaign.updateMany).not.toHaveBeenCalled();
  });

  it("stays quiet when someone else's save already moved the stage", async () => {
    campaign([task("a", "PLANNING", "COMPLETE"), task("b", "CREATIVE", "NEXT_UP")]);
    h.db.campaign.updateMany.mockResolvedValue({ count: 0 });

    expect(await maybeAdvanceCampaignStage("campaign-1", null)).toBeNull();
    expect(h.notify).not.toHaveBeenCalled();
    expect(h.notifyChannel).not.toHaveBeenCalled();
    expect(h.logActivity).not.toHaveBeenCalled();
  });

  // A proof approved early completes the Approval tasks while the campaign is
  // still in an earlier stage, so the campaign used to stop there for good.
  it("passes straight through a stage whose tasks were all finished early", async () => {
    const row = campaign([task("a", "PLANNING", "COMPLETE"), task("b", "CREATIVE", "COMPLETE"), task("c", "REVIEW", "NEXT_UP", "cat")]);

    expect(await maybeAdvanceCampaignStage("campaign-1", null)).toEqual({ newStage: "REVIEW" });
    expect(row.currentStage).toBe("REVIEW");
    expect(notified("CAMPAIGN_TASK_ASSIGNED")).toContain("cat");
    expect(h.logActivity).toHaveBeenCalledTimes(2);
  });

  it("stops at a stage that has no tasks", async () => {
    const row = campaign([task("a", "PLANNING", "COMPLETE"), task("b", "REVIEW", "NEXT_UP")]);

    expect(await maybeAdvanceCampaignStage("campaign-1", null)).toEqual({ newStage: "CREATIVE" });
    expect(row.currentStage).toBe("CREATIVE");
  });
});

describe("maybeCompleteApprovalTasksForProofAsset", () => {
  it("completes the open Approval tasks and moves the campaign on", async () => {
    const approval = task("a", "APPROVAL", "NEXT_UP");
    const row = campaign([approval, task("b", "PRODUCTION", "NEXT_UP")], "APPROVAL");
    h.db.campaign.findFirst.mockResolvedValue({ id: "campaign-1" });
    h.db.task.findMany.mockResolvedValue([approval]);
    h.db.task.updateMany.mockImplementation(async () => {
      approval.statusId = "COMPLETE";
      return { count: 1 };
    });

    await maybeCompleteApprovalTasksForProofAsset("asset-1", null);

    expect(row.currentStage).toBe("PRODUCTION");
  });
});
