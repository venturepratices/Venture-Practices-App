import { ok, skip, snapshotString, type Sender } from "./shared";

/** The same cap the contact merge uses. */
export const ORG_FAN_OUT_CAP = 500;

/**
 * HighLevel has no counterpart for an organization, so its name travels as each linked person's `companyName`.
 * A rename or merge fans out into one `person.organization_changed` row per linked person, which keeps every
 * request under the drain's rate limit and lets a failure retry on its own instead of redoing all of them.
 */
export const sendOrganization: Sender = async (row, ctx) => {
  if (row.kind === "organization.created") {
    return skip("no HighLevel counterpart: the name reaches HighLevel through each person's company");
  }

  const org = await ctx.prisma.salesOrganization.findUnique({ where: { id: row.entityId }, select: { id: true } });
  if (!org) return skip("organization no longer exists");

  const people = await ctx.prisma.salesPerson.findMany({
    where: { organizationId: row.entityId, ghlContactId: { not: null }, mergedIntoId: null, archivedAt: null },
    select: { id: true },
    orderBy: { createdAt: "asc" },
    take: ORG_FAN_OUT_CAP,
  });
  if (people.length === 0) return skip("no linked people in HighLevel");

  const { count } = await ctx.prisma.ghlSyncOutbox.createMany({
    data: people.map((person) => ({
      kind: "person.organization_changed",
      entityType: "SalesPerson",
      entityId: person.id,
      payload: { before: null, after: { organizationId: row.entityId }, fanOutOf: row.id },
      idempotencyKey: `person.organization_changed:${person.id}:fanout:${row.id}`,
    })),
    skipDuplicates: true,
  });
  const droppedId = snapshotString(row, "droppedId");
  return ok({ fannedOut: count, ...(droppedId ? { mergedFrom: droppedId } : {}) });
};
