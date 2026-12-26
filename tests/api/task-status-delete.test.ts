import { beforeEach, describe, expect, it, vi } from "vitest";

// Next Up is hard-coded as the starting status of recurring copies, duplicates
// and converted tasks, so deleting it would make completing a repeating task
// fail. It is protected like the Complete status.

const h = vi.hoisted(() => {
  const tx = {
    task: { updateMany: vi.fn() },
    workflowTaskTemplate: { updateMany: vi.fn() },
    taskStatusOption: { delete: vi.fn() },
  };
  return { tx, findUnique: vi.fn(), count: vi.fn() };
});

vi.mock("@/lib/auth", () => ({ auth: async () => ({ user: { id: "admin-1" } }) }));
vi.mock("@/lib/permissions", () => ({ requireAdmin: vi.fn(), toErrorResponse: vi.fn() }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    taskStatusOption: { findUnique: h.findUnique },
    task: { count: h.count },
    $transaction: (callback: (tx: typeof h.tx) => unknown) => callback(h.tx),
  },
}));

const { DELETE } = await import("@/app/api/task-statuses/[statusId]/route");

const remove = (statusId: string) =>
  DELETE(new Request("http://localhost", { method: "DELETE", body: JSON.stringify({ replacementId: "ACTIVE" }) }), {
    params: Promise.resolve({ statusId }),
  });

beforeEach(() => {
  vi.clearAllMocks();
  h.count.mockResolvedValue(0);
  h.findUnique.mockImplementation(async ({ where }: { where: { id: string } }) => ({ id: where.id, isComplete: where.id === "COMPLETE" }));
});

describe("DELETE /api/task-statuses/[statusId]", () => {
  it("refuses to delete Next Up, even with a replacement chosen", async () => {
    const response = await remove("NEXT_UP");

    expect(response.status).toBe(403);
    expect((await response.json()).error).toContain("rename");
    expect(h.tx.taskStatusOption.delete).not.toHaveBeenCalled();
  });

  it("still refuses to delete the complete status", async () => {
    expect((await remove("COMPLETE")).status).toBe(403);
  });

  it("still deletes any other status", async () => {
    expect((await remove("ON_HOLD")).status).toBe(200);
    expect(h.tx.taskStatusOption.delete).toHaveBeenCalledWith({ where: { id: "ON_HOLD" } });
  });
});
