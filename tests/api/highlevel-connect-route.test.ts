import { beforeEach, describe, expect, it, vi } from "vitest";

// Saving a different Location ID means the cached calls and messages came from
// another account, so they are cleared. Saving only a new token must clear
// nothing: first-time vs repeat callers depends on those rows.

const h = vi.hoisted(() => ({
  steps: [] as string[],
  findConnection: vi.fn(),
  sync: vi.fn(),
  verify: vi.fn(),
}));

function record(step: string) {
  return vi.fn(async () => {
    h.steps.push(step);
    return {};
  });
}

const prismaMock = vi.hoisted(() => ({ value: {} as Record<string, unknown> }));
vi.mock("@/lib/prisma", () => ({
  prisma: new Proxy({}, { get: (_target, key: string) => prismaMock.value[key] }),
}));
vi.mock("@/lib/auth", () => ({ auth: async () => ({ user: { id: "u1", name: "Sam" } }) }));
vi.mock("@/lib/activity-log", () => ({ logActivity: vi.fn() }));
vi.mock("@/lib/credential-crypto", () => ({ encryptSecret: (value: string) => value }));
vi.mock("@/lib/permissions", () => ({
  requireCapability: vi.fn(),
  requireClientAccess: vi.fn(),
  toErrorResponse: vi.fn(),
}));
vi.mock("@/lib/highlevel", () => ({ syncClientConversations: h.sync, verifyHighLevelConnection: h.verify }));

const { POST, DELETE } = await import("@/app/api/clients/[clientId]/highlevel/route");

const ctx = { params: Promise.resolve({ clientId: "client-a" }) };
const connect = (locationId: string) =>
  POST(
    new Request("http://localhost/x", { method: "POST", body: JSON.stringify({ locationId, token: "new-token" }) }),
    ctx,
  );

beforeEach(() => {
  h.steps = [];
  h.findConnection.mockReset().mockResolvedValue(null);
  h.verify.mockReset().mockResolvedValue(undefined);
  h.sync.mockReset().mockImplementation(async () => {
    h.steps.push("backfill");
  });
  prismaMock.value = {
    client: { findUnique: async () => ({ name: "Client A" }) },
    clientHighLevelConnection: {
      findUnique: h.findConnection,
      upsert: record("save connection"),
      delete: record("delete connection"),
    },
    conversationMessage: { deleteMany: record("clear messages") },
    highLevelCallSummary: { deleteMany: record("clear calls") },
    $transaction: (steps: Promise<unknown>[]) => Promise.all(steps),
  };
});

describe("POST /api/clients/[clientId]/highlevel", () => {
  it("clears this client's cached rows before the backfill when the location changes", async () => {
    h.findConnection.mockResolvedValue({ locationId: "loc-of-client-b" });
    expect((await connect("loc-of-client-a")).status).toBe(201);
    expect(h.steps).toEqual(["clear messages", "clear calls", "save connection", "backfill"]);
    const messages = prismaMock.value.conversationMessage as { deleteMany: ReturnType<typeof vi.fn> };
    const calls = prismaMock.value.highLevelCallSummary as { deleteMany: ReturnType<typeof vi.fn> };
    expect(messages.deleteMany).toHaveBeenCalledWith({ where: { clientId: "client-a" } });
    expect(calls.deleteMany).toHaveBeenCalledWith({ where: { clientId: "client-a" } });
  });

  it("clears nothing when only the token changes", async () => {
    h.findConnection.mockResolvedValue({ locationId: "loc-1" });
    await connect("loc-1");
    expect(h.steps).toEqual(["save connection", "backfill"]);
  });

  it("clears nothing on a first connect", async () => {
    await connect("loc-1");
    expect(h.steps).toEqual(["save connection", "backfill"]);
  });

  it("clears nothing when HighLevel refuses the new location", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    h.findConnection.mockResolvedValue({ locationId: "loc-1" });
    h.verify.mockRejectedValue(new Error("no"));
    expect((await connect("loc-2")).status).toBe(400);
    expect(h.steps).toEqual([]);
  });
});

it("DELETE keeps the call history", async () => {
  h.findConnection.mockResolvedValue({ locationId: "loc-1" });
  await DELETE(new Request("http://localhost/x", { method: "DELETE" }), ctx);
  expect(h.steps).not.toContain("clear calls");
});
