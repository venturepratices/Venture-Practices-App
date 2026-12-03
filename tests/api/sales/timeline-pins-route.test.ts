import { beforeEach, describe, expect, it, vi } from "vitest";

const leadFind = vi.fn();
const dealFind = vi.fn();
vi.mock("@/lib/prisma", () => ({
  prisma: { salesLead: { findFirst: (...a: unknown[]) => leadFind(...a) }, salesDeal: { findFirst: (...a: unknown[]) => dealFind(...a) } },
}));
const pinEvent = vi.fn();
const unpinEvent = vi.fn();
vi.mock("@/lib/sales/timeline-pins", () => ({
  pinEvent: (...a: unknown[]) => pinEvent(...a),
  unpinEvent: (...a: unknown[]) => unpinEvent(...a),
}));
const requireSalesActor = vi.fn();
vi.mock("@/lib/sales/actor", () => ({ requireSalesActor: (...a: unknown[]) => requireSalesActor(...a) }));

const pins = await import("@/app/api/sales/timeline/pins/route");
const unpin = await import("@/app/api/sales/timeline/pins/[kind]/[eventId]/route");

const actor = { userId: "u1" };
const post = (body: unknown) =>
  pins.POST(new Request("http://localhost/api/sales/timeline/pins", { method: "POST", body: JSON.stringify(body) }));
const good = { targetKind: "lead", targetId: "lead-1", eventKind: "note", eventId: "n1" };

beforeEach(() => {
  requireSalesActor.mockReset().mockResolvedValue(actor);
  leadFind.mockReset().mockResolvedValue({ id: "lead-1" });
  dealFind.mockReset().mockResolvedValue({ id: "deal-1" });
  pinEvent.mockReset().mockResolvedValue(undefined);
  unpinEvent.mockReset().mockResolvedValue(undefined);
});

describe("timeline pin routes", () => {
  it("POST with an invalid targetKind is a 400 with a reason", async () => {
    const res = await post({ ...good, targetKind: "contact" });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/lead or deal/i);
    expect(pinEvent).not.toHaveBeenCalled();
  });

  it("POST to an invisible lead is a 404", async () => {
    leadFind.mockResolvedValue(null);
    const res = await post(good);
    expect(res.status).toBe(404);
    expect(pinEvent).not.toHaveBeenCalled();
  });

  it("POST twice succeeds both times (pinning is idempotent)", async () => {
    expect((await post(good)).status).toBe(200);
    expect((await post(good)).status).toBe(200);
    expect(pinEvent).toHaveBeenCalledTimes(2);
    expect(pinEvent).toHaveBeenCalledWith(actor, { kind: "lead", id: "lead-1" }, { eventKind: "note", eventId: "n1" });
  });

  it("DELETE of an already-unpinned event is a 200", async () => {
    const res = await unpin.DELETE(
      new Request("http://localhost/api/sales/timeline/pins/note/n1?targetKind=deal&targetId=deal-1", { method: "DELETE" }),
      { params: Promise.resolve({ kind: "note", eventId: "n1" }) },
    );
    expect(res.status).toBe(200);
    expect(unpinEvent).toHaveBeenCalledWith(actor, { kind: "deal", id: "deal-1" }, { eventKind: "note", eventId: "n1" });
  });
});
