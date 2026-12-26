import { describe, expect, it, vi } from "vitest";

import { sendLead } from "@/lib/ghl/senders/lead";

import { makeCtx, makeRow } from "../helpers";

function setup(lead: Record<string, unknown> = {}, extraDb: Record<string, unknown> = {}) {
  const row = {
    source: "Referral",
    status: "OPEN",
    archivedAt: null,
    ghlContactId: "c1",
    personId: "p1",
    person: { ghlContactId: "c1" },
    owner: { ghlUserId: "u1" },
    ...lead,
  };
  const salesLead = { findUnique: vi.fn(async () => row), update: vi.fn(async () => ({})) };
  const salesPerson = { findUnique: vi.fn(async () => ({ ghlContactId: "pc1", email: "a@b.co", phone: null })) };
  const salesDeal = { findUnique: vi.fn(async () => ({ ghlOpportunityId: null })) };
  return { ...makeCtx({ salesLead, salesPerson, salesDeal, ...extraDb }), salesLead, salesDeal };
}

describe("sendLead", () => {
  it("updates the source on the contact", async () => {
    const { ctx, client } = setup();
    await sendLead(makeRow("lead.updated", "l1"), ctx);
    expect(client.put).toHaveBeenCalledWith("/contacts/c1", { source: "Referral" });
  });

  it("assigns the owner, or skips without a HighLevel user", async () => {
    const mapped = setup();
    await sendLead(makeRow("lead.owner_changed", "l1"), mapped.ctx);
    expect(mapped.client.put).toHaveBeenCalledWith("/contacts/c1", { assignedTo: "u1" });

    const unmapped = setup({ owner: { ghlUserId: null } });
    expect(await sendLead(makeRow("lead.owner_changed", "l1"), unmapped.ctx)).toMatchObject({ ok: true, response: { skipped: expect.any(String) } });
  });

  it("tags the contact when a lead is archived or deleted, never deleting it", async () => {
    const { ctx, client } = setup({ status: "ARCHIVED" });
    await sendLead(makeRow("lead.archived", "l1"), ctx);
    await sendLead(makeRow("lead.deleted", "l1"), ctx);
    expect(client.post).toHaveBeenCalledTimes(2);
    expect(client.post).toHaveBeenCalledWith("/contacts/c1/tags", { tags: ["sales-archived"] });
    expect(client.delete).not.toHaveBeenCalled();
  });

  it("removes the tag when a lead is restored", async () => {
    const { ctx, client } = setup();
    await sendLead(makeRow("lead.restored", "l1"), ctx);
    expect(client.delete).toHaveBeenCalledWith("/contacts/c1/tags", { tags: ["sales-archived"] });
  });

  it("a late retry does not undo a newer archive or restore", async () => {
    const restored = setup({ status: "OPEN" });
    expect(await sendLead(makeRow("lead.archived", "l1", {}, { attempts: 1 }), restored.ctx)).toMatchObject({
      ok: true,
      response: { skipped: "lead is no longer archived" },
    });
    expect(restored.client.post).not.toHaveBeenCalled();

    for (const now of [{ status: "ARCHIVED" }, { archivedAt: new Date() }]) {
      const archived = setup(now);
      expect(await sendLead(makeRow("lead.restored", "l1", {}, { attempts: 1 }), archived.ctx)).toMatchObject({
        ok: true,
        response: { skipped: "lead is archived again" },
      });
      expect(archived.client.delete).not.toHaveBeenCalled();
    }
  });

  it("writes a mapped custom field to the contact", async () => {
    const { ctx, client } = setup();
    await sendLead(makeRow("lead.field_changed", "l1", { after: { fieldKey: "zip", value: "90210" } }), ctx);
    expect(client.put).toHaveBeenCalledWith("/contacts/c1", { customFields: [{ id: "cf1", fieldValue: "90210" }] });
  });

  it("makes a lead created in the app a contact via its person and stores the id", async () => {
    const { ctx, client, salesLead } = setup({ ghlContactId: null, person: { ghlContactId: null } });
    await sendLead(makeRow("lead.created", "l1"), ctx);
    expect(salesLead.update).toHaveBeenCalledWith({ where: { id: "l1" }, data: { ghlContactId: "pc1" } });
    expect(client.put).toHaveBeenCalledWith("/contacts/pc1", { source: "Referral", assignedTo: "u1" });
  });

  it("skips lead.created for a lead that already came from HighLevel", async () => {
    const { ctx, client } = setup();
    expect(await sendLead(makeRow("lead.created", "l1"), ctx)).toMatchObject({ ok: true, response: { skipped: expect.any(String) } });
    expect(client.put).not.toHaveBeenCalled();
  });

  it("relinks the stored contact when the lead's person changes", async () => {
    const { ctx, client, salesLead } = setup();
    await sendLead(makeRow("lead.contact_changed", "l1"), ctx);
    expect(salesLead.update).toHaveBeenCalledWith({ where: { id: "l1" }, data: { ghlContactId: "pc1" } });
    expect(client.put).not.toHaveBeenCalled();
  });

  it("queues the deal's create on conversion when the deal is not in HighLevel yet", async () => {
    const { ctx, outbox } = setup();
    const result = await sendLead(makeRow("lead.converted", "l1", { after: { dealId: "d1" } }), ctx);
    expect(result).toMatchObject({ ok: true });
    expect(outbox.create.mock.calls[0][0]).toMatchObject({ data: { kind: "deal.created", entityId: "d1" } });
  });

  it("waits for the contact when the lead has none yet", async () => {
    const { ctx, outbox } = setup(
      { ghlContactId: null, person: { ghlContactId: null } },
      { salesPerson: { findUnique: vi.fn(async () => ({ ghlContactId: null, email: "a@b.co", phone: null })) } },
    );
    const result = await sendLead(makeRow("lead.updated", "l1"), ctx);
    expect(result).toEqual({ ok: false, retryable: true, error: "awaiting contact create" });
    expect(outbox.create.mock.calls[0][0]).toMatchObject({ data: { kind: "person.created", entityId: "p1" } });
  });

  it("routes notes and activities to their senders", async () => {
    const salesNote = {
      findUnique: vi.fn(async () => ({ body: "hi", archivedAt: null, ghlNoteId: null, dealId: null, leadId: "l1", personId: null, deal: null, author: { ghlUserId: null } })),
      update: vi.fn(async () => ({})),
    };
    const { ctx, client } = setup({}, { salesNote });
    client.post.mockResolvedValue({ note: { id: "n1" } });
    await sendLead(makeRow("lead.note_added", "l1", { after: { noteId: "n1" } }), ctx);
    expect(client.post).toHaveBeenCalledWith("/contacts/c1/notes", { body: "hi" });
  });
});
