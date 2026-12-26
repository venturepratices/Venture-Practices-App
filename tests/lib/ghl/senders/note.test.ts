import { describe, expect, it, vi } from "vitest";

import { sendNote } from "@/lib/ghl/senders/note";

import { makeCtx, makeRow } from "../helpers";

function setup(note: Record<string, unknown> = {}) {
  const row = {
    body: "Spoke to the owner",
    archivedAt: null,
    ghlNoteId: null,
    dealId: "d1",
    leadId: null,
    personId: null,
    deal: { title: "Smile Dental", pipeline: { kind: "SALES" } },
    author: { ghlUserId: "u1" },
    ...note,
  };
  const salesNote = {
    findUnique: vi.fn(async () => row),
    findMany: vi.fn(async (_args: unknown) => [] as { ghlNoteId: string }[]),
    update: vi.fn(async () => ({})),
  };
  const salesDeal = {
    findUnique: vi.fn(async () => ({ ghlContactId: "c1", personId: "p1", person: { ghlContactId: "c1" }, convertedFromLead: null })),
  };
  return { ...makeCtx({ salesNote, salesDeal }), salesNote };
}

const payload = { after: { noteId: "n1" } };

describe("sendNote", () => {
  it("posts a deal note on the contact, prefixed with the deal title, and stores the note id", async () => {
    const { ctx, client, salesNote } = setup();
    client.post.mockResolvedValue({ note: { id: "gn1" } });
    await sendNote(makeRow("deal.note_added", "d1", payload), ctx);
    expect(client.post).toHaveBeenCalledWith("/contacts/c1/notes", { body: "[Smile Dental] Spoke to the owner", userId: "u1" });
    expect(salesNote.update).toHaveBeenCalledWith({ where: { id: "n1" }, data: { ghlNoteId: "gn1" } });
  });

  it("leaves out the user when the author has no HighLevel user id", async () => {
    const { ctx, client } = setup({ author: { ghlUserId: null } });
    await sendNote(makeRow("deal.note_added", "d1", payload), ctx);
    expect(client.post.mock.calls[0][1]).toEqual({ body: "[Smile Dental] Spoke to the owner" });
  });

  it("PUTs the new text on an edit", async () => {
    const { ctx, client } = setup({ ghlNoteId: "gn1", body: "Edited" });
    await sendNote(makeRow("note.edited", "d1", { before: { noteId: "n1", body: "Old" }, after: { noteId: "n1", body: "Edited" } }), ctx);
    expect(client.put).toHaveBeenCalledWith("/contacts/c1/notes/gn1", { body: "[Smile Dental] Edited" });
    expect(client.post).not.toHaveBeenCalled();
  });

  it("creates the note on an edit when it was never synced", async () => {
    const { ctx, client } = setup();
    client.get.mockResolvedValue({ notes: [] });
    await sendNote(makeRow("note.edited", "d1", payload), ctx);
    expect(client.post).toHaveBeenCalledOnce();
  });

  it("does not post twice when an earlier attempt already got a note id", async () => {
    const { ctx, client, salesNote } = setup();
    await sendNote(makeRow("deal.note_added", "d1", payload, { ghlResponse: { note: { id: "earlier" } } }), ctx);
    expect(client.post).not.toHaveBeenCalled();
    expect(salesNote.update).toHaveBeenCalledWith({ where: { id: "n1" }, data: { ghlNoteId: "earlier" } });
  });

  describe("when HighLevel may already have the note", () => {
    const retried = { attempts: 1, lastAttemptAt: new Date() };

    it("a retry finds the note a timed-out call did save, and links it instead of posting again", async () => {
      const { ctx, client, salesNote } = setup();
      client.get.mockResolvedValue({
        notes: [
          { id: "other", body: "Something else" },
          { id: "saved", body: "<p>[Smile Dental] Spoke to the owner</p>" },
        ],
      });
      expect(await sendNote(makeRow("deal.note_added", "d1", payload, retried), ctx)).toMatchObject({ ok: true });
      expect(client.get).toHaveBeenCalledWith("/contacts/c1/notes");
      expect(client.post).not.toHaveBeenCalled();
      expect(salesNote.update).toHaveBeenCalledWith({ where: { id: "n1" }, data: { ghlNoteId: "saved" } });
    });

    it("a retry posts when the note is not there, or the match belongs to another note in the app", async () => {
      const { ctx, client, salesNote } = setup();
      client.get.mockResolvedValue({ notes: [{ id: "twin", body: "[Smile Dental] Spoke to the owner" }] });
      salesNote.findMany.mockResolvedValue([{ ghlNoteId: "twin" }]);
      await sendNote(makeRow("deal.note_added", "d1", payload, retried), ctx);
      expect(client.post).toHaveBeenCalledOnce();
    });

    it("sends nothing, and tries later, when HighLevel cannot say what is there", async () => {
      const { ctx, client } = setup();
      client.get.mockResolvedValue({ message: "unexpected" });
      expect(await sendNote(makeRow("deal.note_added", "d1", payload, retried), ctx)).toMatchObject({ ok: false, retryable: true });
      expect(client.post).not.toHaveBeenCalled();
    });

    it("an edit finds the note under its old text and updates it", async () => {
      const { ctx, client } = setup({ body: "Edited" });
      client.get.mockResolvedValue({ notes: [{ id: "saved", body: "[Smile Dental] Old" }] });
      await sendNote(makeRow("note.edited", "d1", { before: { noteId: "n1", body: "Old" }, after: { noteId: "n1", body: "Edited" } }), ctx);
      expect(client.post).not.toHaveBeenCalled();
      expect(client.put).toHaveBeenCalledWith("/contacts/c1/notes/saved", { body: "[Smile Dental] Edited" });
    });

    it("a first try posts straight away, with no extra read", async () => {
      const { ctx, client } = setup();
      await sendNote(makeRow("deal.note_added", "d1", payload), ctx);
      expect(client.get).not.toHaveBeenCalled();
      expect(client.post).toHaveBeenCalledOnce();
    });
  });

  it("never sends a note on a delivery card, and still updates one HighLevel already holds", async () => {
    const deal = { title: "Smile Dental", pipeline: { kind: "DELIVERY" } };
    const fresh = setup({ deal });
    expect(await sendNote(makeRow("note.edited", "d1", payload), fresh.ctx)).toMatchObject({
      ok: true,
      response: { skipped: expect.stringContaining("Delivery") },
    });
    expect(fresh.client.get).not.toHaveBeenCalled();
    expect(fresh.client.post).not.toHaveBeenCalled();

    const known = setup({ deal, ghlNoteId: "gn1" });
    await sendNote(makeRow("note.edited", "d1", payload), known.ctx);
    expect(known.client.put).toHaveBeenCalledOnce();
  });

  it("leaves lead notes unprefixed", async () => {
    const { ctx, client } = setup({ dealId: null, leadId: "l1", deal: null });
    (ctx.prisma as unknown as Record<string, unknown>).salesLead = { findUnique: vi.fn(async () => ({ ghlContactId: "c5", personId: null, person: null })) };
    await sendNote(makeRow("lead.note_added", "l1", payload), ctx);
    expect(client.post.mock.calls[0][0]).toBe("/contacts/c5/notes");
    expect(client.post.mock.calls[0][1]).toMatchObject({ body: "Spoke to the owner" });
  });

  it("skips an organization note and a removed note", async () => {
    const org = setup({ dealId: null, deal: null });
    expect(await sendNote(makeRow("deal.note_added", "d1", payload), org.ctx)).toMatchObject({ response: { skipped: expect.stringContaining("organization") } });
    const removed = setup({ archivedAt: new Date() });
    expect(await sendNote(makeRow("note.edited", "d1", payload), removed.ctx)).toMatchObject({ response: { skipped: "note was removed" } });
  });
});
