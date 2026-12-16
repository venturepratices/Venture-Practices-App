import type { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { SALES_MEMBER_WHERE } from "@/lib/sales/access";
import {
  DELIVERY_CHECK_PAGE,
  IN_HOME_WEEK_FIELD_KEY,
  NEXT_PLAN_RULE,
  NEXT_PLAN_SUBJECT,
  NO_DATE_DUE_DAYS,
  NO_DATE_RULE,
  NO_DATE_SUBJECT,
} from "@/lib/sales/constants";
import { recordDealAudit } from "@/lib/sales/deal-audit";
import { lockNamesInTransaction } from "@/lib/sales/lead-intake";
import { DELIVERY_GATE_PIPELINE_KEY, inHomeWeekTrigger } from "@/lib/sales/rules";
import { addDaysToDateString, dateInputValue, endOfDay } from "@/lib/utils";

// Robert's next-plan rule for Client Delivery cards (build brief item 7).
// In-Home Week is the last scheduled mailing date.
//   - Once it is 60 days away (or past) the card gets a "Build the next mailing
//     plan" task, due that day, for the card owner.
//   - A card with no In-Home Week and no open next step gets an "Add the
//     in-home date" task due in 7 days.
//   - A card is one mailing; later mailings are their own cards. The plan task
//     is for a mailing with nothing booked after it, so it is not made while the
//     same organization has another open Client Delivery card with a later
//     In-Home Week.
//   - Never two open tasks of one kind on a card.
// Moving or clearing the date closes the old rule tasks and starts over; that
// lives in `resetInHomeWeekChecks`, called by setDealField. Booking a later
// mailing there also closes the open plan task of the organization's earlier
// open cards (the mockup: "Booking the next mailing closes this"). The daily
// `runDeliveryCheck` (the sales-no-show cron) catches cards the date reached.
// Locks, always in this order: the organization's `delivery-org:<id>` (when the
// card has one), then the card's `delivery-check:<id>`, so an edit and the daily
// run on two cards of one practice cannot interleave or deadlock.
// The rule acts as `{ system: "rule" }`; nothing is sent to Slack, email or
// anyone: Sales is private, and the card's History records what the rule did.

type DeliveryDb = Pick<typeof prisma, "salesDeal" | "salesActivity" | "$transaction">;
type Kind = "plan" | "flag";
type RuleActivity = { createdBy: string; doneAt: Date | null };
type CardRow = { id: string; ownerId: string; organizationId: string | null; customValues: { value: string; updatedAt: Date }[] };
type SiblingRow = { organizationId: string | null; customValues: { value: string }[] };

const RULE = { system: "rule" } as const;

/** The In-Home Week field, never an archived one (F6): an archived field's leftover values count for nothing. */
const IN_HOME_FIELD = { key: IN_HOME_WEEK_FIELD_KEY, entity: "DEAL", archivedAt: null } as const;

/** The deal's In-Home Week custom value, read through the deal (at most one row), with when it was last set. */
const IN_HOME_VALUE_SELECT = {
  where: { field: IN_HOME_FIELD },
  select: { value: true, updatedAt: true },
  take: 1,
} satisfies Prisma.SalesDeal$customValuesArgs;

/** The cards that count as a booked mailing: open, unarchived, in the Client Delivery pipeline. */
const OPEN_DELIVERY_CARD = {
  status: "OPEN",
  archivedAt: null,
  pipeline: { key: DELIVERY_GATE_PIPELINE_KEY, archivedAt: null },
} satisfies Prisma.SalesDealWhereInput;

/**
 * The card's locks, organization first (see the top of this file). Every path
 * that writes rule tasks takes them in this order before reading anything.
 */
async function lockCard(tx: Prisma.TransactionClient, deal: { id: string; organizationId: string | null }): Promise<void> {
  if (deal.organizationId) await lockNamesInTransaction(tx, [`delivery-org:${deal.organizationId}`]);
  await lockNamesInTransaction(tx, [`delivery-check:${deal.id}`]);
}

/**
 * Which task, if any, a card needs, given what it already has. `activities`
 * holds the card's live (not archived) activities that are open, plus its next
 * plan tasks of any state. `valueSetAt` is when the current In-Home Week was
 * set: a plan task finished since then was for this date, so it is not made
 * again; one finished before then belonged to an earlier date. `laterMailing`:
 * the organization has another open card with a strictly later In-Home Week, so
 * this mailing is not the last one booked and needs no plan task.
 */
function neededKind(
  inHomeWeek: string | null,
  valueSetAt: Date | null,
  activities: RuleActivity[],
  now: Date,
  laterMailing: boolean,
): Kind | null {
  const trigger = inHomeWeekTrigger(inHomeWeek, now);
  if (trigger === "none") return null;
  if (trigger === "flag") {
    // No date AND no open next step of any kind (a flag already open is a next step too).
    return activities.some((a) => a.doneAt === null) ? null : "flag";
  }
  if (laterMailing) return null;
  const planned = activities.some(
    (a) => a.createdBy === NEXT_PLAN_RULE && (a.doneAt === null || (valueSetAt !== null && a.doneAt >= valueSetAt)),
  );
  return planned ? null : "plan";
}

/**
 * Makes the task one card needs, inside the caller's transaction. Takes the
 * card's advisory lock first, then re-reads the card's activities, so a daily
 * run and a person's edit at the same moment take turns and the second sees the
 * first's task instead of adding another. Answers with what was made, or null.
 */
export async function applyDeliveryRule(
  tx: Prisma.TransactionClient,
  deal: { id: string; ownerId: string; organizationId: string | null },
  inHomeWeek: string | null,
  valueSetAt: Date | null,
  now: Date,
): Promise<Kind | null> {
  const trigger = inHomeWeekTrigger(inHomeWeek, now);
  if (trigger === "none") return null;
  await lockNamesInTransaction(tx, [`delivery-check:${deal.id}`]);
  const activities = await tx.salesActivity.findMany({
    where: { dealId: deal.id, archivedAt: null, OR: [{ doneAt: null }, { createdBy: NEXT_PLAN_RULE }] },
    select: { createdBy: true, doneAt: true },
  });
  // Only the plan task looks at the organization's other mailings, and only a card that has an organization and a date.
  const laterMailing =
    trigger === "plan" && deal.organizationId !== null && inHomeWeek !== null
      ? (await tx.salesDeal.findFirst({
          where: {
            organizationId: deal.organizationId,
            id: { not: deal.id },
            ...OPEN_DELIVERY_CARD,
            customValues: { some: { field: IN_HOME_FIELD, value: { gt: inHomeWeek } } },
          },
          select: { id: true },
        })) !== null
      : false;
  const kind = neededKind(inHomeWeek, valueSetAt, activities, now, laterMailing);
  if (!kind) return null;

  const today = dateInputValue(now);
  const subject = kind === "plan" ? NEXT_PLAN_SUBJECT : NO_DATE_SUBJECT;
  const createdBy = kind === "plan" ? NEXT_PLAN_RULE : NO_DATE_RULE;
  const dueAt = endOfDay(kind === "plan" ? today : addDaysToDateString(today, NO_DATE_DUE_DAYS));
  const task = await tx.salesActivity.create({
    data: { type: "TASK", subject, dueAt, hasTime: false, ownerId: deal.ownerId, dealId: deal.id, createdBy },
    select: { id: true },
  });
  await recordDealAudit(tx, RULE, deal.id, {
    action: "activity_added",
    after: { activityId: task.id, type: "TASK", subject, dueAt: dueAt.toISOString(), hasTime: false, createdBy },
  });
  return kind;
}

/**
 * What setDealField does after In-Home Week changes (called inside its
 * transaction, after the new value is written): closes the card's open
 * next-plan and missing-date tasks (archived, each with a History line), then
 * lets the rule look at the new value for this one card right away, so a date
 * that is already within 60 days (or past) shows its task at once rather than
 * at tomorrow's run. A card that is not open only has its rule tasks closed.
 * When an open card of an organization gets a date, the organization's other
 * open cards with a strictly earlier date are no longer the last mailing
 * booked: their open plan tasks are archived too, each with a History line on
 * its own card (F3).
 */
export async function resetInHomeWeekChecks(
  tx: Prisma.TransactionClient,
  deal: { id: string; ownerId: string; organizationId: string | null; isOpen: boolean },
  inHomeWeek: string | null,
  now: Date,
): Promise<void> {
  // The locks come first (organization, then card), before any read that decides what to archive or make,
  // so a daily run at the same moment cannot act on a read that is already out of date.
  await lockCard(tx, deal);
  const stale = await tx.salesActivity.findMany({
    where: { dealId: deal.id, createdBy: { in: [NEXT_PLAN_RULE, NO_DATE_RULE] }, doneAt: null, archivedAt: null },
    select: { id: true, type: true, subject: true },
  });
  if (stale.length > 0) {
    await tx.salesActivity.updateMany({ where: { id: { in: stale.map((task) => task.id) } }, data: { archivedAt: now } });
    for (const task of stale) {
      await recordDealAudit(tx, RULE, deal.id, {
        action: "activity_removed",
        before: { activityId: task.id, type: task.type, subject: task.subject },
      });
    }
  }
  // The value was just written, so it counts as set now: nothing finished earlier blocks a fresh task.
  if (deal.isOpen) await applyDeliveryRule(tx, deal, inHomeWeek, now, now);
  if (deal.isOpen && deal.organizationId && inHomeWeek) await closeEarlierPlans(tx, deal, deal.organizationId, inHomeWeek, now);
}

/**
 * Archives the open plan tasks of the organization's other open Client Delivery
 * cards whose In-Home Week is strictly before `inHomeWeek` (a later mailing is
 * now booked), each with an `activity_removed` History line by the rule on its
 * own card. The caller holds the organization's lock, which every writer of
 * these tasks takes first, so nobody adds or closes one under us.
 */
async function closeEarlierPlans(
  tx: Prisma.TransactionClient,
  deal: { id: string },
  organizationId: string,
  inHomeWeek: string,
  now: Date,
): Promise<void> {
  const earlier = await tx.salesActivity.findMany({
    where: {
      createdBy: NEXT_PLAN_RULE,
      doneAt: null,
      archivedAt: null,
      deal: {
        organizationId,
        id: { not: deal.id },
        ...OPEN_DELIVERY_CARD,
        customValues: { some: { field: IN_HOME_FIELD, value: { lt: inHomeWeek } } },
      },
    },
    select: { id: true, dealId: true, type: true, subject: true },
  });
  if (earlier.length === 0) return;
  await tx.salesActivity.updateMany({
    where: { id: { in: earlier.map((task) => task.id) }, doneAt: null, archivedAt: null },
    data: { archivedAt: now },
  });
  for (const task of earlier) {
    if (!task.dealId) continue;
    await recordDealAudit(tx, RULE, task.dealId, {
      action: "activity_removed",
      before: { activityId: task.id, type: task.type, subject: task.subject },
    });
  }
}

/**
 * The daily check: for every open, unarchived Client Delivery card whose owner
 * still has Sales access, makes the task the rule calls for. Cards are read in
 * pages of DELIVERY_CHECK_PAGE, each page with one query for the cards and
 * their In-Home Week and one for their activities; only cards that need a task
 * get a transaction (their own, so one bad card rolls back alone and is tried
 * again tomorrow), which re-reads the card and its activities before writing.
 * Safe to run twice: the second run finds the first's tasks. `failed` counts the
 * cards whose own transaction threw.
 */
export async function runDeliveryCheck(
  now: Date,
  db: DeliveryDb = prisma,
): Promise<{ planCreated: number; flagCreated: number; failed: number }> {
  const cardWhere = {
    ...OPEN_DELIVERY_CARD,
    owner: SALES_MEMBER_WHERE,
  } satisfies Prisma.SalesDealWhereInput;
  const select = { id: true, ownerId: true, organizationId: true, customValues: IN_HOME_VALUE_SELECT } satisfies Prisma.SalesDealSelect;

  const result = { planCreated: 0, flagCreated: 0, failed: 0 };
  let cursor: string | null = null;
  for (;;) {
    const page: CardRow[] = await db.salesDeal.findMany({
      // Paged by id ("after the last one seen"), so a card that stops matching between pages cannot make the next one be skipped.
      where: cursor ? { ...cardWhere, id: { gt: cursor } } : cardWhere,
      select,
      orderBy: { id: "asc" },
      take: DELIVERY_CHECK_PAGE,
    });
    if (page.length === 0) break;

    const rows = await db.salesActivity.findMany({
      where: { dealId: { in: page.map((card) => card.id) }, archivedAt: null, OR: [{ doneAt: null }, { createdBy: NEXT_PLAN_RULE }] },
      select: { dealId: true, createdBy: true, doneAt: true },
    });
    const byDeal = new Map<string, RuleActivity[]>();
    for (const row of rows) {
      if (row.dealId) byDeal.set(row.dealId, [...(byDeal.get(row.dealId) ?? []), row]);
    }

    // Every open Client Delivery card of the page's organizations, in one query: the latest booked In-Home Week of each.
    const organizationIds = [...new Set(page.flatMap((card) => (card.organizationId ? [card.organizationId] : [])))];
    const latestByOrganization = new Map<string, string>();
    if (organizationIds.length > 0) {
      const siblings: SiblingRow[] = await db.salesDeal.findMany({
        where: { organizationId: { in: organizationIds }, ...OPEN_DELIVERY_CARD },
        select: { organizationId: true, customValues: IN_HOME_VALUE_SELECT },
      });
      for (const sibling of siblings) {
        const date = sibling.customValues[0]?.value;
        if (!sibling.organizationId || !date) continue;
        const known = latestByOrganization.get(sibling.organizationId);
        if (!known || date > known) latestByOrganization.set(sibling.organizationId, date);
      }
    }

    for (const card of page) {
      const value = card.customValues[0] ?? null;
      const latest = card.organizationId ? latestByOrganization.get(card.organizationId) : undefined;
      const laterMailing = latest !== undefined && value !== null && latest > value.value;
      if (!neededKind(value?.value ?? null, value?.updatedAt ?? null, byDeal.get(card.id) ?? [], now, laterMailing)) continue;
      try {
        const kind = await db.$transaction(async (tx) => {
          // The locks first (organization, then card), then the re-read: a person may have closed it, changed its
          // owner or moved its date since the page was read, and once the locks are held nobody can change that under us.
          await lockCard(tx, card);
          const fresh = await tx.salesDeal.findFirst({ where: { id: card.id, ...cardWhere }, select });
          // Moved to another organization since the page was read: the lock held is not its own. Tomorrow's run sees it.
          if (!fresh || fresh.organizationId !== card.organizationId) return null;
          const current = fresh.customValues[0] ?? null;
          return applyDeliveryRule(tx, fresh, current?.value ?? null, current?.updatedAt ?? null, now);
        });
        if (kind === "plan") result.planCreated += 1;
        if (kind === "flag") result.flagCreated += 1;
      } catch (error) {
        // Counted (the cron reports it), logged by message only and skipped; the card still needs its task, so tomorrow's run tries it again.
        result.failed += 1;
        console.error(`Sales delivery check failed for card ${card.id}:`, error instanceof Error ? error.message : "unknown error");
      }
    }

    if (page.length < DELIVERY_CHECK_PAGE) break;
    cursor = page[page.length - 1].id;
  }
  return result;
}
