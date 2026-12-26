import { beforeEach, describe, expect, it, vi } from "vitest";

// A stage is finished when every task left in it is done, so deleting its last
// open task, or moving it out, has to re-check the project or campaign it was
// in. Also: a deleted private task's title must not reach the activity log.

// react's cache() only works inside React server rendering.
vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return { ...actual, cache: <T,>(fn: T) => fn };
});

const h = vi.hoisted(() => ({
  db: {
    teamMember: { findUnique: vi.fn() },
    task: { findUnique: vi.fn(), update: vi.fn() },
    campaign: { findUnique: vi.fn() },
    workflowInstance: { findUnique: vi.fn() },
  },
  archiveTask: vi.fn(),
  advanceCampaign: vi.fn(),
  advanceProject: vi.fn(),
  logActivity: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ auth: async () => ({ user: { id: "member-1", name: "Staff Member" } }) }));
vi.mock("@/lib/prisma", () => ({ prisma: h.db }));
vi.mock("@/lib/notify", () => ({ notify: vi.fn(), notifyChannel: vi.fn() }));
vi.mock("@/lib/activity-log", () => ({ logActivity: h.logActivity }));
vi.mock("@/lib/archive", () => ({ archiveTask: h.archiveTask }));
vi.mock("@/lib/campaign-advance", () => ({ maybeAdvanceCampaignStage: h.advanceCampaign }));
vi.mock("@/lib/workflow-advance", () => ({ maybeAdvanceWorkflowStage: h.advanceProject, notifyNextTaskInStage: vi.fn() }));
vi.mock("@/lib/recurring-tasks", () => ({ maybeCreateNextOccurrence: vi.fn() }));
vi.mock("@/lib/task-status", () => ({
  getTaskStatusOptions: async () => [],
  isCompleteStatusId: async (id: string) => id === "COMPLETE",
  isValidStatusId: async () => true,
}));
vi.mock("@/lib/priority-level", () => ({ getPriorityLevelOptions: async () => [], isValidPriorityLevelId: async () => true }));

const route = await import("@/app/api/tasks/[taskId]/route");

const TASK = {
  id: "task-1",
  title: "Approve geographies",
  description: null,
  clientId: null,
  client: null,
  isPrivate: false,
  createdById: "member-1",
  statusId: "NEXT_UP",
  priorityLevelId: null,
  occurrence: "NON_RECURRING",
  customRecurrenceInterval: null,
  customRecurrenceUnit: null,
  kind: "TASK",
  deadline: null,
  campaignId: "campaign-1",
  campaignStage: "CREATIVE",
  workflowInstanceId: "project-1",
  workflowStageNumber: 1,
  workflowTaskOrder: 1,
  workflowInstance: { name: "Website rebuild" },
  assignees: [],
};

const params = { params: Promise.resolve({ taskId: "task-1" }) };
const remove = () => route.DELETE(new Request("http://localhost/api/tasks/task-1", { method: "DELETE" }), params);
const patch = (body: Record<string, unknown>) =>
  route.PATCH(new Request("http://localhost/api/tasks/task-1", { method: "PATCH", body: JSON.stringify(body) }), params);

let stored: Record<string, unknown>;

beforeEach(() => {
  vi.resetAllMocks();
  stored = { ...TASK };
  h.db.teamMember.findUnique.mockResolvedValue({ id: "member-1", isAdmin: true, allClientsAccess: true, clientAccess: [] });
  h.db.task.findUnique.mockImplementation(async () => stored);
  h.db.campaign.findUnique.mockResolvedValue({ currentStage: "CREATIVE" });
  h.db.workflowInstance.findUnique.mockResolvedValue({ currentStageNumber: 1 });
  h.db.task.update.mockImplementation(async ({ data }: { data: object }) => ({ ...stored, ...data }));
});

describe("DELETE /api/tasks/[taskId]", () => {
  it("re-checks the project and campaign the task was in, once it is gone", async () => {
    expect((await remove()).status).toBe(200);

    expect(h.advanceCampaign).toHaveBeenCalledWith("campaign-1", "member-1");
    expect(h.advanceProject).toHaveBeenCalledWith("project-1", "member-1");
    expect(h.archiveTask.mock.invocationCallOrder[0]).toBeLessThan(h.advanceProject.mock.invocationCallOrder[0]);
  });

  it("does not count clearing out a finished task as progress", async () => {
    stored = { ...TASK, statusId: "COMPLETE" };

    await remove();

    expect(h.advanceCampaign).not.toHaveBeenCalled();
    expect(h.advanceProject).not.toHaveBeenCalled();
  });

  it("does not move a project or campaign on when the task was in another stage", async () => {
    stored = { ...TASK, campaignStage: "REVIEW", workflowStageNumber: 2 };

    await remove();

    expect(h.advanceCampaign).not.toHaveBeenCalled();
    expect(h.advanceProject).not.toHaveBeenCalled();
  });

  it("has nothing to re-check for a loose task", async () => {
    stored = { ...TASK, campaignId: null, workflowInstanceId: null };

    await remove();

    expect(h.advanceCampaign).not.toHaveBeenCalled();
    expect(h.advanceProject).not.toHaveBeenCalled();
  });

  it("logs the title of a public task, but not of a private one", async () => {
    await remove();
    expect(h.logActivity.mock.calls[0][0]).toMatchObject({
      entityLabel: "Approve geographies",
      description: 'Staff Member archived task "Approve geographies"',
    });

    h.logActivity.mockClear();
    stored = { ...TASK, isPrivate: true };
    await remove();
    expect(h.logActivity.mock.calls[0][0]).toMatchObject({
      entityId: "task-1",
      entityLabel: "Private task",
      description: "Staff Member archived a private task",
    });
  });
});

describe("PATCH /api/tasks/[taskId]", () => {
  it("re-checks the project a task was moved out of", async () => {
    expect((await patch({ workflowInstanceId: null })).status).toBe(200);

    expect(h.advanceProject.mock.calls).toEqual([["project-1", "member-1"]]);
    expect(h.advanceCampaign).not.toHaveBeenCalled();
  });

  it("re-checks the old campaign when the task leaves it or changes stage", async () => {
    await patch({ campaignId: null, campaignStage: null });
    await patch({ campaignStage: "REVIEW" });

    expect(h.advanceCampaign.mock.calls).toEqual([
      ["campaign-1", "member-1"],
      ["campaign-1", "member-1"],
    ]);
    expect(h.advanceProject).not.toHaveBeenCalled();
  });

  it("does not re-check anything for an edit that keeps the task where it is", async () => {
    await patch({ title: "Approve the geographies", campaignId: undefined });

    expect(h.advanceCampaign).not.toHaveBeenCalled();
    expect(h.advanceProject).not.toHaveBeenCalled();
  });
});
