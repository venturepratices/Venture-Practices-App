import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));
const requireSalesActor = vi.fn();
const chargeBotRows = vi.fn();
vi.mock("@/lib/sales/actor", () => ({
  requireSalesActor: (...a: unknown[]) => requireSalesActor(...a),
  chargeBotRows: (...a: unknown[]) => chargeBotRows(...a),
}));
const loadTimelineV2 = vi.fn();
vi.mock("@/lib/sales/timeline-v2", () => ({ loadTimelineV2: (...a: unknown[]) => loadTimelineV2(...a) }));

const route = await import("@/app/api/sales/leads/[leadId]/timeline-v2/route");
const { PermissionError } = await import("@/lib/permissions");

const ctx = { params: Promise.resolve({ leadId: "lead-1" }) };
const get = (qs = "") => route.GET(new Request(`http://localhost/api/sales/leads/lead-1/timeline-v2${qs}`), ctx);
const actor = { userId: "u1" };

beforeEach(() => {
  requireSalesActor.mockReset().mockResolvedValue(actor);
  chargeBotRows.mockReset();
  loadTimelineV2.mockReset();
});

describe("GET /api/sales/leads/[leadId]/timeline-v2", () => {
  it("404s when the actor cannot see the lead", async () => {
    loadTimelineV2.mockResolvedValue(null);
    const res = await get();
    expect(res.status).toBe(404);
    expect(chargeBotRows).not.toHaveBeenCalled();
  });

  it("returns the full first page", async () => {
    const page = { events: [{ id: "e1" }], nextCursor: null, pins: [], team: [], snapshot: { a: 1 }, journey: { b: 2 }, nextUp: { c: 3 } };
    loadTimelineV2.mockResolvedValue(page);
    const res = await get();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(page);
    expect(loadTimelineV2).toHaveBeenCalledWith(actor, { kind: "lead", id: "lead-1" }, null);
    expect(chargeBotRows).toHaveBeenCalledWith(actor, 1);
  });

  it("passes the cursor and returns null extras on a later page", async () => {
    const page = { events: [], nextCursor: null, pins: null, team: null, snapshot: null, journey: null, nextUp: null };
    loadTimelineV2.mockResolvedValue(page);
    const at = new Date("2026-01-01T00:00:00.000Z").toISOString();
    const res = await get(`?at=${encodeURIComponent(at)}&id=abc`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.snapshot).toBeNull();
    expect(body.journey).toBeNull();
    expect(body.nextUp).toBeNull();
    expect(loadTimelineV2.mock.calls[0][2]).toEqual({ at, id: "abc" });
  });

  it("rejects an actor without the read scope", async () => {
    requireSalesActor.mockRejectedValue(new PermissionError(403, "Forbidden"));
    const res = await get();
    expect(res.status).toBe(403);
    expect(loadTimelineV2).not.toHaveBeenCalled();
  });
});
