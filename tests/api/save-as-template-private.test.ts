import { describe, expect, it, vi } from "vitest";

// A saved template is readable by everyone who can view projects, so the
// source project's private tasks must never be loaded into it.

const h = vi.hoisted(() => ({ findUnique: vi.fn() }));

vi.mock("@/lib/auth", () => ({ auth: async () => ({ user: { id: "member-1" } }) }));
vi.mock("@/lib/prisma", () => ({ prisma: { workflowInstance: { findUnique: h.findUnique } } }));
vi.mock("@/lib/activity-log", () => ({ logActivity: vi.fn() }));

const { POST } = await import("@/app/api/workflows/[instanceId]/save-as-template/route");

describe("save as template", () => {
  it("loads only the project's non-private tasks", async () => {
    h.findUnique.mockResolvedValue(null);
    await POST(new Request("http://localhost", { method: "POST" }), {
      params: Promise.resolve({ instanceId: "instance-1" }),
    });
    expect(h.findUnique.mock.calls[0][0].include.tasks.where).toEqual({ isPrivate: false });
  });
});
