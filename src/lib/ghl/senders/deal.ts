import { GhlApiError } from "../client";
import { sendActivity } from "./activity";
import { sendNote } from "./note";
import {
  DELIVERY_NOT_MIRRORED,
  GHL_PATHS,
  contactForDeal,
  customFieldEntry,
  enqueuePrecursor,
  fail,
  guard,
  idOf,
  isUniqueViolation,
  listOnContact,
  mayAlreadyExist,
  ok,
  priorId,
  rememberCreate,
  sameText,
  skip,
  snapshot,
  snapshotString,
  type Sender,
  type SyncContext,
} from "./shared";

async function loadDeal(ctx: SyncContext, dealId: string) {
  return ctx.prisma.salesDeal.findUnique({
    where: { id: dealId },
    select: {
      id: true,
      title: true,
      valueCents: true,
      status: true,
      lostReason: true,
      expectedCloseDate: true,
      ghlOpportunityId: true,
      archivedAt: true,
      pipeline: { select: { key: true, kind: true } },
      stage: { select: { key: true } },
      owner: { select: { ghlUserId: true } },
      customValues: { select: { value: true, field: { select: { key: true } } } },
    },
  });
}

type LoadedDeal = NonNullable<Awaited<ReturnType<typeof loadDeal>>>;

function mappedPipeline(ctx: SyncContext, deal: LoadedDeal): { error: string } | { pipelineId: string; stageId: string } {
  const pipelineKey = deal.pipeline.key;
  const pipelineId = ctx.config.pipelineMap[pipelineKey]?.ghlPipelineId;
  const stageId = ctx.config.stageMap[`${pipelineKey}:${deal.stage.key}`]?.ghlStageId;
  if (!pipelineId) return { error: `pipeline "${pipelineKey}" is not mapped to HighLevel` };
  if (!stageId) return { error: `stage "${pipelineKey}:${deal.stage.key}" is not mapped to HighLevel` };
  return { pipelineId, stageId };
}

/** A lost reason HighLevel does not know is sent as a bare lost status; sync-health shows the gap. */
function lostReasonId(ctx: SyncContext, deal: LoadedDeal): string | undefined {
  if (!deal.lostReason) return undefined;
  const mapped = ctx.config.lostReasonMap[deal.lostReason]?.ghlLostReasonId;
  if (!mapped) console.warn(`ghl sync: lost reason "${deal.lostReason}" is not mapped; sending status=lost without a reason`);
  return mapped;
}

const dollars = (cents: number) => cents / 100;

async function storeOpportunity(ctx: SyncContext, deal: LoadedDeal, opportunityId: string, contactId: string) {
  try {
    await ctx.prisma.salesDeal.update({
      where: { id: deal.id },
      data: { ghlOpportunityId: opportunityId, ghlContactId: contactId },
    });
  } catch (error) {
    if (isUniqueViolation(error)) return fail("HighLevel opportunity is already linked to another deal");
    throw error;
  }
  return null;
}

async function createOpportunity(row: Parameters<Sender>[0], ctx: SyncContext, deal: LoadedDeal) {
  const contact = await contactForDeal(ctx, row, deal.id);
  if ("early" in contact) return contact.early;
  const mapped = mappedPipeline(ctx, deal);
  if ("error" in mapped) return fail(mapped.error);

  const reasonId = deal.status === "LOST" ? lostReasonId(ctx, deal) : undefined;
  const fields = {
    name: deal.title,
    pipelineId: mapped.pipelineId,
    pipelineStageId: mapped.stageId,
    contactId: contact.contactId,
    status: deal.status.toLowerCase(),
    monetaryValue: dollars(deal.valueCents),
    ...(deal.owner.ghlUserId ? { assignedTo: deal.owner.ghlUserId } : {}),
    ...(deal.expectedCloseDate ? { forecastExpectedCloseDate: deal.expectedCloseDate.toISOString() } : {}),
    ...(reasonId ? { lostReasonId: reasonId } : {}),
  };

  const adopt = async (opportunityId: string) => {
    const conflict = await storeOpportunity(ctx, deal, opportunityId, contact.contactId);
    if (conflict) return conflict;
    return ok(await ctx.client.put(GHL_PATHS.opportunity(opportunityId), fields));
  };

  const existing = deal.ghlOpportunityId ?? priorId(row, "opportunity");
  if (existing) return adopt(existing);
  if (!ctx.config.locationId) return fail("no HighLevel location id configured");

  const customFields = deal.customValues
    .map((entry) => customFieldEntry(ctx.config, entry.field.key, entry.value))
    .filter((entry) => entry !== null);

  let response: unknown;
  try {
    response = await ctx.client.post("/opportunities/", {
      ...fields,
      locationId: ctx.config.locationId,
      ...(customFields.length > 0 ? { customFields } : {}),
    });
  } catch (error) {
    // HighLevel refuses a second opportunity for the contact in a pipeline and names the one that exists: adopt it.
    const existingId =
      error instanceof GhlApiError && error.status === 400
        ? (error.body as { meta?: { existingId?: unknown } } | null)?.meta?.existingId
        : null;
    if (typeof existingId === "string" && existingId) return adopt(existingId);
    throw error;
  }

  await rememberCreate(ctx, row, response);
  const created = idOf(response, "opportunity");
  if (!created) return fail("HighLevel returned no opportunity id");
  const conflict = await storeOpportunity(ctx, deal, created, contact.contactId);
  return conflict ?? ok(response);
}

/** Covers every deal.* kind, including the contact-level ones (notes, activities, files, archive). */
export const sendDeal: Sender = (row, ctx) =>
  guard(async () => {
    const deal = await loadDeal(ctx, row.entityId);
    if (!deal) return skip("deal no longer exists");
    // Delivery pipelines are only in this app; HighLevel has no pipeline for them, so nothing is sent and nothing is an error.
    if (deal.pipeline.kind === "DELIVERY") return skip(DELIVERY_NOT_MIRRORED);

    switch (row.kind) {
      case "deal.created":
        return createOpportunity(row, ctx, deal);
      case "deal.activity_added":
        return sendActivity(row, ctx);
      case "deal.note_added":
        return sendNote(row, ctx);
      case "deal.file_removed":
        return skip("file removals are not mirrored");
      case "deal.file_added": {
        const name = snapshotString(row, "name");
        if (!name) return fail("outbox row has no file name");
        const contact = await contactForDeal(ctx, row, deal.id);
        if ("early" in contact) return contact.early;
        // Only a note: the bytes stay in our private blob, which HighLevel cannot fetch.
        const path = GHL_PATHS.contactNotes(contact.contactId);
        const body = `File added: ${name}`;
        if (mayAlreadyExist(row)) {
          const notes = await listOnContact(ctx, path, "notes");
          if (notes.some((note) => sameText(note.body, body))) return ok({ alreadySent: body });
        }
        return ok(await ctx.client.post(path, { body }));
      }
      case "deal.archived": {
        if (!deal.archivedAt) return skip("deal is no longer archived");
        const contact = await contactForDeal(ctx, row, deal.id);
        if ("early" in contact) return contact.early;
        // Tag the contact; the opportunity is neither deleted nor abandoned.
        return ok(await ctx.client.post(GHL_PATHS.contactTags(contact.contactId), { tags: [ctx.config.tagForArchived] }));
      }
    }

    if (!deal.ghlOpportunityId) {
      await enqueuePrecursor(ctx, row, "deal.created", "SalesDeal", deal.id);
      return fail("awaiting opportunity create", true);
    }
    const path = GHL_PATHS.opportunity(deal.ghlOpportunityId);
    const statusPath = GHL_PATHS.opportunityStatus(deal.ghlOpportunityId);

    switch (row.kind) {
      case "deal.updated":
        return ok(
          await ctx.client.put(path, {
            name: deal.title,
            monetaryValue: dollars(deal.valueCents),
            ...(deal.expectedCloseDate ? { forecastExpectedCloseDate: deal.expectedCloseDate.toISOString() } : {}),
          }),
        );
      case "deal.value_changed":
        return ok(await ctx.client.put(path, { monetaryValue: dollars(deal.valueCents) }));
      case "deal.owner_changed":
        if (!deal.owner.ghlUserId) return skip("deal owner has no HighLevel user id");
        return ok(await ctx.client.put(path, { assignedTo: deal.owner.ghlUserId }));
      case "deal.contact_changed": {
        const contact = await contactForDeal(ctx, row, deal.id, { fresh: true });
        if ("early" in contact) return contact.early;
        // UNCERTAIN: whether HighLevel lets an opportunity change contact. Verify live.
        const response = await ctx.client.put(path, { contactId: contact.contactId });
        await ctx.prisma.salesDeal.update({ where: { id: deal.id }, data: { ghlContactId: contact.contactId } });
        return ok(response);
      }
      case "deal.stage_changed":
      case "deal.pipeline_changed": {
        // One call moves the stage and the pipeline together.
        const mapped = mappedPipeline(ctx, deal);
        if ("error" in mapped) return fail(mapped.error);
        return ok(await ctx.client.put(path, { pipelineId: mapped.pipelineId, pipelineStageId: mapped.stageId }));
      }
      case "deal.won":
      case "deal.reopened":
      case "deal.lost": {
        // The status the deal has now, not the one the row is named after: a late retry must not undo a newer change.
        const reasonId = deal.status === "LOST" ? lostReasonId(ctx, deal) : undefined;
        return ok(
          await ctx.client.put(statusPath, { status: deal.status.toLowerCase(), ...(reasonId ? { lostReasonId: reasonId } : {}) }),
        );
      }
      case "deal.field_changed": {
        const fieldKey = snapshotString(row, "fieldKey");
        if (!fieldKey) return fail("outbox row has no field key");
        const value = snapshot(row, "after", "value");
        const entry = customFieldEntry(ctx.config, fieldKey, typeof value === "string" ? value : null);
        if (!entry) return skip(`custom field "${fieldKey}" is not mapped to HighLevel`);
        return ok(await ctx.client.put(path, { customFields: [entry] }));
      }
      default:
        return fail(`unknown deal kind ${row.kind}`);
    }
  });
