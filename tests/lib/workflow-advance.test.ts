import { beforeEach, describe, expect, it, vi } from "vitest";

// The project assembly line: finishing the last task of a stage moves the
// project on, once, and tells the right people. The real workflow-advance.ts
// runs against a small in-memory project.

const h = vi.hoisted(() => ({
  db: {
    workflowInstance: { findUnique: vi.fn(), updateMany: vi.fn() },
    task: { findMany: vi.fn() },
  },
  notify: vi.fn(),
  notifyChannel: vi.fn(),
  logActivity: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({ prisma: h.db }));
vi.mock("@/lib/notify", () => ({ notify: h.notify, notifyChannel: h.notifyChannel }));
vi.mock("@/lib/activity-log", () => ({ logActivity: h.logActivity }));
vi.mock("@/lib/slack", () => ({ mentionOrName: async (_member: unknown, name: string) => name }));
vi.mock("@/lib/task-status", () => ({
  getCompleteStatusId: async () => "COMPLETE",
  getTaskStatusOptions: async () => [],
}));

const { maybeAdvanceWorkflowStage } = await import("@/lib/workflow-advance");

type FakeTask = { id: string; title: string; statusId: string; workflowStageNumber: number; deadline: null; assignees: unknown[] };

const member = (id: string) => ({ teamMemberId: id, teamMember: { id, name: id, email: `${id}@example.com`, slackUserId: null } });

function task(id: string, stage: number, statusId: string, assigneeId = `${id}-owner`): FakeTask {
  return { id, title: `Task ${id}`, statusId, workflowStageNumber: stage, deadline: null, assignees: [member(assigneeId)] };
}

/** Puts a three-stage project in the fake database and returns its live row. */
function project(tasks: FakeTask[], overrides: Record<string, unknown> = {}) {
  const row = {
    id: "project-1",
    name: "Website rebuild",
    clientId: "client-a",
    client: { id: "client-a", name: "Client A" },
    createdBy: { id: "creator-1", name: "creator-1", email: "creator-1@example.com", slackUserId: null },
    status: "ACTIVE",
    currentStageNumber: 1,
    stagesSnapshot: [1, 2, 3].map((n) => ({ name: `Stage name ${n}`, description: null, sequenceNumber: n, taskTemplates: [] })),
    tasks,
    ...overrides,
  };
  h.db.workflowInstance.findUnique.mockImplementation(async () => ({ ...row }));
  h.db.workflowInstance.updateMany.mockImplementation(async ({ where, data }: { where: { currentStageNumber: number }; data: object }) => {
    if (where.currentStageNumber !== row.currentStageNumber) return { count: 0 };
    Object.assign(row, data);
    return { count: 1 };
  });
  h.db.task.findMany.mockImplementation(async ({ where }: { where: { workflowStageNumber: number } }) =>
    tasks.filter((t) => t.workflowStageNumber === where.workflowStageNumber && t.statusId !== "COMPLETE")
  );
  return row;
}

const notified = (type: string) => h.notify.mock.calls.map((c) => c[0]).filter((n) => n.type === type).map((n) => n.recipientId);

beforeEach(() => {
  vi.resetAllMocks();
});

describe("maybeAdvanceWorkflowStage", () => {
  it("does nothing while a task in the current stage is still open", async () => {
    project([task("a", 1, "COMPLETE"), task("b", 1, "NEXT_UP"), task("c", 2, "NEXT_UP")]);

    expect(await maybeAdvanceWorkflowStage("project-1", "actor-1")).toBeNull();
    expect(h.db.workflowInstance.updateMany).not.toHaveBeenCalled();
    expect(h.notify).not.toHaveBeenCalled();
  });

  it("moves to the next stage and tells its assignees, but not the person who finished the stage", async () => {
    const row = project([task("a", 1, "COMPLETE"), task("b", 2, "NEXT_UP", "bob"), task("c", 2, "NEXT_UP", "actor-1")]);

    expect(await maybeAdvanceWorkflowStage("project-1", "actor-1")).toEqual({ newStageNumber: 2 });
    expect(row.currentStageNumber).toBe(2);
    expect(notified("WORKFLOW_STAGE_STARTED")).toEqual(["bob"]);
    expect(h.logActivity).toHaveBeenCalledOnce();
    expect(h.logActivity.mock.calls[0][0].action).toBe("stage_advanced");
  });

  it("completes the project after the last stage and tells everyone on it once", async () => {
    const row = project(
      [task("a", 1, "COMPLETE", "ann"), task("b", 2, "COMPLETE", "ann"), task("c", 3, "COMPLETE", "actor-1")],
      { currentStageNumber: 3 }
    );

    expect(await maybeAdvanceWorkflowStage("project-1", "actor-1")).toEqual({ completed: true });
    expect(row.status).toBe("COMPLETE");
    expect(notified("WORKFLOW_COMPLETED").sort()).toEqual(["ann", "creator-1"]);
    expect(h.notifyChannel).toHaveBeenCalledOnce();
  });

  it("passes straight through a stage whose tasks were all finished early", async () => {
    const row = project([task("a", 1, "COMPLETE"), task("b", 2, "COMPLETE", "bob"), task("c", 3, "NEXT_UP", "cat")]);

    expect(await maybeAdvanceWorkflowStage("project-1", "actor-1")).toEqual({ newStageNumber: 3 });
    expect(row.currentStageNumber).toBe(3);
    expect(notified("WORKFLOW_STAGE_STARTED")).toEqual(["cat"]);
  });

  // The last stage keeps its number, so only the status stops a second post.
  it("announces the end once when two saves finish the last stage together", async () => {
    const row = project([task("a", 1, "COMPLETE")], {
      stagesSnapshot: [{ name: "Only stage", description: null, sequenceNumber: 1, taskTemplates: [] }],
    });
    h.db.workflowInstance.findUnique.mockResolvedValue({ ...row });
    h.db.workflowInstance.updateMany.mockImplementation(async ({ where, data }: { where: object; data: object }) => {
      if (Object.entries(where).some(([key, value]) => key !== "id" && (row as Record<string, unknown>)[key] !== value)) return { count: 0 };
      Object.assign(row, data);
      return { count: 1 };
    });

    await maybeAdvanceWorkflowStage("project-1", "actor-1");
    await maybeAdvanceWorkflowStage("project-1", "actor-2");

    expect(h.notifyChannel).toHaveBeenCalledTimes(1);
  });

  it("stays quiet when someone else's save already moved the stage", async () => {
    project([task("a", 1, "COMPLETE"), task("b", 2, "NEXT_UP")]);
    h.db.workflowInstance.updateMany.mockResolvedValue({ count: 0 });

    expect(await maybeAdvanceWorkflowStage("project-1", "actor-1")).toBeNull();
    expect(h.notify).not.toHaveBeenCalled();
    expect(h.notifyChannel).not.toHaveBeenCalled();
    expect(h.logActivity).not.toHaveBeenCalled();
  });

  // An empty stage can be a placeholder someone is about to fill, so the
  // project waits on it.
  it("stops at a stage that has no tasks", async () => {
    const row = project([task("a", 1, "COMPLETE"), task("c", 3, "NEXT_UP")]);

    expect(await maybeAdvanceWorkflowStage("project-1", "actor-1")).toEqual({ newStageNumber: 2 });
    expect(row.currentStageNumber).toBe(2);
  });

  it("leaves a finished, cancelled or missing project alone", async () => {
    for (const status of ["COMPLETE", "CANCELLED"]) {
      project([task("a", 1, "COMPLETE")], { status });
      expect(await maybeAdvanceWorkflowStage("project-1", "actor-1")).toBeNull();
    }
    h.db.workflowInstance.findUnique.mockResolvedValue(null);
    expect(await maybeAdvanceWorkflowStage("project-1", "actor-1")).toBeNull();
    expect(h.db.workflowInstance.updateMany).not.toHaveBeenCalled();
  });
});
