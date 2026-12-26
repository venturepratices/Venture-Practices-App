import { expect, it, vi } from "vitest";

// Deleting a project archives its tasks and logs each one. A private task's
// title must not go into that log: everyone with the activity log reads it.

const h = vi.hoisted(() => ({ findUnique: vi.fn(), logActivity: vi.fn() }));

vi.mock("@/lib/auth", () => ({ auth: async () => ({ user: { id: "member-1", name: "Staff Member" } }) }));
vi.mock("@/lib/prisma", () => ({ prisma: { workflowInstance: { findUnique: h.findUnique } } }));
vi.mock("@/lib/archive", () => ({ archiveWorkflowInstance: vi.fn() }));
vi.mock("@/lib/activity-log", () => ({ logActivity: h.logActivity }));
vi.mock("@/lib/permissions", () => ({
  requireClientAccess: vi.fn(),
  requireCapability: vi.fn(),
  taskVisibilityFilter: vi.fn(),
  toErrorResponse: vi.fn(),
}));

const { DELETE } = await import("@/app/api/workflows/[instanceId]/route");

it("logs a deleted project's private task without its title, and a public one with it", async () => {
  const tasks = [
    { id: "task-1", title: "Salary review", clientId: null, isPrivate: true },
    { id: "task-2", title: "Write the newsletter", clientId: null, isPrivate: false },
  ];
  // Returns only the task fields the route asks for, as the database would.
  h.findUnique.mockImplementation(async ({ include }: { include: { tasks: { select: Record<string, boolean> } } }) => ({
    id: "project-1",
    name: "Website",
    clientId: null,
    client: null,
    tasks: tasks.map((task) => Object.fromEntries(Object.entries(task).filter(([field]) => include.tasks.select[field]))),
  }));

  const response = await DELETE(new Request("https://app.example.com/x", { method: "DELETE" }), {
    params: Promise.resolve({ instanceId: "project-1" }),
  });

  expect(response.status).toBe(200);
  const entries = h.logActivity.mock.calls.map(([entry]) => entry);
  expect(entries[0]).toMatchObject({
    entityId: "task-1",
    entityLabel: "Private task",
    description: "Staff Member archived a private task",
  });
  expect(entries[1]).toMatchObject({ entityId: "task-2", entityLabel: "Write the newsletter" });
  expect(JSON.stringify(entries)).not.toContain("Salary");
});
