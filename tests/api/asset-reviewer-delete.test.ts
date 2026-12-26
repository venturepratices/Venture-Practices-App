import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Removing a reviewer (DELETE /api/asset-reviewers/[reviewerId]). The row's
// comments, the replies to them and its decisions are all deleted with it, so
// a reviewer who has left anything is removed only after a clear yes.

const h = vi.hoisted(() => ({
  findUnique: vi.fn(),
  deleteMany: vi.fn(),
  recompute: vi.fn(),
  logActivity: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ auth: async () => ({ user: { id: "member-1", name: "Staff Member" } }) }));
vi.mock("@/lib/prisma", () => ({ prisma: { assetReviewer: { findUnique: h.findUnique, deleteMany: h.deleteMany } } }));
vi.mock("@/lib/asset-status", () => ({ recomputeAssetStatus: h.recompute }));
vi.mock("@/lib/activity-log", () => ({ logActivity: h.logActivity }));
vi.mock("@/lib/permissions", () => ({
  requireClientAccess: vi.fn(),
  requireCapability: vi.fn(),
  toErrorResponse: vi.fn(),
}));

const { DELETE } = await import("@/app/api/asset-reviewers/[reviewerId]/route");

const remove = (query = "") =>
  DELETE(new Request(`https://app.example.com/api/asset-reviewers/rev-1${query}`, { method: "DELETE" }), {
    params: Promise.resolve({ reviewerId: "rev-1" }),
  });

beforeEach(() => {
  vi.clearAllMocks();
  h.findUnique.mockResolvedValue({
    id: "rev-1",
    guestName: "Dr. Smith",
    teamMember: null,
    asset: { id: "asset-1", clientId: "client-a", title: "Postcard" },
  });
});

describe("DELETE /api/asset-reviewers/[reviewerId]", () => {
  it("removes a reviewer who has left nothing", async () => {
    h.deleteMany.mockResolvedValue({ count: 1 });
    expect((await remove()).status).toBe(200);
    expect(h.deleteMany).toHaveBeenCalledWith({ where: { id: "rev-1", comments: { none: {} }, decisions: { none: {} } } });
    expect(h.recompute).toHaveBeenCalledWith("asset-1");
    expect(h.logActivity).toHaveBeenCalledOnce();
  });

  it("refuses with 409 and a reason when they have a comment or a decision", async () => {
    h.deleteMany.mockResolvedValue({ count: 0 });
    const response = await remove();
    expect(response.status).toBe(409);
    const { error, hasFeedback } = (await response.json()) as { error: string; hasFeedback: boolean };
    expect(error).toContain("deletes that feedback");
    expect(hasFeedback).toBe(true);
    expect(h.recompute).not.toHaveBeenCalled();
    expect(h.logActivity).not.toHaveBeenCalled();
  });

  it("removes them, and says so in the log, once the person has said yes", async () => {
    h.deleteMany.mockResolvedValue({ count: 1 });
    expect((await remove("?deleteFeedback=yes")).status).toBe(200);
    expect(h.deleteMany).toHaveBeenCalledWith({ where: { id: "rev-1" } });
    expect(h.logActivity.mock.calls[0][0].description).toContain("with their comments and decisions");
  });
});

// There is no browser test setup, so this reads the panel's source.
describe("the reviewer panel's remove button", () => {
  it("asks before deleting feedback, and shows the server's reason when refused", () => {
    const source = readFileSync(resolve("src/components/assets/reviewer-panel.tsx"), "utf8");
    const body = source.slice(source.indexOf("async function removeReviewer"), source.indexOf("async function submitDecision"));
    expect(body.indexOf("window.confirm")).toBeGreaterThan(-1);
    expect(body.indexOf("window.confirm")).toBeLessThan(body.indexOf("deleteFeedback=yes"));
    expect(body).toContain("if (!res.ok) throw new Error(");
    expect(body).toContain("setError((e as Error).message)");
  });
});
