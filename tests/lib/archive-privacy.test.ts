import { beforeEach, describe, expect, it, vi } from "vitest";

// Old audit #11: archiving a private task used to drop isPrivate and
// createdById, so restoring it brought it back visible to everyone. The real
// archive.ts runs here against a mocked database transaction.

const h = vi.hoisted(() => {
  const fn = () => vi.fn();
  const tx = {
    task: { findUniqueOrThrow: fn(), delete: fn(), create: fn() },
    archivedTask: { create: fn(), findUniqueOrThrow: fn(), delete: fn() },
    teamMember: { findMany: fn() },
    client: { findUnique: fn() },
    taskStatusOption: { findFirst: fn(), findUnique: fn() },
    comment: { createMany: fn() },
    taskLink: { createMany: fn() },
    taskSubtask: { createMany: fn() },
    activityLog: { updateMany: fn() },
    priorityLevelOption: { findUnique: fn() },
    privateProject: { findUnique: fn() },
    campaign: { findUnique: fn() },
    workflowInstance: { create: fn(), findUnique: fn(), delete: fn() },
    archivedWorkflowInstance: { create: fn(), findUniqueOrThrow: fn(), delete: fn() },
  };
  return { tx, put: fn(), captureException: fn(), projectWithTasks: fn() };
});

vi.mock("@/lib/prisma", () => ({
  prisma: {
    $transaction: (callback: (tx: typeof h.tx) => unknown) => callback(h.tx),
    workflowInstance: { findUniqueOrThrow: h.projectWithTasks },
  },
}));
vi.mock("@vercel/blob", () => ({ put: h.put }));
vi.mock("@sentry/nextjs", () => ({ captureException: h.captureException }));

const { Prisma } = await import("@/generated/prisma/client");
const { archiveTask, archiveWorkflowInstance, restoreArchivedTask, restoreArchivedWorkflowInstance } = await import("@/lib/archive");

const NOW = new Date("2026-11-01T10:00:00.000Z");

function liveTask(overrides: Record<string, unknown> = {}) {
  return {
    id: "task-1",
    title: "Plan my week",
    description: null,
    clientId: "client-a",
    client: { name: "Client A" },
    occurrence: "NON_RECURRING",
    status: "NEXT_UP",
    statusOption: { label: "Next Up" },
    deadline: null,
    createdAt: NOW,
    updatedAt: NOW,
    isPrivate: false,
    createdById: "creator-1",
    assignees: [{ teamMemberId: "m-1", teamMember: { id: "m-1", name: "Ann" } }],
    comments: [],
    links: [],
    subtasks: [],
    ...overrides,
  };
}

function archivedRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "arch-1",
    originalTaskId: "task-1",
    title: "Plan my week",
    description: null,
    assigneeId: "m-1",
    assigneeName: "Ann",
    assignees: { list: [{ id: "m-1", name: "Ann" }], isPrivate: false, createdById: "creator-1" },
    clientId: "client-a",
    clientName: "Client A",
    occurrence: "NON_RECURRING",
    status: "NEXT_UP",
    statusLabel: "Next Up",
    deadline: null,
    taskCreatedAt: NOW,
    taskUpdatedAt: NOW,
    deletedAt: NOW,
    deletedById: "creator-1",
    comments: [],
    links: [],
    subtasks: [],
    ...overrides,
  };
}

/** Team members that still exist; findMany answers with the requested ids found among them. */
function membersThatExist(ids: string[]) {
  h.tx.teamMember.findMany.mockImplementation(async ({ where }: { where: { id: { in: string[] } } }) =>
    where.id.in.filter((id) => ids.includes(id)).map((id) => ({ id }))
  );
}

function createdTaskData() {
  expect(h.tx.task.create).toHaveBeenCalledTimes(1);
  return h.tx.task.create.mock.calls[0][0].data as Record<string, unknown>;
}

beforeEach(() => {
  for (const model of Object.values(h.tx)) {
    for (const method of Object.values(model)) method.mockReset();
  }
  h.put.mockReset();
  h.captureException.mockReset();
  h.projectWithTasks.mockReset();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  delete process.env.BLOB_READ_WRITE_TOKEN;
  delete process.env.BLOB_STORE_ID;

  h.tx.archivedTask.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({ id: "arch-1", ...data }));
  h.tx.client.findUnique.mockResolvedValue({ id: "client-a" });
  h.tx.taskStatusOption.findFirst.mockResolvedValue({ id: "NEXT_UP" });
  h.tx.task.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({ id: "task-new", ...data }));
  membersThatExist(["m-1", "creator-1", "owner-1", "restorer-1"]);
});

describe("archiveTask", () => {
  it("stores a private task's privacy and creator with the snapshot", async () => {
    h.tx.task.findUniqueOrThrow.mockResolvedValue(liveTask({ isPrivate: true, createdById: "owner-1" }));

    await archiveTask("task-1", "owner-1");

    const data = h.tx.archivedTask.create.mock.calls[0][0].data;
    expect(data.assignees).toEqual({ list: [{ id: "m-1", name: "Ann" }], isPrivate: true, createdById: "owner-1" });
    expect(data.assigneeId).toBe("m-1");
    expect(data.assigneeName).toBe("Ann");
  });

  it("stores that a public task is public, with its creator", async () => {
    h.tx.task.findUniqueOrThrow.mockResolvedValue(liveTask({ createdById: null, assignees: [] }));

    await archiveTask("task-1", "someone");

    const data = h.tx.archivedTask.create.mock.calls[0][0].data;
    expect(data.assignees).toEqual({ list: [], isPrivate: false, createdById: null });
  });

  it("wipes the text of a private task's own activity log rows, before the task goes", async () => {
    h.tx.task.findUniqueOrThrow.mockResolvedValue(liveTask({ title: "Salary review", isPrivate: true, createdById: "owner-1" }));

    await archiveTask("task-1", "owner-1");

    expect(h.tx.activityLog.updateMany).toHaveBeenCalledOnce();
    const { where, data } = h.tx.activityLog.updateMany.mock.calls[0][0];
    expect(where).toEqual({ entityType: "Task", entityId: "task-1" });
    expect(data.details).toBe(Prisma.DbNull);
    expect(`${data.entityLabel} ${data.description}`).not.toContain("Salary");
    expect(h.tx.activityLog.updateMany.mock.invocationCallOrder[0]).toBeLessThan(h.tx.task.delete.mock.invocationCallOrder[0]);
  });

  it("leaves a public task's activity log alone", async () => {
    h.tx.task.findUniqueOrThrow.mockResolvedValue(liveTask());

    await archiveTask("task-1", "someone");

    expect(h.tx.activityLog.updateMany).not.toHaveBeenCalled();
  });
});

describe("the storage copy failing", () => {
  beforeEach(() => {
    process.env.BLOB_READ_WRITE_TOKEN = "test-token";
    h.put.mockRejectedValue(new Error("storage is down"));
    h.tx.task.findUniqueOrThrow.mockImplementation(async ({ where }: { where: { id: string } }) => liveTask({ id: where.id }));
  });

  it("still counts the task as archived, and reports the error", async () => {
    const archived = await archiveTask("task-1", "someone");

    expect(archived.id).toBe("arch-1");
    expect(h.captureException).toHaveBeenCalledOnce();
  });

  it("does not stop a project's delete partway through its tasks", async () => {
    h.projectWithTasks.mockResolvedValue({
      id: "project-1",
      name: "Website rebuild",
      client: null,
      clientId: null,
      tasks: [{ id: "task-1" }, { id: "task-2" }],
    });

    await archiveWorkflowInstance("project-1", "someone");

    expect(h.tx.task.delete).toHaveBeenCalledTimes(2);
    expect(h.tx.workflowInstance.delete).toHaveBeenCalledOnce();
  });
});

describe("a task's settings through archive and restore", () => {
  const SETTINGS = {
    statusId: "IN_PROGRESS",
    occurrence: "RECURRING_CUSTOM",
    customRecurrenceInterval: 3,
    customRecurrenceUnit: "MONTH",
    priorityLevelId: "high",
    kind: "PROJECT",
    isPrivate: true,
    createdById: "owner-1",
    privateProjectId: "pp-1",
    campaignId: "campaign-1",
    campaignStage: "CREATIVE",
    workflowInstanceId: "project-1",
    workflowStageNumber: 2,
    workflowTaskOrder: 4,
  };

  /** Archives a task with these settings, then hands that same snapshot to the restore. */
  async function archiveThenRestore(overrides: Record<string, unknown> = {}) {
    h.tx.task.findUniqueOrThrow.mockResolvedValue(liveTask({ ...SETTINGS, ...overrides }));
    const archived = await archiveTask("task-1", "owner-1");
    // Through JSON, as the database column stores it.
    h.tx.archivedTask.findUniqueOrThrow.mockResolvedValue({ ...archived, assignees: JSON.parse(JSON.stringify(archived.assignees)) });
    await restoreArchivedTask("arch-1", "owner-1");
    return createdTaskData();
  }

  beforeEach(() => {
    h.tx.priorityLevelOption.findUnique.mockResolvedValue({ id: "high" });
    h.tx.privateProject.findUnique.mockResolvedValue({ id: "pp-1", ownerId: "owner-1" });
    h.tx.campaign.findUnique.mockResolvedValue({ id: "campaign-1" });
    h.tx.workflowInstance.findUnique.mockResolvedValue({ id: "project-1" });
  });

  it("brings back the custom repeat, priority, type and links", async () => {
    // The status is looked up by its label, which this fake database answers with NEXT_UP.
    expect(await archiveThenRestore()).toMatchObject({ ...SETTINGS, statusId: "NEXT_UP" });
  });

  it("drops a link to anything that no longer exists, keeping the repeat settings", async () => {
    for (const model of [h.tx.priorityLevelOption, h.tx.privateProject, h.tx.campaign, h.tx.workflowInstance]) {
      model.findUnique.mockResolvedValue(null);
    }

    const data = await archiveThenRestore();

    expect(data).toMatchObject({ customRecurrenceInterval: 3, customRecurrenceUnit: "MONTH", priorityLevelId: null, privateProjectId: null });
    for (const key of ["campaignId", "campaignStage", "workflowInstanceId", "workflowStageNumber", "workflowTaskOrder"]) {
      expect(data).not.toHaveProperty(key);
    }
  });

  it("does not put a task in a private project that belongs to someone else", async () => {
    h.tx.privateProject.findUnique.mockResolvedValue({ id: "pp-1", ownerId: "someone-else" });

    expect((await archiveThenRestore()).privateProjectId).toBeNull();
  });

  it("falls back to the task's real status, not the outdated status column, when its label was renamed", async () => {
    h.tx.taskStatusOption.findFirst.mockResolvedValue(null);
    h.tx.taskStatusOption.findUnique.mockImplementation(async ({ where }: { where: { id: string } }) => ({ id: where.id }));

    expect((await archiveThenRestore({ statusId: "COMPLETE" })).statusId).toBe("COMPLETE");
  });

  it("still restores a snapshot taken before settings were stored", async () => {
    h.tx.archivedTask.findUniqueOrThrow.mockResolvedValue(archivedRow());

    await restoreArchivedTask("arch-1", "restorer-1");

    const data = createdTaskData();
    expect(data).toMatchObject({ customRecurrenceInterval: null, customRecurrenceUnit: null, priorityLevelId: null });
    expect(data).not.toHaveProperty("kind");
    expect(data).not.toHaveProperty("workflowInstanceId");
  });
});

describe("restoreArchivedWorkflowInstance", () => {
  it("brings a project back under its original id, so its tasks can find it", async () => {
    h.tx.archivedWorkflowInstance.findUniqueOrThrow.mockResolvedValue({
      id: "arch-project-1",
      originalInstanceId: "project-1",
      name: "Website rebuild",
      clientId: null,
      status: "ACTIVE",
      stagesSnapshot: [],
      currentStageNumber: 2,
      instanceCompletedAt: null,
    });

    await restoreArchivedWorkflowInstance("arch-project-1");

    expect(h.tx.workflowInstance.create.mock.calls[0][0].data).toMatchObject({ id: "project-1", currentStageNumber: 2 });
  });
});

describe("restoreArchivedTask", () => {
  it("brings a private task back private to its creator", async () => {
    h.tx.archivedTask.findUniqueOrThrow.mockResolvedValue(
      archivedRow({ assignees: { list: [{ id: "m-1", name: "Ann" }], isPrivate: true, createdById: "owner-1" } })
    );

    await restoreArchivedTask("arch-1", "owner-1");

    const data = createdTaskData();
    expect(data.isPrivate).toBe(true);
    expect(data.createdById).toBe("owner-1");
    expect(data.assignees).toEqual({ create: [{ teamMemberId: "m-1" }] });
  });

  it("brings a public task back public with its original creator", async () => {
    h.tx.archivedTask.findUniqueOrThrow.mockResolvedValue(archivedRow());

    await restoreArchivedTask("arch-1", "restorer-1");

    const data = createdTaskData();
    expect(data.isPrivate).toBe(false);
    expect(data.createdById).toBe("creator-1");
  });

  it("leaves the creator empty when that person no longer exists", async () => {
    membersThatExist(["m-1", "restorer-1"]);
    h.tx.archivedTask.findUniqueOrThrow.mockResolvedValue(archivedRow());

    await restoreArchivedTask("arch-1", "restorer-1");

    const data = createdTaskData();
    expect(data.isPrivate).toBe(false);
    expect(data.createdById).toBeNull();
  });

  it("keeps a private task private, to the person restoring it, when its creator no longer exists", async () => {
    membersThatExist(["m-1", "restorer-1"]);
    h.tx.archivedTask.findUniqueOrThrow.mockResolvedValue(
      archivedRow({ assignees: { list: [], isPrivate: true, createdById: "gone-1" } })
    );

    await restoreArchivedTask("arch-1", "restorer-1");

    const data = createdTaskData();
    expect(data.isPrivate).toBe(true);
    expect(data.createdById).toBe("restorer-1");
  });

  // Rows written before archiving wiped them, or logged after it, are hidden
  // only while the archive record exists, and a restore removes that record.
  it("wipes the text of a private task's old activity log rows, before the archive record goes", async () => {
    h.tx.archivedTask.findUniqueOrThrow.mockResolvedValue(
      archivedRow({ title: "Salary review", assignees: { list: [], isPrivate: true, createdById: "owner-1" } })
    );

    await restoreArchivedTask("arch-1", "owner-1");

    expect(h.tx.activityLog.updateMany).toHaveBeenCalledOnce();
    const { where, data } = h.tx.activityLog.updateMany.mock.calls[0][0];
    expect(where).toEqual({ entityType: "Task", entityId: "task-1" });
    expect(data).toEqual({ entityLabel: "Private task", description: "Activity on a private task", details: Prisma.DbNull });
    expect(h.tx.activityLog.updateMany.mock.invocationCallOrder[0]).toBeLessThan(h.tx.archivedTask.delete.mock.invocationCallOrder[0]);
  });

  it("leaves a public task's activity log alone", async () => {
    h.tx.archivedTask.findUniqueOrThrow.mockResolvedValue(archivedRow());

    await restoreArchivedTask("arch-1", "restorer-1");

    expect(h.tx.archivedTask.delete).toHaveBeenCalledOnce();
    expect(h.tx.activityLog.updateMany).not.toHaveBeenCalled();
  });

  // Owner decision (DJ, 2026-11-07): a snapshot with no saved privacy record
  // comes back public, as it did before the archive stored privacy.
  it("brings an old snapshot (no privacy record) back public, with its assignees and no creator", async () => {
    h.tx.archivedTask.findUniqueOrThrow.mockResolvedValue(archivedRow({ assignees: [{ id: "m-1", name: "Ann" }] }));

    await restoreArchivedTask("arch-1", "restorer-1");

    const data = createdTaskData();
    expect(data.isPrivate).toBe(false);
    // Old snapshots never recorded who created the task.
    expect(data.createdById).toBeNull();
    expect(data.assignees).toEqual({ create: [{ teamMemberId: "m-1" }] });
  });

  it("brings an old snapshot back public whenever it was deleted", async () => {
    for (const deletedAt of [new Date("2026-07-20T09:00:00.000Z"), new Date("2026-07-30T12:00:00.000Z")]) {
      h.tx.task.create.mockClear();
      h.tx.archivedTask.findUniqueOrThrow.mockResolvedValue(archivedRow({ assignees: [{ id: "m-1", name: "Ann" }], deletedAt }));

      await restoreArchivedTask("arch-1", "restorer-1");

      const data = createdTaskData();
      expect(data.isPrivate).toBe(false);
      expect(data.createdById).toBeNull();
    }
  });

  it("still restores the single legacy assignee of the oldest snapshots", async () => {
    h.tx.archivedTask.findUniqueOrThrow.mockResolvedValue(archivedRow({ assignees: null }));

    await restoreArchivedTask("arch-1", "restorer-1");

    expect(createdTaskData().assignees).toEqual({ create: [{ teamMemberId: "m-1" }] });
  });

  it("still cleans comment text on restore", async () => {
    h.tx.archivedTask.findUniqueOrThrow.mockResolvedValue(
      archivedRow({
        comments: [{ authorName: "Ann", body: '<p>hi</p><img src=x onerror="alert(1)">', createdAt: NOW.toISOString() }],
      })
    );

    await restoreArchivedTask("arch-1", "restorer-1");

    const body = h.tx.comment.createMany.mock.calls[0][0].data[0].body as string;
    expect(body).toContain("<p>hi</p>");
    expect(body).not.toContain("onerror");
  });
});
