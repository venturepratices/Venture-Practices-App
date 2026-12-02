import {
  GHL_PATHS,
  contactForDeal,
  contactForLead,
  contactForPerson,
  guard,
  idOf,
  ok,
  priorId,
  rememberCreate,
  skip,
  snapshotString,
  type ContactRef,
  type Sender,
  fail,
} from "./shared";

/**
 * Covers `note.edited` and, via the deal and lead senders, `*.note_added`.
 * HighLevel notes hang under a contact, so a deal note is prefixed with the deal title to stay findable there.
 */
export const sendNote: Sender = (row, ctx) =>
  guard(async () => {
    const noteId = snapshotString(row, "noteId");
    if (!noteId) return fail("outbox row has no note id");

    const note = await ctx.prisma.salesNote.findUnique({
      where: { id: noteId },
      select: {
        body: true,
        archivedAt: true,
        ghlNoteId: true,
        dealId: true,
        leadId: true,
        personId: true,
        deal: { select: { title: true } },
        author: { select: { ghlUserId: true } },
      },
    });
    if (!note) return skip("note no longer exists");
    if (note.archivedAt) return skip("note was removed");

    let contact: ContactRef;
    if (note.dealId) contact = await contactForDeal(ctx, row, note.dealId);
    else if (note.leadId) contact = await contactForLead(ctx, row, note.leadId);
    else if (note.personId) contact = await contactForPerson(ctx, row, note.personId);
    else return skip("organization notes are not synced");
    if ("early" in contact) return contact.early;

    const body = note.deal ? `[${note.deal.title}] ${note.body}` : note.body;

    if (note.ghlNoteId) {
      return ok(await ctx.client.put(GHL_PATHS.contactNote(contact.contactId, note.ghlNoteId), { body }));
    }

    const earlier = priorId(row, "note");
    if (earlier) {
      await ctx.prisma.salesNote.update({ where: { id: noteId }, data: { ghlNoteId: earlier } });
      return ok(row.ghlResponse);
    }

    const response = await ctx.client.post(GHL_PATHS.contactNotes(contact.contactId), {
      body,
      ...(note.author.ghlUserId ? { userId: note.author.ghlUserId } : {}),
    });
    await rememberCreate(ctx, row, response);
    const created = idOf(response, "note");
    if (created) await ctx.prisma.salesNote.update({ where: { id: noteId }, data: { ghlNoteId: created } });
    return ok(response);
  });
