import { beforeEach, describe, expect, it, vi } from "vitest";

// computeNextDeadline is pure date math; the module's database client is only
// used by maybeCreateNextOccurrence, so stub it rather than open a connection.
const db = vi.hoisted(() => ({
  task: { findFirst: vi.fn(), create: vi.fn() },
  taskAssignee: { findMany: vi.fn() },
  taskLink: { findMany: vi.fn() },
  taskSubtask: { findMany: vi.fn() },
}));
vi.mock("@/lib/prisma", () => ({ prisma: db }));

import type { Task } from "@/generated/prisma/client";
import { computeNextDeadline, maybeCreateNextOccurrence } from "@/lib/recurring-tasks";
import { dateInputValue, deadlineFromDateInput } from "@/lib/utils";

function next(date: string, occurrence: Parameters<typeof computeNextDeadline>[1]) {
  const result = computeNextDeadline(deadlineFromDateInput(date), occurrence, null, null);
  return result ? dateInputValue(result) : null;
}

describe("computeNextDeadline", () => {
  // Ashley's real case: "November Social Media", due Oct 28, came back as
  // Dec 28 because Bi-Monthly meant every 2 months. The team means 2 weeks.
  it("repeats Bi-Monthly (labeled Every 2 Weeks) 14 days after the old due date", () => {
    expect(next("2026-10-28", "RECURRING_BIMONTHLY")).toBe("2026-11-11");
  });

  it("crosses a month and a year boundary for Every 2 Weeks", () => {
    expect(next("2026-12-25", "RECURRING_BIMONTHLY")).toBe("2027-01-08");
  });

  it("leaves the other cadences unchanged", () => {
    expect(next("2026-10-28", "RECURRING_WEEKLY")).toBe("2026-11-04");
    expect(next("2026-10-28", "RECURRING_MONTHLY")).toBe("2026-11-28");
    expect(next("2026-10-28", "RECURRING_QUARTERLY")).toBe("2027-01-28");
  });

  it("does not repeat a non-recurring task", () => {
    expect(next("2026-10-28", "NON_RECURRING")).toBeNull();
  });
});

describe("maybeCreateNextOccurrence", () => {
  const completed = (overrides: Partial<Task> = {}) =>
    ({
      id: "task-1",
      title: "Weekly check-in",
      description: "<p>Notes</p>",
      clientId: "client-a",
      occurrence: "RECURRING_WEEKLY",
      customRecurrenceInterval: null,
      customRecurrenceUnit: null,
      statusId: "COMPLETE",
      priorityLevelId: "urgent",
      kind: "OTHER",
      deadline: deadlineFromDateInput("2026-10-28"),
      isPrivate: false,
      createdById: "creator-1",
      privateProjectId: null,
      ...overrides,
    }) as Task;

  const createdData = () => {
    expect(db.task.create).toHaveBeenCalledOnce();
    return db.task.create.mock.calls[0][0].data as Record<string, unknown>;
  };

  beforeEach(() => {
    vi.resetAllMocks();
    db.task.findFirst.mockResolvedValue(null);
    db.task.create.mockImplementation(async ({ data }: { data: object }) => ({ id: "task-2", ...data }));
    db.taskAssignee.findMany.mockResolvedValue([{ teamMemberId: "ann" }, { teamMemberId: "bob" }]);
    db.taskLink.findMany.mockResolvedValue([{ id: "l-1", label: "Doc", url: "https://example.com/doc" }]);
    db.taskSubtask.findMany.mockResolvedValue([{ id: "s-1", title: "Step one", sequenceNumber: 1, completed: true }]);
  });

  it("keeps a private task private, to the same person and in the same private project", async () => {
    await maybeCreateNextOccurrence(completed({ isPrivate: true, createdById: "owner-1", privateProjectId: "pp-1" }));

    expect(createdData()).toMatchObject({ isPrivate: true, createdById: "owner-1", privateProjectId: "pp-1" });
  });

  it("carries over the type, assignees, links and an unticked checklist, due one cadence later", async () => {
    await maybeCreateNextOccurrence(completed());

    const data = createdData();
    expect(data).toMatchObject({
      kind: "OTHER",
      isPrivate: false,
      createdById: "creator-1",
      statusId: "NEXT_UP",
      assignees: { create: [{ teamMemberId: "ann" }, { teamMemberId: "bob" }] },
      links: { create: [{ label: "Doc", url: "https://example.com/doc" }] },
      subtasks: { create: [{ title: "Step one", sequenceNumber: 1, completed: false }] },
    });
    expect(dateInputValue(data.deadline as Date)).toBe("2026-11-04");
  });

  // The priority cron raises priority near the due date; a copied priority
  // would start every new round already escalated.
  it("does not carry over the priority", async () => {
    await maybeCreateNextOccurrence(completed());

    expect(createdData()).not.toHaveProperty("priorityLevelId");
  });

  it("creates nothing when the next occurrence is already there (reopened, then completed again)", async () => {
    db.task.findFirst.mockResolvedValue({ id: "task-2" });

    expect(await maybeCreateNextOccurrence(completed())).toBeNull();
    expect(db.task.create).not.toHaveBeenCalled();
  });

  it("only counts a copy with the same due date, privacy, creator and assignees as already there", async () => {
    await maybeCreateNextOccurrence(completed({ isPrivate: true, createdById: "owner-1" }));

    expect(db.task.findFirst.mock.calls[0][0].where).toEqual({
      title: "Weekly check-in",
      clientId: "client-a",
      occurrence: "RECURRING_WEEKLY",
      deadline: deadlineFromDateInput("2026-11-04"),
      isPrivate: true,
      createdById: "owner-1",
      privateProjectId: null,
      assignees: { every: { teamMemberId: { in: ["ann", "bob"] } } },
      AND: [{ assignees: { some: { teamMemberId: "ann" } } }, { assignees: { some: { teamMemberId: "bob" } } }],
    });
  });

  it("leaves a task that does not repeat alone", async () => {
    expect(await maybeCreateNextOccurrence(completed({ occurrence: "NON_RECURRING" }))).toBeNull();
    expect(db.task.create).not.toHaveBeenCalled();
  });
});
