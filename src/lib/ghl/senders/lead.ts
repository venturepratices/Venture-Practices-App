import { sendActivity } from "./activity";
import { sendNote } from "./note";
import {
  GHL_PATHS,
  contactForLead,
  contactForPerson,
  customFieldEntry,
  enqueuePrecursor,
  fail,
  guard,
  ok,
  skip,
  snapshot,
  snapshotString,
  type Sender,
} from "./shared";

/**
 * A lead is a HighLevel contact: the intake webhook stores `ghlContactId` on it. Covers every lead.* kind.
 * HighLevel has no title field on a contact, so only the source, owner, tags and custom fields travel.
 */
export const sendLead: Sender = (row, ctx) =>
  guard(async () => {
    const lead = await ctx.prisma.salesLead.findUnique({
      where: { id: row.entityId },
      select: {
        source: true,
        status: true,
        archivedAt: true,
        ghlContactId: true,
        personId: true,
        owner: { select: { ghlUserId: true } },
      },
    });
    if (!lead) return skip("lead no longer exists");
    // A late retry must not undo a newer archive or restore. `archivedAt` is a deleted lead.
    const archivedNow = lead.status === "ARCHIVED" || lead.archivedAt !== null;
    if (row.kind === "lead.archived" && !archivedNow) return skip("lead is no longer archived");
    if (row.kind === "lead.restored" && archivedNow) return skip("lead is archived again");

    switch (row.kind) {
      case "lead.activity_added":
        return sendActivity(row, ctx);
      case "lead.note_added":
        return sendNote(row, ctx);
      case "lead.converted": {
        // The deal's own deal.created row normally exists already; make sure one is waiting if it does not.
        const dealId = snapshotString(row, "dealId");
        if (!dealId) return fail("outbox row has no deal id");
        const deal = await ctx.prisma.salesDeal.findUnique({ where: { id: dealId }, select: { ghlOpportunityId: true } });
        if (!deal) return skip("converted deal no longer exists");
        if (deal.ghlOpportunityId) return skip("deal is already in HighLevel");
        await enqueuePrecursor(ctx, row, "deal.created", "SalesDeal", dealId);
        return ok({ queued: "deal.created" });
      }
      case "lead.created": {
        if (lead.ghlContactId) return skip("lead already is a HighLevel contact");
        if (!lead.personId) return skip("lead has no person to make a contact from");
        const contact = await contactForPerson(ctx, row, lead.personId);
        if ("early" in contact) return contact.early;
        await ctx.prisma.salesLead.update({ where: { id: row.entityId }, data: { ghlContactId: contact.contactId } });
        return ok(
          await ctx.client.put(GHL_PATHS.contact(contact.contactId), {
            source: lead.source,
            ...(lead.owner.ghlUserId ? { assignedTo: lead.owner.ghlUserId } : {}),
          }),
        );
      }
      case "lead.contact_changed": {
        // The lead now points at another person, so its contact is that person's. No HighLevel call needed.
        if (!lead.personId) return skip("lead has no person");
        const contact = await contactForPerson(ctx, row, lead.personId);
        if ("early" in contact) return contact.early;
        await ctx.prisma.salesLead.update({ where: { id: row.entityId }, data: { ghlContactId: contact.contactId } });
        return ok({ relinkedTo: contact.contactId });
      }
    }

    const contact = await contactForLead(ctx, row, row.entityId);
    if ("early" in contact) return contact.early;
    const path = GHL_PATHS.contact(contact.contactId);

    switch (row.kind) {
      case "lead.updated":
        return ok(await ctx.client.put(path, { source: lead.source }));
      case "lead.owner_changed":
        if (!lead.owner.ghlUserId) return skip("lead owner has no HighLevel user id");
        return ok(await ctx.client.put(path, { assignedTo: lead.owner.ghlUserId }));
      case "lead.archived":
      case "lead.deleted":
        // Never DELETE the contact: HighLevel's delete cannot be undone and cascades to its opportunities.
        return ok(await ctx.client.post(GHL_PATHS.contactTags(contact.contactId), { tags: [ctx.config.tagForArchived] }));
      case "lead.restored":
        return ok(await ctx.client.delete(GHL_PATHS.contactTags(contact.contactId), { tags: [ctx.config.tagForArchived] }));
      case "lead.field_changed": {
        const fieldKey = snapshotString(row, "fieldKey");
        if (!fieldKey) return fail("outbox row has no field key");
        const value = snapshot(row, "after", "value");
        const entry = customFieldEntry(ctx.config, fieldKey, typeof value === "string" ? value : null);
        if (!entry) return skip(`custom field "${fieldKey}" is not mapped to HighLevel`);
        return ok(await ctx.client.put(path, { customFields: [entry] }));
      }
      default:
        return fail(`unknown lead kind ${row.kind}`);
    }
  });
