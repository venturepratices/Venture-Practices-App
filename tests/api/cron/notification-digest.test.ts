import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A digest row is only marked sent once Slack accepted the post.

const h = vi.hoisted(() => ({
  findMany: vi.fn(),
  updateMany: vi.fn(),
  members: vi.fn(),
  postSlackDM: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: { notification: { findMany: h.findMany, updateMany: h.updateMany }, teamMember: { findMany: h.members } },
}));
vi.mock("@/lib/slack", () => ({ postSlackDM: h.postSlackDM, resolveSlackUserId: vi.fn().mockResolvedValue("U1") }));

const route = await import("@/app/api/cron/notification-digest/route");

const SECRET = "test-cron-secret-value";

async function run() {
  const res = await route.GET(
    new Request("http://localhost/api/cron/notification-digest", { headers: { authorization: `Bearer ${SECRET}` } })
  );
  return res.json();
}

beforeEach(() => {
  vi.stubEnv("CRON_SECRET", SECRET);
  h.findMany.mockResolvedValue([{ id: "n1", recipientId: "m1", message: "hi", linkPath: null, createdAt: new Date() }]);
  h.members.mockResolvedValue([{ id: "m1", email: "s@example.com", slackUserId: "U1", notificationPreferences: null }]);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

describe("GET /api/cron/notification-digest", () => {
  it("leaves rows undigested when Slack rejects the post", async () => {
    h.postSlackDM.mockResolvedValue(false);
    const body = await run();
    expect(h.updateMany).not.toHaveBeenCalled();
    expect(body).toMatchObject({ recipients: 0, recipientsSkipped: 1, notifications: 0 });
  });

  it("gives up on rows Slack has refused for more than a week", async () => {
    const days = (n: number) => new Date(Date.now() - n * 24 * 60 * 60 * 1000);
    h.findMany.mockResolvedValue([
      { id: "old", recipientId: "m1", message: "hi", linkPath: null, createdAt: days(8) },
      { id: "new", recipientId: "m1", message: "hi", linkPath: null, createdAt: days(1) },
    ]);
    h.postSlackDM.mockResolvedValue(false);
    await run();
    expect(h.updateMany).toHaveBeenCalledTimes(1);
    expect(h.updateMany.mock.calls[0][0].where).toEqual({ id: { in: ["old"] } });
  });

  it("marks rows digested once the post went through", async () => {
    h.postSlackDM.mockResolvedValue(true);
    const body = await run();
    expect(h.updateMany).toHaveBeenCalledTimes(1);
    expect(body).toMatchObject({ recipients: 1, notifications: 1 });
  });
});
