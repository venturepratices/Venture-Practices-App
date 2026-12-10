import { z } from "zod";

import { prisma } from "@/lib/prisma";
import type { SalesActor } from "@/lib/sales/access";
import { recordSalesAudit, type SalesRequestMeta } from "@/lib/sales/audit";
import {
  canEditContact,
  CONTACT_NOT_FOUND,
  NOT_YOUR_CONTACT,
  visibleOrganizationWhere,
  visiblePersonWhere,
} from "@/lib/sales/contact-access";
import type { ContactKind } from "@/lib/sales/contacts-query";
import { fail, type SalesFail } from "@/lib/sales/http";

// Archiving and restoring a person or an organization from its panel. Archive
// sets `archivedAt` and nothing else: the contact's deals, leads, notes and
// activities stay as they are, and the contact leaves the Contacts list and the
// pickers (every contact filter carries `archivedAt: null`). Restore clears it.
// Only the contact's owner or an admin may do either, and only while the viewer
// may see the contact (else "Contact not found."). One transaction holds the
// guarded write and its history row.

type Meta = Partial<SalesRequestMeta>;
type ArchiveContactResult = { ok: true } | SalesFail;

/** The archive route's body: true archives, false restores. */
export const contactArchiveSchema = z.strictObject({ archived: z.boolean({ error: "Invalid input." }) });

const CONTACT_SELECT = { ownerId: true, archivedAt: true } as const;

/**
 * Archives a live contact (`archived: true`) or restores an archived one
 * (`false`). Asking for the state the contact is already in is "Contact not
 * found.", as is losing a race to another request: the write repeats the state
 * it read, so it lands once and writes one history row. A merged contact stays
 * archived (it is never found here).
 */
export async function setContactArchived(
  actor: SalesActor,
  kind: ContactKind,
  contactId: string,
  archived: boolean,
  meta: Meta,
  now: Date,
): Promise<ArchiveContactResult> {
  // The state the contact must be in now: live to archive it, archived to restore it.
  const current = archived ? null : { not: null };

  return prisma.$transaction(async (tx): Promise<ArchiveContactResult> => {
    const contact =
      kind === "person"
        ? await tx.salesPerson.findFirst({
            where: { id: contactId, mergedIntoId: null, ...visiblePersonWhere(actor, "everyone"), archivedAt: current },
            select: CONTACT_SELECT,
          })
        : await tx.salesOrganization.findFirst({
            where: { id: contactId, mergedIntoId: null, ...visibleOrganizationWhere(actor, "everyone"), archivedAt: current },
            select: CONTACT_SELECT,
          });
    if (!contact) return fail(404, CONTACT_NOT_FOUND);
    // Refused with the 403 alone, as on a lead: no history row for it.
    if (!canEditContact(actor, contact)) return fail(403, NOT_YOUR_CONTACT);

    const where = { id: contactId, archivedAt: current, mergedIntoId: null };
    const data = { archivedAt: archived ? now : null };
    const { count } =
      kind === "person"
        ? await tx.salesPerson.updateMany({ where, data })
        : await tx.salesOrganization.updateMany({ where, data });
    // Another request archived or restored it first (a double click).
    if (count === 0) return fail(404, CONTACT_NOT_FOUND);

    await recordSalesAudit(
      tx,
      actor,
      {
        entityType: kind === "person" ? "SalesPerson" : "SalesOrganization",
        entityId: contactId,
        action: archived ? "archived" : "restored",
        before: { archivedAt: contact.archivedAt?.toISOString() ?? null },
        after: { archivedAt: archived ? now.toISOString() : null },
      },
      meta,
    );
    return { ok: true };
  });
}
