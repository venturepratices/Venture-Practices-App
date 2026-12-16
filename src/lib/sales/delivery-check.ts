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
//   - Never two open tasks of one kind on a card.
// Moving or clearing the date closes the old rule tasks and starts over; that
// lives in `resetInHomeWeekChecks`, called by setDealField. The daily
// `runDeliveryCheck` (the sales-no-show cron) catches cards the date reached.
// The rule acts as `{ system: "rule" }`; nothing is sent to Slack, email or
// anyone: Sales is private, and the card's History records what the rule did.

type DeliveryDb = Pick<typeof prisma, "salesDeal" | "salesActivity" | "$transaction">;
type Kind = "plan" | "flag";
type RuleActivity = { createdBy: string; doneAt: Date | null };
type CardRow = { id: string; ownerId: string; customValues: { value: string; updatedAt: Date }[] };

const RULE = { system: "rule" } as const;

/** The deal's In-Home Week custom value, read through the deal (at most one row), with when it was last set. */
const IN_HOME_VALUE_SELECT = {
  where: { field: { key: IN_HOME_WEEK_FIELD_KEY, entity: "DEAL" } },
  select: { value: true, updatedAt: true },
  take: 1,
} satisfies Prisma.SalesDeal$customValuesArgs;

/**
 * Which task, if any, a card needs, given what it already has. `activities`
 * holds the card's live (not archived) activities that are open, plus its next
 * plan tasks of any state. `valueSetAt` is when the current In-Home Week was
 * set: a plan task finished since then was for this date, so it is not made
 * again; one finished before then belonged to an earlier date.
 */
function neededKind(inHomeWeek: string | null, valueSetAt: Date | null, activities: RuleActivity[], now: Date): Kind | null {
  const trigger = inHomeWeekTrigger(inHomeWeek, now);
  if (trigger === "none") return null;
  if (trigger === "flag") {
    // No date AND no open next step of any kind (a flag already open is a next step too).
    return activities.some((a) => a.doneAt === null) ? null : "flag";
  }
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
  deal: { id: string; ownerId: string },
  inHomeWeek: string | null,
  valueSetAt: Date | null,
  now: Date,
): Promise<Kind | null> {
  if (inHomeWeekTrigger(inHomeWeek, now) === "none") return null;
  await lockNamesInTransaction(tx, [`delivery-check:${deal.id}`]);
  const activities = await tx.salesActivity.findMany({
    where: { dealId: deal.id, archivedAt: null, OR: [{ doneAt: null }, { createdBy: NEXT_PLAN_RULE }] },
    select: { createdBy: true, doneAt: true },
  });
  const kind = neededKind(inHomeWeek, valueSetAt, activities, now);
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
 */
export async function resetInHomeWeekChecks(
  tx: Prisma.TransactionClient,
  deal: { id: string; ownerId: string; isOpen: boolean },
  inHomeWeek: string | null,
  now: Date,
): Promise<void> {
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
}

/**
 * The daily check: for every open, unarchived Client Delivery card whose owner
 * still has Sales access, makes the task the rule calls for. Cards are read in
 * pages of DELIVERY_CHECK_PAGE, each page with one query for the cards and
 * their In-Home Week and one for their activities; only cards that need a task
 * get a transaction (their own, so one bad card rolls back alone and is tried
 * again tomorrow), which re-reads the card and its activities before writing.
 * Safe to run twice: the second run finds the first's tasks.
 */
export async function runDeliveryCheck(now: Date, db: DeliveryDb = prisma): Promise<{ planCreated: number; flagCreated: number }> {
  const cardWhere = {
    status: "OPEN",
    archivedAt: null,
    pipeline: { key: DELIVERY_GATE_PIPELINE_KEY, archivedAt: null },
    owner: SALES_MEMBER_WHERE,
  } satisfies Prisma.SalesDealWhereInput;
  const select = { id: true, ownerId: true, customValues: IN_HOME_VALUE_SELECT } satisfies Prisma.SalesDealSelect;

  const result = { planCreated: 0, flagCreated: 0 };
  let cursor: string | null = null;
  for (;;) {
    const page: CardRow[] = await db.salesDeal.findMany({
      where: cardWhere,
      select,
      orderBy: { id: "asc" },
      take: DELIVERY_CHECK_PAGE,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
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

    for (const card of page) {
      const value = card.customValues[0] ?? null;
      if (!neededKind(value?.value ?? null, value?.updatedAt ?? null, byDeal.get(card.id) ?? [], now)) continue;
      try {
        const kind = await db.$transaction(async (tx) => {
          // Re-read the card: a person may have closed it, changed its owner or moved its date since the page was read.
          const fresh = await tx.salesDeal.findFirst({ where: { id: card.id, ...cardWhere }, select });
          if (!fresh) return null;
          const current = fresh.customValues[0] ?? null;
          return applyDeliveryRule(tx, fresh, current?.value ?? null, current?.updatedAt ?? null, now);
        });
        if (kind === "plan") result.planCreated += 1;
        if (kind === "flag") result.flagCreated += 1;
      } catch (error) {
        // Logged and skipped; the card still needs its task, so tomorrow's run tries it again.
        console.error(`Sales delivery check failed for card ${card.id}:`, error);
      }
    }

    if (page.length < DELIVERY_CHECK_PAGE) break;
    cursor = page[page.length - 1].id;
  }
  return result;
}
