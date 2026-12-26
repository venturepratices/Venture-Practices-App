import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The daily due-date reminder. An overdue task is announced once, even when
// every assignee muted Tasks (then notify() writes no row to dedupe on).

const h = vi.hoisted(() => ({
  taskFindMany: vi.fn(),
  notificationFindMany: vi.fn(),
  notify: vi.fn(),
  notifyChannel: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: { task: { findMany: h.taskFindMany }, notification: { findMany: h.notificationFindMany } },
}));
vi.mock("@/lib/notify", () => ({ notify: h.notify, notifyChannel: h.notifyChannel }));
vi.mock("@/lib/slack", () => ({ mentionOrName: vi.fn().mockResolvedValue("Sam") }));
vi.mock("@/lib/task-status", () => ({ getCompleteStatusId: vi.fn().mockResolvedValue("done") }));

const route = await import("@/app/api/cron/task-due-soon/route");

const SECRET = "test-cron-secret-value";
const NOW = new Date("2026-12-10T14:00:00.000Z");

const task = (id: string, deadline: string) => ({
  id,
  title: id,
  clientId: null,
  workflowInstanceId: null,
  isPrivate: false,
  deadline: new Date(deadline),
  assignees: [{ teamMemberId: "m1", teamMember: { name: "Sam", email: "s@example.com", slackUserId: null } }],
});

async function run(overdue: ReturnType<typeof task>[]) {
  h.taskFindMany.mockResolvedValueOnce([]).mockResolvedValueOnce(overdue);
  const res = await route.GET(
    new Request("http://localhost/api/cron/task-due-soon", { headers: { authorization: `Bearer ${SECRET}` } })
  );
  return res.json();
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  vi.stubEnv("CRON_SECRET", SECRET);
  h.notificationFindMany.mockResolvedValue([]);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

describe("overdue pass with Tasks muted", () => {
  it("posts to the channel on the first day past the deadline", async () => {
    h.notify.mockResolvedValue(null);
    const body = await run([task("fresh", "2026-12-10T04:59:59.999Z")]);
    expect(h.notifyChannel).toHaveBeenCalledTimes(1);
    expect(body.overdue.reminded).toBe(1);
  });

  it("stays quiet on the later days", async () => {
    h.notify.mockResolvedValue(null);
    const body = await run([task("old", "2026-12-08T04:59:59.999Z")]);
    expect(h.notifyChannel).not.toHaveBeenCalled();
    expect(body.overdue.reminded).toBe(0);
  });

  it("still posts an older task when someone did get the notification", async () => {
    h.notify.mockResolvedValue({ id: "n1" });
    await run([task("old", "2026-12-08T04:59:59.999Z")]);
    expect(h.notifyChannel).toHaveBeenCalledTimes(1);
  });
});

describe("dedupe", () => {
  it("looks up sent reminders once for the whole pass and skips those tasks", async () => {
    h.notify.mockResolvedValue({ id: "n1" });
    h.notificationFindMany.mockImplementation(async ({ where }: { where: { type: string } }) =>
      where.type === "TASK_OVERDUE" ? [{ entityId: "a" }] : []
    );
    await run([task("a", "2026-12-08T04:59:59.999Z"), task("b", "2026-12-08T04:59:59.999Z")]);
    expect(h.notificationFindMany).toHaveBeenCalledTimes(2);
    expect(h.notify).toHaveBeenCalledTimes(1);
    expect(h.notify.mock.calls[0][0].entityId).toBe("b");
  });
});
