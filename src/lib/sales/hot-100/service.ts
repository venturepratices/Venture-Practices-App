import "server-only";

import type { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import type { AddHotInput, PatchHotInput } from "@/lib/sales/hot-100/schemas";
import { streakOf } from "@/lib/sales/hot-100/streak";
import { mondayOf } from "@/lib/sales/hot-100/week";

export { mondayOf };

// A rep's personal Hot 100 list. Plain Prisma calls, scoped to the signed-in
// person's userId on every query: nobody reads or changes another rep's list.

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

export async function listHotEntries(userId: string): Promise<HotEntryWithRefs[]> {
  return prisma.hotListEntry.findMany({
    where: { userId, droppedAt: null },
    include: hotEntryInclude,
    orderBy: { rank: "asc" },
  });
}

export async function addHotEntry(userId: string, input: AddHotInput, now = new Date()): Promise<AddResult> {
  const { leadId, dealId, note } = input;
  if ((leadId === undefined) === (dealId === undefined)) return { ok: false, code: "INVALID" };

  // The record must exist and not be archived.
  if (leadId !== undefined) {
    const lead = await prisma.salesLead.findFirst({ where: { id: leadId, archivedAt: null }, select: { id: true } });
    if (!lead) return { ok: false, code: "NOT_FOUND" };
  } else if (dealId !== undefined) {
    const deal = await prisma.salesDeal.findFirst({ where: { id: dealId, archivedAt: null }, select: { id: true } });
    if (!deal) return { ok: false, code: "NOT_FOUND" };
  }

  const existing = await prisma.hotListEntry.findFirst({
    where: leadId !== undefined ? { userId, leadId } : { userId, dealId },
  });
  if (existing && existing.droppedAt === null) return { ok: true, entry: existing };

  const activeCount = await prisma.hotListEntry.count({ where: { userId, droppedAt: null } });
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
  userId: string,
  entryId: string,
  patch: PatchHotInput,
  now = new Date(),
): Promise<PatchResult> {
  const entry = await prisma.hotListEntry.findFirst({ where: { id: entryId, userId, droppedAt: null } });
  if (!entry) return { ok: false, code: "NOT_FOUND" };

  const data: Prisma.HotListEntryUpdateInput = {};
  if (patch.rank !== undefined) data.rank = patch.rank;
  if (patch.note !== undefined) data.note = patch.note;

  if (patch.pinnedForWeek === true) {
    const alreadyPinned = entry.pinnedForWeekAt !== null && entry.pinnedForWeekAt >= mondayOf(now);
    if (!alreadyPinned) {
      const picks = await prisma.hotListEntry.count({
        where: { userId, droppedAt: null, pinnedForWeekAt: { gte: mondayOf(now) } },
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

/** Logs a finished next action: a done TASK on the underlying deal or lead, which also feeds the streak. */
export async function recordDoIt(userId: string, entryId: string, now = new Date()): Promise<DoItResult> {
  const entry = await prisma.hotListEntry.findFirst({ where: { id: entryId, userId, droppedAt: null } });
  if (!entry) return { ok: false, code: "NOT_FOUND" };

  const activity = await prisma.salesActivity.create({
    data: {
      type: "TASK",
      subject: DO_IT_SUBJECT,
      dueAt: now,
      hasTime: true,
      doneAt: now,
      ownerId: userId,
      dealId: entry.dealId,
      leadId: entry.leadId,
      createdBy: userId,
      note: null,
    },
    select: { id: true },
  });
  return { ok: true, activityId: activity.id };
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

export async function getMondayPinnedIds(userId: string, now: Date): Promise<string[]> {
  const rows = await prisma.hotListEntry.findMany({
    where: { userId, droppedAt: null, pinnedForWeekAt: { gte: mondayOf(now) } },
    select: { id: true },
    orderBy: { rank: "asc" },
  });
  return rows.map((row) => row.id);
}
