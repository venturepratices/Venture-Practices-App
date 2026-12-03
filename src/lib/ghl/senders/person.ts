import {
  GHL_PATHS,
  contactForPerson,
  fail,
  guard,
  idOf,
  isUniqueViolation,
  ok,
  priorId,
  rememberCreate,
  skip,
  snapshotString,
  splitName,
  type Sender,
  type SyncContext,
} from "./shared";

async function loadPerson(ctx: SyncContext, personId: string) {
  return ctx.prisma.salesPerson.findUnique({
    where: { id: personId },
    select: {
      name: true,
      email: true,
      phone: true,
      ghlContactId: true,
      organization: { select: { name: true } },
      owner: { select: { ghlUserId: true } },
    },
  });
}

type LoadedPerson = NonNullable<Awaited<ReturnType<typeof loadPerson>>>;

/** The contact fields we own. Empty values are left out: HighLevel rejects a null email or phone. */
function contactFields(person: LoadedPerson) {
  const { firstName, lastName } = splitName(person.name);
  return {
    ...(firstName ? { firstName } : {}),
    ...(lastName ? { lastName } : {}),
    ...(person.email ? { email: person.email } : {}),
    ...(person.phone ? { phone: person.phone } : {}),
    ...(person.organization?.name ? { companyName: person.organization.name } : {}),
    ...(person.owner.ghlUserId ? { assignedTo: person.owner.ghlUserId } : {}),
  };
}

function mergedTag(keepName: string): string {
  const slug = keepName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return `sales-merged-into-${slug || "contact"}`;
}

/** Covers person.created, person.updated, person.organization_changed and person.merged. */
export const sendPerson: Sender = (row, ctx) =>
  guard(async () => {
    const person = await loadPerson(ctx, row.entityId);
    if (!person) return skip("person no longer exists");

    if (row.kind === "person.created") {
      const existing = person.ghlContactId ?? priorId(row, "contact");
      if (existing) {
        if (!person.ghlContactId) {
          await ctx.prisma.salesPerson.update({ where: { id: row.entityId }, data: { ghlContactId: existing } });
        }
        return ok(await ctx.client.put(GHL_PATHS.contact(existing), contactFields(person)));
      }
      if (!person.email && !person.phone) return skip("person has no email or phone");
      if (!ctx.config.locationId) return fail("no HighLevel location id configured");

      const response = await ctx.client.post("/contacts/upsert", { locationId: ctx.config.locationId, ...contactFields(person) });
      await rememberCreate(ctx, row, response);
      const created = idOf(response, "contact");
      if (!created) return fail("HighLevel returned no contact id");
      try {
        await ctx.prisma.salesPerson.update({ where: { id: row.entityId }, data: { ghlContactId: created } });
      } catch (error) {
        if (isUniqueViolation(error)) return fail("HighLevel matched a contact already linked to another person");
        throw error;
      }
      return ok(response);
    }

    const contact = await contactForPerson(ctx, row, row.entityId);
    if ("early" in contact) return contact.early;
    const path = GHL_PATHS.contact(contact.contactId);

    if (row.kind === "person.organization_changed") {
      // companyName is the DJ-approved carrier for the organization. UNCERTAIN whether the update endpoint accepts it; verify live.
      return ok(await ctx.client.put(path, { companyName: person.organization?.name ?? "" }));
    }

    if (row.kind === "person.merged") {
      const droppedId = snapshotString(row, "droppedId");
      const dropped = droppedId
        ? await ctx.prisma.salesPerson.findUnique({ where: { id: droppedId }, select: { ghlContactId: true } })
        : null;
      // HighLevel has no merge call: mark the loser's contact and bring the winner up to date.
      if (dropped?.ghlContactId && dropped.ghlContactId !== contact.contactId) {
        await ctx.client.post(GHL_PATHS.contactTags(dropped.ghlContactId), { tags: [mergedTag(person.name)] });
      }
      return ok(await ctx.client.put(path, contactFields(person)));
    }

    // person.updated
    return ok(await ctx.client.put(path, contactFields(person)));
  });
