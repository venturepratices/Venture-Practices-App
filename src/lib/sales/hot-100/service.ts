import "server-only";

import type { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { dealOwnerWhere, type SalesActor } from "@/lib/sales/access";
import type { SalesRequestMeta } from "@/lib/sales/audit";
import { visibleDealWhere } from "@/lib/sales/deal-access";
import { recordDealAudit, type ChildAuditEvent } from "@/lib/sales/deal-audit";
import type { AddHotInput, PatchHotInput } from "@/lib/sales/hot-100/schemas";
import { streakOf } from "@/lib/sales/hot-100/streak";
import { mondayOf } from "@/lib/sales/hot-100/week";
import { visibleLeadWhere } from "@/lib/sales/lead-access";
import { recordLeadAudit } from "@/lib/sales/lead-audit";

export { mondayOf };

// A rep's personal Hot 100 list. Plain Prisma calls, scoped to the signed-in
// person's userId on every query: nobody reads or changes another rep's list.
// An entry whose deal or lead was deleted, or that its person may no longer
// see, keeps its row but is off the list: not shown, not counted, not worked.

export const HOT_CAP = 100;
export const MAX_MONDAY_PICKS = 3;
const DO_IT_SUBJECT = "Hot 100: next action done";
const DAY_MS = 86_400_000;

export const hotEntryInclude = {
  lead: { include: { person: true, organization: true } },
  deal: {
    include: {
      person: true,
      organization: true,
      stage: true,
      pipeline: { select: { stages: { where: { archivedAt: null }, select: { id: true } } } },
    },
  },
} satisfies Prisma.HotListEntryInclude;

export type HotEntryWithRefs = Prisma.HotListEntryGetPayload<{ include: typeof hotEntryInclude }>;
export type HotEntry = Prisma.HotListEntryGetPayload<Record<string, never>>;

export type AddResult = { ok: true; entry: HotEntry } | { ok: false; code: "FULL" | "NOT_FOUND" | "INVALID" };
export type DropResult = { ok: true } | { ok: false; code: "NOT_FOUND" };
export type PatchResult = { ok: true; entry: HotEntry } | { ok: false; code: "NOT_FOUND" | "MAX_PICKS" };
export type DoItResult = { ok: true; activityId: string } | { ok: false; code: "NOT_FOUND" };

/** The entries on this person's list: not dropped, and the deal or lead still there and theirs to see. */
function liveEntryWhere(actor: SalesActor) {
  const record = { archivedAt: null, ...dealOwnerWhere(actor, "everyone") };
  return {
    userId: actor.userId,
    droppedAt: null,
    OR: [
      { dealId: { not: null }, deal: record },
      { leadId: { not: null }, lead: record },
    ],
  } satisfies Prisma.HotListEntryWhereInput;
}

/** The count beside Sales > Hot 100 in the sidebar: the same entries the list shows. */
export async function countHotEntries(person: { userId: string; isAdmin: boolean }): Promise<number> {
  // An admin sees everything, so only a rep's own setting has to be read.
  const member = person.isAdmin
    ? null
    : await prisma.teamMember.findUnique({ where: { id: person.userId }, select: { salesSeesAllDeals: true } });
  return prisma.hotListEntry.count({
    where: liveEntryWhere({
      userId: person.userId,
      isAdmin: person.isAdmin,
      seesAllDeals: member?.salesSeesAllDeals ?? false,
      via: "user",
    }),
  });
}

export async function listHotEntries(actor: SalesActor): Promise<HotEntryWithRefs[]> {
  return prisma.hotListEntry.findMany({
    where: liveEntryWhere(actor),
    include: hotEntryInclude,
    orderBy: { rank: "asc" },
  });
}

export async function addHotEntry(actor: SalesActor, input: AddHotInput, now = new Date()): Promise<AddResult> {
  const { userId } = actor;
  const { leadId, dealId, note } = input;
  if ((leadId === undefined) === (dealId === undefined)) return { ok: false, code: "INVALID" };

  // The record must exist, not be archived, and be one this person may see.
  if (leadId !== undefined) {
    const lead = await prisma.salesLead.findFirst({ where: visibleLeadWhere(actor, leadId), select: { id: true } });
    if (!lead) return { ok: false, code: "NOT_FOUND" };
  } else if (dealId !== undefined) {
    const deal = await prisma.salesDeal.findFirst({ where: visibleDealWhere(actor, dealId), select: { id: true } });
    if (!deal) return { ok: false, code: "NOT_FOUND" };
  }

  const existing = await prisma.hotListEntry.findFirst({
    where: leadId !== undefined ? { userId, leadId } : { userId, dealId },
  });
  if (existing && existing.droppedAt === null) return { ok: true, entry: existing };

  const activeCount = await prisma.hotListEntry.count({ where: liveEntryWhere(actor) });
  if (activeCount >= HOT_CAP) return { ok: false, code: "FULL" };

  const max = await prisma.hotListEntry.aggregate({
    where: { userId, droppedAt: null },
    _max: { rank: true },
  });
  const rank = (max._max.rank ?? 0) + 1;

  if (existing) {
    const entry = await prisma.hotListEntry.update({
      where: { id: existing.id },
      data: { droppedAt: null, note: note ?? existing.note, addedAt: now, rank, pinnedForWeekAt: null },
    });
    return { ok: true, entry };
  }

  const entry = await prisma.hotListEntry.create({
    data: { userId, leadId: leadId ?? null, dealId: dealId ?? null, rank, note: note ?? null, addedAt: now },
  });
  return { ok: true, entry };
}

export async function dropHotEntry(userId: string, entryId: string, now = new Date()): Promise<DropResult> {
  const result = await prisma.hotListEntry.updateMany({
    where: { id: entryId, userId, droppedAt: null },
    data: { droppedAt: now, pinnedForWeekAt: null },
  });
  return result.count > 0 ? { ok: true } : { ok: false, code: "NOT_FOUND" };
}

export async function patchHotEntry(
  actor: SalesActor,
  entryId: string,
  patch: PatchHotInput,
  now = new Date(),
): Promise<PatchResult> {
  const entry = await prisma.hotListEntry.findFirst({ where: { id: entryId, ...liveEntryWhere(actor) } });
  if (!entry) return { ok: false, code: "NOT_FOUND" };

  const data: Prisma.HotListEntryUpdateInput = {};
  if (patch.rank !== undefined) data.rank = patch.rank;
  if (patch.note !== undefined) data.note = patch.note;

  if (patch.pinnedForWeek === true) {
    const alreadyPinned = entry.pinnedForWeekAt !== null && entry.pinnedForWeekAt >= mondayOf(now);
    if (!alreadyPinned) {
      const picks = await prisma.hotListEntry.count({
        where: { ...liveEntryWhere(actor), pinnedForWeekAt: { gte: mondayOf(now) } },
      });
      if (picks >= MAX_MONDAY_PICKS) return { ok: false, code: "MAX_PICKS" };
    }
    data.pinnedForWeekAt = now;
  } else if (patch.pinnedForWeek === false) {
    data.pinnedForWeekAt = null;
  }

  const updated = await prisma.hotListEntry.update({ where: { id: entryId }, data });
  return { ok: true, entry: updated };
}

/** Rewrites rank 1..n in the given order. Ids that are not this person's active entries are skipped. */
export async function reorderHotEntries(userId: string, order: string[]): Promise<void> {
  await prisma.$transaction(
    order.map((id, index) =>
      prisma.hotListEntry.updateMany({ where: { id, userId, droppedAt: null }, data: { rank: index + 1 } }),
    ),
  );
}

/**
 * Logs a finished next action: a done TASK on the underlying deal or lead, which
 * also feeds the streak, with its history row in the same transaction. Unlike
 * other activities this is open to anyone who may see the record, not only its
 * owner: a rep may keep someone else's deal on their own list.
 */
export async function recordDoIt(
  actor: SalesActor,
  entryId: string,
  meta: Partial<SalesRequestMeta> = {},
  now = new Date(),
): Promise<DoItResult> {
  return prisma.$transaction(async (tx): Promise<DoItResult> => {
    const entry = await tx.hotListEntry.findFirst({ where: { id: entryId, ...liveEntryWhere(actor) } });
    if (!entry) return { ok: false, code: "NOT_FOUND" };

    const activity = await tx.salesActivity.create({
      data: {
        type: "TASK",
        subject: DO_IT_SUBJECT,
        dueAt: now,
        hasTime: true,
        doneAt: now,
        ownerId: actor.userId,
        dealId: entry.dealId,
        leadId: entry.leadId,
        createdBy: actor.userId,
        note: null,
      },
      select: { id: true },
    });
    const event: ChildAuditEvent = {
      action: "activity_done",
      after: { activityId: activity.id, type: "TASK", subject: DO_IT_SUBJECT },
    };
    if (entry.dealId) await recordDealAudit(tx, actor, entry.dealId, event, meta);
    else if (entry.leadId) await recordLeadAudit(tx, actor, entry.leadId, event, meta);
    return { ok: true, activityId: activity.id };
  });
}

export async function hotStreak(userId: string, now: Date): Promise<number> {
  const since = new Date(now.getTime() - 60 * DAY_MS);
  const rows = await prisma.salesActivity.findMany({
    where: { createdBy: userId, subject: { startsWith: "Hot 100:" }, doneAt: { gte: since }, archivedAt: null },
    select: { doneAt: true },
  });
  const days = rows.flatMap((row) => (row.doneAt ? [row.doneAt] : []));
  return streakOf(days, now);
}

export async function getMondayPinnedIds(actor: SalesActor, now: Date): Promise<string[]> {
  const rows = await prisma.hotListEntry.findMany({
    where: { ...liveEntryWhere(actor), pinnedForWeekAt: { gte: mondayOf(now) } },
    select: { id: true },
    orderBy: { rank: "asc" },
  });
  return rows.map((row) => row.id);
}
