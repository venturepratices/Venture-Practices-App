import { expect, it, vi } from "vitest";

// Gmail lookups made from a lead or deal are logged for traceability, but the
// outside agent door must not hand out who looked at whose email.

const h = vi.hoisted(() => ({ findMany: vi.fn<(args: { where: { entityType: unknown } }) => Promise<unknown[]>>(async () => []) }));

vi.mock("@/lib/prisma", () => ({ prisma: { activityLog: { findMany: h.findMany } } }));
vi.mock("@/lib/permissions", () => ({ hiddenPrivateTaskIds: async () => [], taskVisibilityFilter: () => ({}) }));
vi.mock("@/lib/task-status", () => ({ getCompleteStatusId: vi.fn() }));

const { listActivity } = await import("@/lib/agent-data");

it("leaves Gmail lookups and orders out of the agent's activity list", async () => {
  await listActivity({});

  expect(h.findMany.mock.calls[0][0].where.entityType).toEqual({ notIn: ["ClientOrder", "gmail"] });
});
