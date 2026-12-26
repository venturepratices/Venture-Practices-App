import { beforeEach, describe, expect, it, vi } from "vitest";

// The Calls page needs canViewConversations. The CSV export and the stats API
// hand out the same data, so they must ask for the same permission.

class FakePermissionError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

const h = vi.hoisted(() => ({
  requireCapability: vi.fn(),
  loadCallsForExport: vi.fn(),
  getCallsStatsForWindow: vi.fn(),
  clientAccess: vi.fn(),
}));

vi.mock("@/lib/permissions", () => ({
  requireCapability: h.requireCapability,
  // A signed-in person without the permission: requireUser alone lets them in.
  requireUser: async () => ({ userId: "u1", isAdmin: false, allClientsAccess: false }),
  toErrorResponse: (error: unknown) => {
    if (error instanceof FakePermissionError) {
      return Response.json({ error: error.message }, { status: error.status });
    }
    throw error;
  },
}));
vi.mock("@/lib/prisma", () => ({ prisma: { clientAccess: { findMany: h.clientAccess } } }));
vi.mock("@/lib/calls/data", () => ({ loadCallsForExport: h.loadCallsForExport }));
vi.mock("@/lib/highlevel-calls", () => ({ getCallsStatsForWindow: h.getCallsStatsForWindow }));

const exportRoute = await import("@/app/api/calls/export/route");
const statsRoute = await import("@/app/api/calls/stats/route");

beforeEach(() => {
  vi.resetAllMocks();
  h.requireCapability.mockResolvedValue({ userId: "u1", isAdmin: false, allClientsAccess: false });
  h.clientAccess.mockResolvedValue([{ clientId: "client-a" }]);
  h.loadCallsForExport.mockResolvedValue([]);
  h.getCallsStatsForWindow.mockResolvedValue({});
});

describe.each([
  ["export", exportRoute, "http://localhost/api/calls/export?range=90d"],
  ["stats", statsRoute, "http://localhost/api/calls/stats"],
])("GET /api/calls/%s", (_name, route, url) => {
  it("403s someone without the conversations permission, and loads nothing", async () => {
    h.requireCapability.mockRejectedValue(new FakePermissionError(403, "You don't have access to this."));
    const res = await route.GET(new Request(url));
    expect(res.status).toBe(403);
    expect(h.requireCapability).toHaveBeenCalledWith("canViewConversations");
    expect(h.loadCallsForExport).not.toHaveBeenCalled();
    expect(h.getCallsStatsForWindow).not.toHaveBeenCalled();
  });

  it("answers someone who has it", async () => {
    expect((await route.GET(new Request(url))).status).toBe(200);
  });
});

it("stats: asking only for a client the person can't see passes an empty list, not 'all'", async () => {
  await statsRoute.GET(new Request("http://localhost/api/calls/stats?clientIds=client-b"));
  expect(h.getCallsStatsForWindow.mock.calls[0][0].clientIds).toEqual([]);
});

it("export: a formula in a caller name comes out as plain text", async () => {
  h.loadCallsForExport.mockResolvedValue([
    { lastCallAt: null, contactName: "=1+1", callerPhone: "+17045550100", clientName: "A", callerType: "first" },
  ]);
  const csv = await (await exportRoute.GET(new Request("http://localhost/api/calls/export"))).text();
  expect(csv.split("\n")[1]).toBe(",'=1+1,+17045550100,A,,,,,first");
});
