import { isValidElement, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

// What the staff pages ask the database for. The real permission helpers run
// against a mocked database; pages are called as functions and their returned
// element tree is read without rendering it.

vi.mock("server-only", () => ({}));
vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return { ...actual, cache: <T,>(fn: T) => fn };
});

const h = vi.hoisted(() => {
  const fn = () => vi.fn();
  return {
    auth: fn(),
    db: {
      teamMember: { findUnique: fn(), findMany: fn() },
      client: { findMany: fn(), count: fn(), findUnique: fn() },
      task: { findMany: fn(), count: fn(), groupBy: fn() },
      taskStatusOption: { findFirst: fn() },
      activityLog: { findMany: fn(), count: fn() },
      asset: { findMany: fn(), count: fn() },
      archivedTask: { findMany: fn() },
      taskAssignee: { findMany: fn() },
      clientNote: { findMany: fn() },
      planningItem: { findMany: fn(), count: fn() },
      planningFolder: { findMany: fn() },
    },
  };
});

vi.mock("@/lib/auth", () => ({ auth: () => h.auth(), signOut: vi.fn() }));
vi.mock("@/lib/prisma", () => ({ prisma: h.db }));
vi.mock("@/lib/task-status", () => ({
  getCompleteStatusId: async () => "DONE",
  getTaskStatusOptions: async () => [{ id: "DONE", label: "Done", tone: "success", isComplete: true }],
}));
vi.mock("@/lib/priority-level", () => ({ getPriorityLevelOptions: async () => [] }));

const { CAPABILITIES } = await import("@/lib/permission-catalog");
const { getClientBriefingData } = await import("@/lib/daily-briefing");
const { default: AppLayout } = await import("@/app/(app)/layout");
const { default: TasksPage } = await import("@/app/(app)/tasks/page");
const { default: DashboardPage } = await import("@/app/(app)/dashboard/page");
const { default: ActivityPage } = await import("@/app/(app)/activity/page");
const { default: MyTasksPage } = await import("@/app/(app)/my-tasks/page");
const { default: MyBriefingPage } = await import("@/app/(app)/my-briefing/page");
const { default: ClientTasksPage } = await import("@/app/(app)/clients/[clientId]/tasks/page");
const { default: ClientNotesPage } = await import("@/app/(app)/clients/[clientId]/notes/page");
const { default: ClientPlanningPage } = await import("@/app/(app)/clients/[clientId]/planning/page");

const STAFF_ID = "member-1";

function signInAsStaff(options: { clients?: string[]; isAdmin?: boolean; allClientsAccess?: boolean } = {}) {
  h.auth.mockResolvedValue({ user: { id: STAFF_ID, name: "Staff Member" } });
  h.db.teamMember.findUnique.mockResolvedValue({
    id: STAFF_ID,
    isAdmin: options.isAdmin ?? false,
    allClientsAccess: options.allClientsAccess ?? false,
    clientAccess: (options.clients ?? []).map((clientId) => ({ clientId })),
    ...Object.fromEntries(CAPABILITIES.map((cap) => [cap, true])),
  });
}

/** A login cookie that is still good for a person who has been removed. */
function signInAsRemovedStaff() {
  h.auth.mockResolvedValue({ user: { id: STAFF_ID } });
  h.db.teamMember.findUnique.mockResolvedValue(null);
}

/** Every string and prop object in an unrendered element tree. */
function walk(node: ReactNode, texts: string[] = [], props: Record<string, unknown>[] = []) {
  if (typeof node === "string" || typeof node === "number") texts.push(String(node));
  else if (Array.isArray(node)) node.forEach((child) => walk(child, texts, props));
  else if (isValidElement(node)) {
    const own = node.props as Record<string, unknown>;
    props.push(own);
    walk(own.children as ReactNode, texts, props);
  }
  return { text: texts.join(""), props };
}

const search = <T extends object>(params: T) => ({ searchParams: Promise.resolve(params) });
const clientSearch = <T extends object>(params: T) => ({ params: Promise.resolve({ clientId: "client-a" }), ...search(params) });

beforeEach(() => {
  vi.clearAllMocks();
  h.db.teamMember.findMany.mockResolvedValue([]);
  h.db.client.findMany.mockResolvedValue([]);
  h.db.client.count.mockResolvedValue(0);
  h.db.task.findMany.mockResolvedValue([]);
  h.db.task.count.mockResolvedValue(0);
  h.db.task.groupBy.mockResolvedValue([]);
  h.db.activityLog.findMany.mockResolvedValue([]);
  h.db.activityLog.count.mockResolvedValue(0);
  h.db.asset.findMany.mockResolvedValue([]);
  h.db.asset.count.mockResolvedValue(0);
  h.db.archivedTask.findMany.mockResolvedValue([]);
  h.db.clientNote.findMany.mockResolvedValue([]);
  h.db.planningItem.findMany.mockResolvedValue([]);
  h.db.planningItem.count.mockResolvedValue(0);
  h.db.planningFolder.findMany.mockResolvedValue([]);
});

describe("a removed staff member with a live login", () => {
  it("gets not found on All Tasks and the Dashboard, with no task read", async () => {
    signInAsRemovedStaff();
    await expect(TasksPage(search({}))).rejects.toThrow();
    await expect(DashboardPage()).rejects.toThrow();
    expect(h.db.task.findMany).not.toHaveBeenCalled();
    expect(h.db.task.groupBy).not.toHaveBeenCalled();
  });

  it("gets not found on My Tasks and My Briefing, with nothing read", async () => {
    signInAsRemovedStaff();
    await expect(MyTasksPage(search({}))).rejects.toThrow();
    await expect(MyBriefingPage(search({}))).rejects.toThrow();
    expect(h.db.task.findMany).not.toHaveBeenCalled();
    expect(h.db.taskAssignee.findMany).not.toHaveBeenCalled();
  });

  it("gets a dead end with a sign-out button from the app layout", async () => {
    signInAsRemovedStaff();
    const { text, props } = walk(await AppLayout({ children: "PAGE" }));
    expect(text).toContain("sign-in no longer works");
    expect(text).toContain("Sign out");
    expect(text).not.toContain("PAGE");
    expect(props.some((p) => typeof p.action === "function")).toBe(true);
    expect(h.db.client.findMany).not.toHaveBeenCalled();
    expect(h.db.teamMember.findMany).not.toHaveBeenCalled();
  });
});

describe("Activity page", () => {
  const whereUsed = () => h.db.activityLog.findMany.mock.calls[0][0].where;

  it("limits a scoped member to their clients and client-less entries, list and count alike", async () => {
    signInAsStaff({ clients: ["client-a"] });
    await ActivityPage(search({ clientId: "client-b" }));
    expect(whereUsed().clientId).toBe("client-b");
    expect(whereUsed().AND).toEqual([{ OR: [{ clientId: { in: ["client-a"] } }, { clientId: null }] }]);
    expect(h.db.activityLog.count.mock.calls[0][0].where).toEqual(whereUsed());
  });

  it.each([{ isAdmin: true }, { allClientsAccess: true }])("does not limit %o", async (who) => {
    signInAsStaff(who);
    await ActivityPage(search({}));
    expect(whereUsed().AND).toBeUndefined();
  });

  it("starts the From and Today filters at Eastern midnight", async () => {
    signInAsStaff({ isAdmin: true });
    await ActivityPage(search({ from: "2026-07-10" }));
    expect(whereUsed().createdAt.gte.toISOString()).toBe("2026-07-10T04:00:00.000Z");

    vi.useFakeTimers({ now: new Date("2026-07-11T02:00:00Z") }); // still the 10th in New York
    try {
      h.db.activityLog.findMany.mockClear();
      await ActivityPage(search({ range: "TODAY" }));
      expect(whereUsed().createdAt.gte.toISOString()).toBe("2026-07-10T04:00:00.000Z");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("My Tasks", () => {
  it("lists only the clients the person can access", async () => {
    signInAsStaff({ clients: ["client-a"] });
    await MyTasksPage(search({}));
    expect(h.db.client.findMany.mock.calls[0][0].where).toEqual({ id: { in: ["client-a"] } });
  });

  it("asks the database for My Day's due work only, so the row ceiling cannot hide it", async () => {
    signInAsStaff();
    await MyTasksPage(search({}));
    const myDay = h.db.task.findMany.mock.calls[0][0];
    expect(myDay.where.AND).toContainEqual({ statusId: { not: "DONE" }, deadline: { lte: expect.any(Date) } });
    expect(myDay.orderBy).toEqual({ deadline: "asc" });
  });
});

describe("task boards over the 500 card ceiling", () => {
  it.each([
    ["All Tasks", TasksPage],
    ["My Tasks", MyTasksPage],
    ["Client Tasks", (props: ReturnType<typeof search>) => ClientTasksPage({ ...clientSearch({}), ...props })],
  ])("%s says more exist", async (_name, Page) => {
    signInAsStaff({ isAdmin: true });
    h.db.task.count.mockResolvedValue(612);
    const board = walk(await Page(search({ view: "board" })));
    expect(board.text).toContain("Showing the newest 500 of 612.");
    const list = walk(await Page(search({})));
    expect(list.text).not.toContain("Showing the newest");
  });
});

describe("client date filters", () => {
  it.each([
    ["Notes", ClientNotesPage, h.db.clientNote.findMany],
    ["Planning", ClientPlanningPage, h.db.planningItem.findMany],
  ])("%s reads From and To as Eastern days", async (_name, Page, findMany) => {
    signInAsStaff({ isAdmin: true });
    await Page(clientSearch({ from: "2026-07-10", to: "2026-07-10" }));
    const { createdAt } = findMany.mock.calls[0][0].where;
    expect(createdAt.gte.toISOString()).toBe("2026-07-10T04:00:00.000Z");
    expect(createdAt.lte.toISOString()).toBe("2026-07-11T03:59:59.999Z");
  });
});

describe("Dashboard due-soon tile", () => {
  it("shows a real count of upcoming work, not the length of the short list", async () => {
    signInAsStaff({ isAdmin: true });
    h.db.task.count.mockResolvedValue(23);
    const { props } = walk(await DashboardPage());
    expect(props.find((p) => p.label === "Due in next 7 days")?.value).toBe(23);
    expect(h.db.task.count.mock.calls[0][0].where.deadline).toEqual({ gte: expect.any(Date), lte: expect.any(Date) });
  });
});

describe("client briefing", () => {
  it("leaves private tasks out of all three task lists", async () => {
    h.db.client.findUnique.mockResolvedValue({ id: "client-a", name: "Client A" });
    await getClientBriefingData("client-a", "2026-07-10");
    expect(h.db.task.findMany).toHaveBeenCalledTimes(3);
    for (const [args] of h.db.task.findMany.mock.calls) expect(args.where.isPrivate).toBe(false);
  });
});
