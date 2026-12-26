import {
  DELIVERY_NOT_MIRRORED,
  GHL_PATHS,
  contactForDeal,
  contactForLead,
  contactForPerson,
  guard,
  idOf,
  listOnContact,
  mayAlreadyExist,
  ok,
  priorId,
  rememberCreate,
  sameText,
  skip,
  snapshot,
  snapshotString,
  type ContactRef,
  type Sender,
  type SyncContext,
  fail,
} from "./shared";

/** A note on the contact with one of these texts that no other note in the app is linked to, or null. */
async function findUnlinkedNote(ctx: SyncContext, contactId: string, bodies: string[]): Promise<string | null> {
  const notes = await listOnContact(ctx, GHL_PATHS.contactNotes(contactId), "notes");
  const ids = notes
    .filter((note) => bodies.some((body) => sameText(note.body, body)))
    .flatMap((note) => idOf(note, "note") ?? []);
  if (ids.length === 0) return null;
  const linked = await ctx.prisma.salesNote.findMany({ where: { ghlNoteId: { in: ids } }, select: { ghlNoteId: true } });
  return ids.find((id) => !linked.some((other) => other.ghlNoteId === id)) ?? null;
}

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
        deal: { select: { title: true, pipeline: { select: { kind: true } } } },
        author: { select: { ghlUserId: true } },
      },
    });
    if (!note) return skip("note no longer exists");
    if (note.archivedAt) return skip("note was removed");
    const earlier = note.ghlNoteId ? null : priorId(row, "note");
    // Nothing new goes over from a delivery card. A note HighLevel already holds, from when the deal was in Sales, stays in step.
    if (note.deal?.pipeline.kind === "DELIVERY" && !note.ghlNoteId && !earlier) return skip(DELIVERY_NOT_MIRRORED);

    let contact: ContactRef;
    if (note.dealId) contact = await contactForDeal(ctx, row, note.dealId);
    else if (note.leadId) contact = await contactForLead(ctx, row, note.leadId);
    else if (note.personId) contact = await contactForPerson(ctx, row, note.personId);
    else return skip("organization notes are not synced");
    if ("early" in contact) return contact.early;

    const inHighLevel = (text: string) => (note.deal ? `[${note.deal.title}] ${text}` : text);
    const body = inHighLevel(note.body);

    if (earlier) {
      await ctx.prisma.salesNote.update({ where: { id: noteId }, data: { ghlNoteId: earlier } });
      return ok(row.ghlResponse);
    }

    let ghlNoteId = note.ghlNoteId;
    if (!ghlNoteId && mayAlreadyExist(row)) {
      const oldText = snapshot(row, "before", "body");
      const bodies = typeof oldText === "string" ? [body, inHighLevel(oldText)] : [body];
      ghlNoteId = await findUnlinkedNote(ctx, contact.contactId, bodies);
      if (ghlNoteId) await ctx.prisma.salesNote.update({ where: { id: noteId }, data: { ghlNoteId } });
    }
    if (ghlNoteId) return ok(await ctx.client.put(GHL_PATHS.contactNote(contact.contactId, ghlNoteId), { body }));

    const response = await ctx.client.post(GHL_PATHS.contactNotes(contact.contactId), {
      body,
      ...(note.author.ghlUserId ? { userId: note.author.ghlUserId } : {}),
    });
    await rememberCreate(ctx, row, response);
    const created = idOf(response, "note");
    if (created) await ctx.prisma.salesNote.update({ where: { id: noteId }, data: { ghlNoteId: created } });
    return ok(response);
  });
