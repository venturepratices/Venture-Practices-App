import { z } from "zod";

import { prisma } from "@/lib/prisma";
import { SALES_MEMBER_WHERE, type SalesActor } from "@/lib/sales/access";
import type { SalesRequestMeta } from "@/lib/sales/audit";
import { HANDOFF_STAGES, MAILING_NUMBER_MAX, TITLE_MAX } from "@/lib/sales/constants";
import { findDealForEdit } from "@/lib/sales/deal-access";
import { recordDealAudit } from "@/lib/sales/deal-audit";
import { fail, type SalesFail } from "@/lib/sales/http";
import { lockNamesInTransaction } from "@/lib/sales/lead-intake";

// The handoff from a Sales deal to Client Delivery: one new card per mailing,
// in the stage the person picks, for the same practice, person and owner. The
// Sales deal stays where it is (its revenue is counted there); the card carries
// no value of its own. The whole change is one transaction with its history
// rows, and every check that can refuse runs before the first write.

type Meta = Partial<SalesRequestMeta>;
type HandoffDb = Pick<typeof prisma, "$transaction">;

/** The pipeline cards are handed off into: Client Delivery (seed-data.ts). */
export const HANDOFF_PIPELINE_KEY = "client-delivery";

const HANDOFF_STAGE_KEYS = [HANDOFF_STAGES[0].key, HANDOFF_STAGES[1].key] as const;

/** The Sales deal's custom values the card keeps, by field key. A field that is not set up (yet) is skipped. */
const COPIED_FIELD_KEYS = ["product", "how-would-you-like-to-start"] as const;

export const deliveryCardSchema = z.strictObject({
  stage: z.enum(HANDOFF_STAGE_KEYS, { error: "Pick a starting stage." }),
  mailingNumber: z
    .int({ error: `Pick a mailing number from 1 to ${MAILING_NUMBER_MAX}.` })
    .min(1, { error: `Pick a mailing number from 1 to ${MAILING_NUMBER_MAX}.` })
    .max(MAILING_NUMBER_MAX, { error: `Pick a mailing number from 1 to ${MAILING_NUMBER_MAX}.` }),
});

export type DeliveryCardInput = z.infer<typeof deliveryCardSchema>;
export type DeliveryCardResult = { ok: true; deal: { id: string } } | SalesFail;

const ALREADY_DELIVERY = "This deal is already a delivery card.";
const LOST_SOURCE = "A lost deal can't be handed off to Client Delivery.";
const NOT_A_SALES_DEAL = "Only a Sales deal can be handed off to Client Delivery.";
const OWNER_LOST_ACCESS = "The deal owner no longer has Sales access. Change the owner first.";
const NOT_SET_UP = "The Client Delivery pipeline isn't set up.";

/**
 * Makes one Client Delivery card from a Sales deal. Only the deal owner or an
 * admin may; the card is owned by the deal's owner. It is named after the
 * practice (else the person, else the deal) and "Mailing 01" to "Mailing 06",
 * and keeps the deal's Product and "How would you like to start?" answers.
 * Its value starts as the deal's value (editable on the card); never a monthly value.
 * History: a `created` row that names the deal it came from, and a
 * `field_changed` row for each value copied.
 */
export async function createDeliveryCard(
  actor: SalesActor,
  sourceDealId: string,
  input: DeliveryCardInput,
  meta: Meta,
  now: Date,
  db: HandoffDb = prisma,
): Promise<DeliveryCardResult> {
  return db.$transaction(async (tx): Promise<DeliveryCardResult> => {
    const found = await findDealForEdit(tx, actor, sourceDealId, {
      ownerId: true,
      title: true,
      status: true,
      valueCents: true,
      organizationId: true,
      personId: true,
      pipeline: { select: { kind: true } },
      organization: { select: { name: true } },
      person: { select: { name: true } },
    });
    if (!found.ok) return found;
    const source = found.deal;
    if (source.pipeline.kind === "DELIVERY") return fail(400, ALREADY_DELIVERY);
    // A Consulting deal has no mailings. The deal need not be open: a later mailing may come from a deal that is already won.
    if (source.pipeline.kind !== "SALES") return fail(400, NOT_A_SALES_DEAL);
    if (source.status === "LOST") return fail(400, LOST_SOURCE);

    const owner = await tx.teamMember.findFirst({ where: { id: source.ownerId, ...SALES_MEMBER_WHERE }, select: { id: true } });
    if (!owner) return fail(400, OWNER_LOST_ACCESS);

    const pipeline = await tx.salesPipeline.findFirst({
      where: { key: HANDOFF_PIPELINE_KEY, kind: "DELIVERY", archivedAt: null },
      select: { id: true },
    });
    if (!pipeline) return fail(400, NOT_SET_UP);
    const stage = await tx.salesStage.findFirst({
      where: { pipelineId: pipeline.id, key: input.stage, archivedAt: null },
      select: { id: true, name: true },
    });
    if (!stage) return fail(400, NOT_SET_UP);

    // Read before the first write. Only fields that are set up and used by Client Delivery are looked at.
    const fields = await tx.salesCustomField.findMany({
      where: { key: { in: [...COPIED_FIELD_KEYS] }, entity: "DEAL", archivedAt: null },
      select: { id: true, key: true, label: true, pipelineKeys: true },
    });
    const usable = fields.filter((field) => field.pipelineKeys.length === 0 || field.pipelineKeys.includes(HANDOFF_PIPELINE_KEY));
    const values =
      usable.length === 0
        ? []
        : await tx.salesCustomFieldValue.findMany({
            where: { dealId: sourceDealId, fieldId: { in: usable.map((field) => field.id) } },
            select: { fieldId: true, value: true },
          });

    const name = source.organization?.name ?? source.person?.name ?? source.title;
    const title = `${name.slice(0, TITLE_MAX - 20)} — Mailing ${String(input.mailingNumber).padStart(2, "0")}`;
    // One card per practice and mailing. The lock makes two handoffs for the same one take turns, so the second sees the first's card.
    await lockNamesInTransaction(tx, [`delivery-card:${source.organizationId ?? "-"}:${title}`]);
    const existing = await tx.salesDeal.findFirst({
      where: { pipelineId: pipeline.id, title, organizationId: source.organizationId, archivedAt: null },
      select: { id: true },
    });
    if (existing) return fail(409, `${title} already exists on the Client Delivery board.`);

    const row = {
      title,
      pipelineId: pipeline.id,
      stageId: stage.id,
      ownerId: source.ownerId,
      organizationId: source.organizationId,
      personId: source.personId,
      valueCents: source.valueCents,
      mrrCents: 0,
    };
    const card = await tx.salesDeal.create({ data: { ...row, stageEnteredAt: now }, select: { id: true } });
    await recordDealAudit(
      tx,
      actor,
      card.id,
      { action: "created", after: { ...row, stageName: stage.name, source: null, fromDealId: sourceDealId } },
      meta,
    );

    for (const { fieldId, value } of values) {
      const field = usable.find((candidate) => candidate.id === fieldId);
      if (!field) continue;
      await tx.salesCustomFieldValue.create({ data: { fieldId, dealId: card.id, value } });
      await recordDealAudit(
        tx,
        actor,
        card.id,
        {
          action: "field_changed",
          before: { fieldKey: field.key, label: field.label, value: null },
          after: { fieldKey: field.key, label: field.label, value },
        },
        meta,
      );
    }

    return { ok: true, deal: { id: card.id } };
  });
}
