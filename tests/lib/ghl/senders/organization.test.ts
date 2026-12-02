import { describe, expect, it, vi } from "vitest";

import { ORG_FAN_OUT_CAP, sendOrganization } from "@/lib/ghl/senders/organization";

import { makeCtx, makeRow } from "../helpers";

function setup(people: Array<{ id: string }>, orgExists = true) {
  const salesOrganization = { findUnique: vi.fn(async () => (orgExists ? { id: "o1" } : null)) };
  const salesPerson = { findMany: vi.fn(async (_args: unknown) => people) };
  const made = makeCtx({ salesOrganization, salesPerson });
  made.outbox.createMany.mockImplementation(async (args: unknown) => ({ count: (args as { data: unknown[] }).data.length }));
  return { ...made, salesPerson };
}

describe("sendOrganization", () => {
  it("does not send a new organization on its own", async () => {
    const { ctx, client, outbox } = setup([]);
    expect(await sendOrganization(makeRow("organization.created", "o1"), ctx)).toMatchObject({ ok: true, response: { skipped: expect.any(String) } });
    expect(client.put).not.toHaveBeenCalled();
    expect(outbox.createMany).not.toHaveBeenCalled();
  });

  it("fans a rename out into one person.organization_changed row per linked HighLevel contact", async () => {
    const { ctx, outbox, client, salesPerson } = setup([{ id: "p1" }, { id: "p2" }]);
    const result = await sendOrganization(makeRow("organization.updated", "o1"), ctx);

    expect(result).toEqual({ ok: true, response: { fannedOut: 2 } });
    expect(client.put).not.toHaveBeenCalled();
    expect(salesPerson.findMany.mock.calls[0][0]).toMatchObject({
      where: { organizationId: "o1", ghlContactId: { not: null }, mergedIntoId: null, archivedAt: null },
      take: ORG_FAN_OUT_CAP,
    });
    const args = outbox.createMany.mock.calls[0][0] as { data: Array<Record<string, unknown>>; skipDuplicates: boolean };
    expect(args.skipDuplicates).toBe(true);
    expect(args.data.map((d) => [d.kind, d.entityType, d.entityId])).toEqual([
      ["person.organization_changed", "SalesPerson", "p1"],
      ["person.organization_changed", "SalesPerson", "p2"],
    ]);
    // Keyed on the fan-out row, so a retry of this row cannot double the queue.
    expect(args.data[0].idempotencyKey).toBe("person.organization_changed:p1:fanout:row1");
  });

  it("fans a merge out the same way and names the dropped organization", async () => {
    const { ctx } = setup([{ id: "p1" }]);
    const result = await sendOrganization(makeRow("organization.merged", "o1", { after: { droppedId: "o2" } }), ctx);
    expect(result).toEqual({ ok: true, response: { fannedOut: 1, mergedFrom: "o2" } });
  });

  it("skips when nobody linked is in HighLevel or the organization is gone", async () => {
    const empty = setup([]);
    expect(await sendOrganization(makeRow("organization.updated", "o1"), empty.ctx)).toMatchObject({ response: { skipped: expect.any(String) } });
    const gone = setup([{ id: "p1" }], false);
    expect(await sendOrganization(makeRow("organization.updated", "o1"), gone.ctx)).toMatchObject({ response: { skipped: "organization no longer exists" } });
  });
});
