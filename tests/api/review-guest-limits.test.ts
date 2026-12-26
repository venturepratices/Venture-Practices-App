import { beforeEach, describe, expect, it, vi } from "vitest";

// A forwarded guest review link can be scripted. These caps stop it filling
// the asset with made-up reviewers (each one blocks "Approved") or flooding
// the client's Slack channel with comments.

const h = vi.hoisted(() => ({
  reviewer: { findFirst: vi.fn(), count: vi.fn(), create: vi.fn() },
  comment: { count: vi.fn(), create: vi.fn() },
  notify: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    assetReviewer: h.reviewer,
    assetComment: h.comment,
    assetVersion: { findFirst: async () => ({ id: "version-1" }) },
    asset: { findUnique: async () => ({ title: "Postcard", createdById: null, clientId: "client-a" }) },
  },
}));
vi.mock("@/lib/activity-log", () => ({ logActivity: vi.fn() }));
vi.mock("@/lib/asset-notify", () => ({ notifyAssetCommented: h.notify }));
vi.mock("@/lib/share-link", () => ({
  guestCookieName: () => "rv_test",
  guestCookieOptions: () => ({}),
  signGuestCookie: () => "signed",
  resolveShareLinkAccess: async () => ({
    ok: true,
    access: { link: { id: "link-1", assetId: "asset-1" }, passwordOk: true, cookiePayload: { guestReviewerId: "rev-1" } },
  }),
}));

const { POST: identify } = await import("@/app/api/review/[token]/identify/route");
const { POST: comment } = await import("@/app/api/review/[token]/versions/[versionId]/comments/route");

const post = (body: unknown) => new Request("https://app.example.com/x", { method: "POST", body: JSON.stringify(body) });
const sayHello = () => identify(post({ name: "Dr. Smith", email: "smith@example.com" }), { params: Promise.resolve({ token: "t" }) });
const sendComment = () => comment(post({ body: "Looks good" }), { params: Promise.resolve({ token: "t", versionId: "version-1" }) });

beforeEach(() => {
  vi.clearAllMocks();
  h.reviewer.create.mockResolvedValue({ id: "rev-new", guestName: "Dr. Smith" });
  h.comment.create.mockResolvedValue({ id: "comment-1" });
});

describe("new guests on one asset", () => {
  it("lets a new guest in under the cap", async () => {
    h.reviewer.findFirst.mockResolvedValue(null);
    h.reviewer.count.mockResolvedValue(24);
    expect((await sayHello()).status).toBe(200);
    expect(h.reviewer.create).toHaveBeenCalledOnce();
    expect(h.reviewer.count).toHaveBeenCalledWith({ where: { assetId: "asset-1", guestEmail: { not: null } } });
  });

  it("refuses the 26th guest", async () => {
    h.reviewer.findFirst.mockResolvedValue(null);
    h.reviewer.count.mockResolvedValue(25);
    expect((await sayHello()).status).toBe(429);
    expect(h.reviewer.create).not.toHaveBeenCalled();
  });

  it("always lets a guest who was here before back in", async () => {
    h.reviewer.findFirst.mockResolvedValue({ id: "rev-1", guestName: "Dr. Smith" });
    h.reviewer.count.mockResolvedValue(400);
    expect((await sayHello()).status).toBe(200);
  });
});

describe("guest comments on one asset", () => {
  beforeEach(() => h.reviewer.findFirst.mockResolvedValue({ id: "rev-1", guestName: "Dr. Smith" }));

  it("saves a comment under the cap", async () => {
    h.comment.count.mockResolvedValue(29);
    expect((await sendComment()).status).toBe(201);
    expect(h.comment.count).toHaveBeenCalledWith({
      where: {
        version: { assetId: "asset-1" },
        reviewer: { guestEmail: { not: null } },
        createdAt: { gte: expect.any(Date) },
      },
    });
  });

  it("refuses the 31st in ten minutes, and posts nothing", async () => {
    h.comment.count.mockResolvedValue(30);
    expect((await sendComment()).status).toBe(429);
    expect(h.comment.create).not.toHaveBeenCalled();
    expect(h.notify).not.toHaveBeenCalled();
  });
});
