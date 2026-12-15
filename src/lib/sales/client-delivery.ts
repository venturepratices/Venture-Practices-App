import { z } from "zod";

import type { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { dealOwnerWhere, SALES_MEMBER_WHERE, type SalesActor } from "@/lib/sales/access";
import type { SalesRequestMeta } from "@/lib/sales/audit";
import { loadSalesMembers, type SalesMemberOption } from "@/lib/sales/board";
import {
  CLIENT_DELIVERY_DEFAULT_OWNER_EMAIL,
  CLIENT_DELIVERY_PIPELINE_KEY,
  CLIENT_DELIVERY_RULE,
  CLIENT_DELIVERY_TRIGGER_DAYS,
  IN_HOME_WEEK_FIELD_KEY,
  TITLE_MAX,
} from "@/lib/sales/constants";
import { visibleOrganizationWhere, visiblePersonWhere } from "@/lib/sales/contact-access";
import { nameKey } from "@/lib/sales/contact-keys";
import { contactRefSchema, resolveContacts, type ContactRef } from "@/lib/sales/contact-write";
import { recordDealAudit } from "@/lib/sales/deal-audit";
import { calendarDaysBetween } from "@/lib/sales/format";
import { fail, type SalesFail } from "@/lib/sales/http";
import { lockNamesInTransaction } from "@/lib/sales/lead-intake";
import { dateInputValue, endOfDay } from "@/lib/utils";

// Robert's ask (docs/superpowers/plans/2026-12-15-client-delivery-tracker-scope.md):
// a board with one card per Client Delivery deal, bucketed by how urgent its
// In-Home Week date is, and a weekly check that creates a "Build the next
// mailing plan" task once a client is within the trigger window or past it
// with nothing already in motion. A client lands here two ways (hybrid,
// DJ's call 2026-12-15): automatically when its Sales or Consulting deal is
// marked Won (stage-moves.ts), or by hand with "+ Add to Client Delivery".

const RULE_ACTOR = { system: "rule" } as const;

export type DeliveryUrgency = "flagged" | "overdue" | "within-60" | "on-track";

const COLUMN_ORDER: DeliveryUrgency[] = ["flagged", "overdue", "within-60", "on-track"];
const COLUMN_LABEL: Record<DeliveryUrgency, string> = {
  flagged: "Flagged — no date on record",
  overdue: "Overdue — build the plan",
  "within-60": "Within 60 days",
  "on-track": "On track",
};

/**
 * One card's urgency (spec quote, Robert's Dec 8 email): In-Home Week within
 * the trigger window or past is "overdue"/"within-60"; no date recorded AND
 * nothing already open for it is "flagged" rather than sitting quiet; no date
 * but an open mailing-plan check already in motion reads as "on-track"
 * (someone is already on it); everything else is "on-track".
 */
export function deliveryUrgency(
  inHomeWeek: string | null,
  hasOpenMailingPlanActivity: boolean,
  now: Date,
): DeliveryUrgency {
  if (inHomeWeek === null) return hasOpenMailingPlanActivity ? "on-track" : "flagged";
  const daysUntil = calendarDaysBetween(dateInputValue(now), inHomeWeek);
  if (daysUntil < 0) return "overdue";
  if (daysUntil <= CLIENT_DELIVERY_TRIGGER_DAYS) return "within-60";
  return "on-track";
}

/** Whether a card's urgency is the kind the weekly check turns into a dated task. */
function isTriggerUrgency(urgency: DeliveryUrgency): boolean {
  return urgency === "overdue" || urgency === "within-60";
}

export type DeliveryCard = {
  id: string;
  title: string;
  stageName: string;
  ownerId: string;
  ownerName: string;
  personName: string | null;
  organizationName: string | null;
  inHomeWeek: string | null;
  urgency: DeliveryUrgency;
  hasOpenMailingPlanActivity: boolean;
};

export type DeliveryColumn = { urgency: DeliveryUrgency; label: string; cards: DeliveryCard[] };

export type ClientDeliveryBoardData = {
  columns: DeliveryColumn[];
  summary: { total: number; overdue: number; flagged: number };
  members: SalesMemberOption[];
};

type DeliveryDb = Pick<typeof prisma, "salesPipeline" | "salesDeal" | "salesActivity" | "teamMember">;

const DELIVERY_CARD_SELECT = {
  id: true,
  title: true,
  ownerId: true,
  owner: { select: { name: true } },
  person: { select: { name: true } },
  organization: { select: { name: true } },
  stage: { select: { name: true } },
  customValues: { where: { field: { key: IN_HOME_WEEK_FIELD_KEY } }, select: { value: true } },
} satisfies Prisma.SalesDealSelect;

/** The deal ids among `dealIds` with an open Client Delivery rule activity (a mailing plan already in motion). */
async function loadOpenMailingPlanDealIds(db: Pick<DeliveryDb, "salesActivity">, dealIds: string[]): Promise<Set<string>> {
  if (dealIds.length === 0) return new Set();
  const open = await db.salesActivity.findMany({
    where: { dealId: { in: dealIds }, createdBy: CLIENT_DELIVERY_RULE, doneAt: null, archivedAt: null },
    select: { dealId: true },
  });
  return new Set(open.map((activity) => activity.dealId).filter((id): id is string => id !== null));
}

/**
 * Every open Client Delivery deal this person may see, bucketed into the four
 * urgency columns (fixed order: flagged, overdue, within 60 days, on track).
 * Null when the Client Delivery pipeline doesn't exist yet. Visibility matches
 * the Deals board's "everyone" scope: an admin or someone who sees all deals
 * (Robert, by default) sees every card; anyone else sees only their own.
 */
export async function loadClientDeliveryBoard(
  actor: SalesActor,
  now: Date,
  db: DeliveryDb = prisma,
): Promise<ClientDeliveryBoardData | null> {
  const pipeline = await db.salesPipeline.findFirst({
    where: { key: CLIENT_DELIVERY_PIPELINE_KEY, archivedAt: null },
    select: { id: true },
  });
  if (!pipeline) return null;

  const [deals, members] = await Promise.all([
    db.salesDeal.findMany({
      where: { pipelineId: pipeline.id, archivedAt: null, status: "OPEN", ...dealOwnerWhere(actor, "everyone") },
      select: DELIVERY_CARD_SELECT,
      orderBy: { updatedAt: "desc" },
    }),
    loadSalesMembers(db),
  ]);

  const openSet = await loadOpenMailingPlanDealIds(
    db,
    deals.map((deal) => deal.id),
  );

  const cards: DeliveryCard[] = deals.map((deal) => {
    const inHomeWeek = deal.customValues[0]?.value ?? null;
    const hasOpenMailingPlanActivity = openSet.has(deal.id);
    return {
      id: deal.id,
      title: deal.title,
      stageName: deal.stage.name,
      ownerId: deal.ownerId,
      ownerName: deal.owner.name,
      personName: deal.person?.name ?? null,
      organizationName: deal.organization?.name ?? null,
      inHomeWeek,
      urgency: deliveryUrgency(inHomeWeek, hasOpenMailingPlanActivity, now),
      hasOpenMailingPlanActivity,
    };
  });

  const columns = COLUMN_ORDER.map((urgency) => ({
    urgency,
    label: COLUMN_LABEL[urgency],
    cards: cards.filter((card) => card.urgency === urgency),
  }));

  return {
    columns,
    summary: {
      total: cards.length,
      overdue: cards.filter((card) => card.urgency === "overdue").length,
      flagged: cards.filter((card) => card.urgency === "flagged").length,
    },
    members,
  };
}

// --- Adding a client (manual half of the hybrid, Decision 2026-12-15) ---

const NEED_CONTACT = "Add a person or an organization.";
const CHOOSE_OWNER = "Choose a team member with Sales access.";
const ONLY_YOURSELF = "You can only add deals for yourself.";
const ALREADY_IN_DELIVERY = "This client is already in Client Delivery.";
const PIPELINE_MISSING = "Client Delivery isn't set up yet. Ask an admin to run the Sales setup.";
const ID_MAX = 64;

export const addToClientDeliverySchema = z.strictObject({
  ownerId: z.string({ error: CHOOSE_OWNER }).min(1, { error: CHOOSE_OWNER }).max(ID_MAX, { error: CHOOSE_OWNER }),
  organization: contactRefSchema.default(null),
  person: contactRefSchema.default(null),
});
export type AddToClientDeliveryInput = z.infer<typeof addToClientDeliverySchema>;

type AddResult = { ok: true; deal: { id: string } } | SalesFail;

/** `where` for an OPEN Client Delivery deal already on this organization or this person, so a client is never added twice. */
function existingDeliveryWhere(organizationId: string | null, personId: string | null): Prisma.SalesDealWhereInput {
  return {
    pipeline: { key: CLIENT_DELIVERY_PIPELINE_KEY },
    archivedAt: null,
    status: "OPEN",
    OR: [...(organizationId ? [{ organizationId }] : []), ...(personId ? [{ personId }] : [])],
  };
}

/**
 * The lock names one client's Client Delivery check-then-insert takes, sorted
 * (see `lockNamesInTransaction` in lead-intake.ts). Without this, two "Won"
 * events for the same client at once, or a manual add racing the auto-add,
 * could both pass the duplicate check before either commits and create two
 * open cards for one client.
 */
function clientDeliveryLockNames(organizationId: string | null, personId: string | null): string[] {
  return [organizationId ? `client-delivery:org-id:${organizationId}` : null, personId ? `client-delivery:person-id:${personId}` : null]
    .filter((name): name is string => name !== null)
    .sort();
}

/**
 * The manual add's lock name for one ref, given what `effectiveContactId`
 * already resolved it to: an existing id (picked, or an existing contact
 * found by name) locks the SAME key `clientDeliveryLockNames` would use for
 * that id, so this path and the auto-add-on-Won path serialize against each
 * other for that client. Only a genuinely new name (no existing id yet) gets
 * a normalized name-based key instead, so two people typing the exact same
 * brand-new client name at once still serialize on each other even though
 * neither has an id yet.
 */
function refLockKey(kind: "org" | "person", ref: ContactRef, existingId: string | null): string | null {
  if (existingId) return `${kind}-id:${existingId}`;
  if (ref && "name" in ref) {
    const key = nameKey(ref.name);
    return key ? `${kind}-name:${key}` : null;
  }
  return null;
}

function addDeliveryLockNames(organization: ContactRef, organizationId: string | null, person: ContactRef, personId: string | null): string[] {
  const orgKey = refLockKey("org", organization, organizationId);
  const personKey = refLockKey("person", person, personId);
  return [orgKey ? `client-delivery:${orgKey}` : null, personKey ? `client-delivery:${personKey}` : null]
    .filter((name): name is string => name !== null)
    .sort();
}

/**
 * For an id ref, that id as-is; for a bare-name ref, the existing live
 * (not archived, not merged, visible to this actor) organization or person
 * already sharing that normalized name, if one already exists — so a name
 * that only matches a contact outside the actor's visibility is treated the
 * same as a genuinely new name, not picked and not rejected as not-found
 * later. Called twice in `addToClientDelivery`: once before locking, to
 * choose the right lock key (see `refLockKey`), and once after, as the
 * authoritative check a concurrent transaction's commit could have changed.
 */
async function effectiveContactId(
  tx: Prisma.TransactionClient,
  actor: SalesActor,
  kind: "organization" | "person",
  ref: ContactRef,
): Promise<string | null> {
  if (!ref) return null;
  if ("id" in ref) return ref.id;
  const key = nameKey(ref.name);
  if (!key) return null;
  if (kind === "organization") {
    const hit = await tx.salesOrganization.findFirst({
      where: { nameKey: key, mergedIntoId: null, ...visibleOrganizationWhere(actor, "everyone") },
      orderBy: { createdAt: "asc" },
      select: { id: true },
    });
    return hit?.id ?? null;
  }
  const hit = await tx.salesPerson.findFirst({
    where: { nameKey: key, mergedIntoId: null, ...visiblePersonWhere(actor, "everyone") },
    orderBy: { createdAt: "asc" },
    select: { id: true },
  });
  return hit?.id ?? null;
}

/** A ref rewritten to the id it resolved to, so `resolveContacts` picks that existing contact instead of creating a duplicate; unchanged when nothing resolved (null, or a genuinely new name). */
function withResolvedId(ref: ContactRef, resolvedId: string | null): ContactRef {
  if (!ref) return null;
  return resolvedId ? { id: resolvedId } : ref;
}

/**
 * The manual "+ Add to Client Delivery" button: starts a card directly, for a
 * client with no Sales/Consulting deal to win (or any other case an admin
 * wants tracked by hand). Refuses a second card for the same organization or
 * person (spec: one card per client).
 */
export async function addToClientDelivery(
  actor: SalesActor,
  input: AddToClientDeliveryInput,
  meta: Partial<SalesRequestMeta>,
  now: Date,
  db: Pick<typeof prisma, "$transaction"> = prisma,
): Promise<AddResult> {
  if (!actor.isAdmin && input.ownerId !== actor.userId) return fail(403, ONLY_YOURSELF);
  if (!input.organization && !input.person) return fail(400, NEED_CONTACT);

  return db.$transaction(async (tx): Promise<AddResult> => {
    const owner = await tx.teamMember.findFirst({ where: { id: input.ownerId, ...SALES_MEMBER_WHERE }, select: { id: true } });
    if (!owner) return fail(400, CHOOSE_OWNER);

    const pipeline = await tx.salesPipeline.findFirst({
      where: { key: CLIENT_DELIVERY_PIPELINE_KEY, archivedAt: null },
      select: { id: true },
    });
    if (!pipeline) return fail(400, PIPELINE_MISSING);
    const stage = await tx.salesStage.findFirst({
      where: { pipelineId: pipeline.id, archivedAt: null },
      orderBy: { position: "asc" },
      select: { id: true, name: true },
    });
    if (!stage) return fail(400, PIPELINE_MISSING);

    // A first, unlocked look to decide what to lock: an existing contact
    // (picked by id, or found by name) locks the same id-based key the
    // auto-add-on-Won path would use for that same client; a genuinely new
    // name locks its normalized key instead, so two people typing the exact
    // same brand-new name still serialize on each other.
    const preOrgId = await effectiveContactId(tx, actor, "organization", input.organization);
    const prePersonId = await effectiveContactId(tx, actor, "person", input.person);
    await lockNamesInTransaction(tx, addDeliveryLockNames(input.organization, preOrgId, input.person, prePersonId));

    // The authoritative check, now serialized by the lock above: a concurrent
    // transaction could have created a matching contact between the unlocked
    // look above and acquiring this lock.
    const existingOrgId = await effectiveContactId(tx, actor, "organization", input.organization);
    const existingPersonId = await effectiveContactId(tx, actor, "person", input.person);
    if (existingOrgId || existingPersonId) {
      const duplicate = await tx.salesDeal.findFirst({
        where: existingDeliveryWhere(existingOrgId, existingPersonId),
        select: { id: true },
      });
      if (duplicate) return fail(409, ALREADY_IN_DELIVERY);
    }

    // A name that matched an existing contact reuses it (same id just
    // confirmed above) instead of `resolveContacts` creating a duplicate.
    const contacts = await resolveContacts(
      tx,
      actor,
      { organization: withResolvedId(input.organization, existingOrgId), person: withResolvedId(input.person, existingPersonId) },
      input.ownerId,
      meta,
    );
    if (!contacts.ok) return contacts;
    const { organization, person } = contacts;

    const title = (organization?.name ?? person?.name ?? "").slice(0, TITLE_MAX);
    const fields = {
      title,
      pipelineId: pipeline.id,
      stageId: stage.id,
      ownerId: input.ownerId,
      organizationId: organization?.id ?? null,
      personId: person?.id ?? null,
      valueCents: 0,
      mrrCents: 0,
    };
    const deal = await tx.salesDeal.create({ data: { ...fields, stageEnteredAt: now }, select: { id: true } });
    await recordDealAudit(tx, actor, deal.id, { action: "created", after: { ...fields, stageName: stage.name, source: null } }, meta);

    return { ok: true, deal: { id: deal.id } };
  });
}

// --- Auto half of the hybrid: starting a card when a Sales/Consulting deal is marked Won ---

/** The Sales member a new Client Delivery deal defaults to, when that person still qualifies; null otherwise. */
async function resolveDefaultClientDeliveryOwnerId(tx: Prisma.TransactionClient): Promise<string | null> {
  const member = await tx.teamMember.findFirst({
    where: { email: CLIENT_DELIVERY_DEFAULT_OWNER_EMAIL, ...SALES_MEMBER_WHERE },
    select: { id: true },
  });
  return member?.id ?? null;
}

/**
 * Called from stage-moves.ts, inside its own transaction, right after a
 * Sales or Consulting deal is marked Won. Starts a Client Delivery card for
 * the same organization or person, unless one is already open (a repeat win,
 * or one already added by hand). Silent no-op if the pipeline isn't seeded.
 */
export async function maybeStartClientDelivery(
  tx: Prisma.TransactionClient,
  won: { organizationId: string | null; personId: string | null; ownerId: string },
  now: Date,
): Promise<{ created: boolean; dealId?: string }> {
  if (!won.organizationId && !won.personId) return { created: false };

  await lockNamesInTransaction(tx, clientDeliveryLockNames(won.organizationId, won.personId));

  const pipeline = await tx.salesPipeline.findFirst({
    where: { key: CLIENT_DELIVERY_PIPELINE_KEY, archivedAt: null },
    select: { id: true },
  });
  if (!pipeline) return { created: false };

  const existing = await tx.salesDeal.findFirst({
    where: existingDeliveryWhere(won.organizationId, won.personId),
    select: { id: true },
  });
  if (existing) return { created: false };

  const stage = await tx.salesStage.findFirst({
    where: { pipelineId: pipeline.id, archivedAt: null },
    orderBy: { position: "asc" },
    select: { id: true, name: true },
  });
  if (!stage) return { created: false };

  const organizationName = won.organizationId
    ? (await tx.salesOrganization.findUnique({ where: { id: won.organizationId }, select: { name: true } }))?.name
    : null;
  const personName = won.personId
    ? (await tx.salesPerson.findUnique({ where: { id: won.personId }, select: { name: true } }))?.name
    : null;
  const title = (organizationName ?? personName ?? "Client").slice(0, TITLE_MAX);
  const ownerId = (await resolveDefaultClientDeliveryOwnerId(tx)) ?? won.ownerId;

  const fields = {
    title,
    pipelineId: pipeline.id,
    stageId: stage.id,
    ownerId,
    organizationId: won.organizationId,
    personId: won.personId,
    valueCents: 0,
    mrrCents: 0,
  };
  const deal = await tx.salesDeal.create({ data: { ...fields, stageEnteredAt: now }, select: { id: true } });
  await recordDealAudit(tx, RULE_ACTOR, deal.id, {
    action: "created",
    after: { ...fields, stageName: stage.name, source: null },
  });
  return { created: true, dealId: deal.id };
}

// --- The weekly check (Monday cron) ---

type DeliveryCheckDb = Pick<typeof prisma, "salesPipeline" | "salesDeal" | "salesActivity"> & {
  $transaction: typeof prisma.$transaction;
};

export type ClientDeliveryCheckResult = { checked: number; created: { dealId: string; ownerId: string; title: string; overdue: boolean }[] };

/**
 * The weekly Monday check (Robert's spec): any Client Delivery deal whose
 * In-Home Week is within the trigger window or past, with no mailing plan
 * already in motion, gets a dated "Build the next mailing plan" task owned by
 * the deal's owner. A deal with no date at all is left flagged on the board
 * only — the spec creates a dated task for the 60-day/past case alone, never
 * for the no-date case. Booking a new mailing (deals.ts) closes the task this
 * creates, so the next run only re-creates one once the clock runs out again.
 */
export async function runClientDeliveryCheck(now: Date, db: DeliveryCheckDb = prisma): Promise<ClientDeliveryCheckResult> {
  const pipeline = await db.salesPipeline.findFirst({
    where: { key: CLIENT_DELIVERY_PIPELINE_KEY, archivedAt: null },
    select: { id: true },
  });
  if (!pipeline) return { checked: 0, created: [] };

  const deals = await db.salesDeal.findMany({
    where: { pipelineId: pipeline.id, archivedAt: null, status: "OPEN" },
    select: { id: true, ownerId: true, title: true, customValues: { where: { field: { key: IN_HOME_WEEK_FIELD_KEY } }, select: { value: true } } },
  });

  const openSet = await loadOpenMailingPlanDealIds(
    db,
    deals.map((deal) => deal.id),
  );

  const created: ClientDeliveryCheckResult["created"] = [];
  for (const deal of deals) {
    const inHomeWeek = deal.customValues[0]?.value ?? null;
    if (inHomeWeek === null || openSet.has(deal.id)) continue;
    const urgency = deliveryUrgency(inHomeWeek, false, now);
    if (!isTriggerUrgency(urgency)) continue;

    // `openSet` above is a fast batch pre-filter computed once, before this
    // loop's transactions start; it cannot see another, concurrent run of this
    // same check still in flight. So each deal's own transaction re-checks,
    // authoritatively, right before creating: belt-and-suspenders against two
    // overlapping cron invocations both creating a task for the same deal.
    const didCreate = await db.$transaction(async (tx) => {
      const alreadyOpen = await tx.salesActivity.findFirst({
        where: { dealId: deal.id, createdBy: CLIENT_DELIVERY_RULE, doneAt: null, archivedAt: null },
        select: { id: true },
      });
      if (alreadyOpen) return false;

      const activity = await tx.salesActivity.create({
        data: {
          type: "TASK",
          subject: "Build the next mailing plan",
          dueAt: endOfDay(dateInputValue(now)),
          hasTime: false,
          ownerId: deal.ownerId,
          dealId: deal.id,
          createdBy: CLIENT_DELIVERY_RULE,
        },
        select: { id: true, type: true, subject: true, dueAt: true, hasTime: true, createdBy: true },
      });
      await recordDealAudit(tx, RULE_ACTOR, deal.id, {
        action: "activity_added",
        after: {
          activityId: activity.id,
          type: activity.type,
          subject: activity.subject,
          dueAt: activity.dueAt.toISOString(),
          hasTime: activity.hasTime,
          createdBy: activity.createdBy,
        },
      });
      return true;
    });
    if (didCreate) created.push({ dealId: deal.id, ownerId: deal.ownerId, title: deal.title, overdue: urgency === "overdue" });
  }

  return { checked: deals.length, created };
}
