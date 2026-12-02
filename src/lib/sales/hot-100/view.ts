import "server-only";

import { prisma } from "@/lib/prisma";
import type { SalesActor } from "@/lib/sales/access";
import { heatOf, type Heat } from "@/lib/sales/hot-100/heat";
import { scoreOf, type ScoreBreakdown } from "@/lib/sales/hot-100/score";
import {
  getMondayPinnedIds,
  HOT_CAP,
  hotStreak,
  listHotEntries,
  type HotEntryWithRefs,
} from "@/lib/sales/hot-100/service";

const DAY_MS = 86_400_000;

export type HotListRow = {
  id: string;
  rank: number;
  kind: "deal" | "lead";
  /** The deal or lead id, for opening its panel. */
  recordId: string;
  title: string;
  personName: string | null;
  organizationName: string | null;
  stageName: string | null;
  source: string | null;
  note: string | null;
  addedAt: string;
  lastTouchAt: string | null;
  heat: Heat;
  score: ScoreBreakdown;
  pinnedForWeek: boolean;
};

export type HotListView = {
  entries: HotListRow[];
  streak: number;
  mondayPinnedIds: string[];
  cap: 100;
};

async function rowFor(
  entry: HotEntryWithRefs,
  actor: SalesActor,
  mondayPinned: Set<string>,
  now: Date,
): Promise<HotListRow> {
  const deal = entry.deal;
  const lead = entry.lead;
  const record = deal ?? lead;
  const target = entry.dealId ? { dealId: entry.dealId } : { leadId: entry.leadId };

  const [lastActivity, recentCount] = await Promise.all([
    prisma.salesActivity.findFirst({
      where: { ...target, doneAt: { not: null }, archivedAt: null },
      orderBy: { doneAt: "desc" },
      select: { doneAt: true },
    }),
    prisma.salesActivity.count({
      where: { ...target, archivedAt: null, doneAt: { gte: new Date(now.getTime() - 14 * DAY_MS) } },
    }),
  ]);

  const lastTouchAt = lastActivity?.doneAt ?? null;
  const daysSinceLastTouch = lastTouchAt ? Math.max(0, (now.getTime() - lastTouchAt.getTime()) / DAY_MS) : null;
  const source = deal?.source ?? lead?.source ?? null;

  const score = scoreOf({
    source,
    stagePosition: deal ? deal.stage.position : null,
    stageCount: deal ? deal.pipeline.stages.length : 0,
    ownerMatchesViewer: record ? record.ownerId === actor.userId : false,
    activityCountLast14d: recentCount,
    daysSinceLastTouch,
  });

  return {
    id: entry.id,
    rank: entry.rank,
    kind: entry.dealId ? "deal" : "lead",
    recordId: entry.dealId ?? entry.leadId ?? "",
    title: record?.title ?? "",
    personName: record?.person?.name ?? null,
    organizationName: record?.organization?.name ?? null,
    stageName: deal ? deal.stage.name : null,
    source,
    note: entry.note,
    addedAt: entry.addedAt.toISOString(),
    lastTouchAt: lastTouchAt ? lastTouchAt.toISOString() : null,
    heat: heatOf(lastTouchAt, now),
    score,
    pinnedForWeek: mondayPinned.has(entry.id),
  };
}

export async function loadHotListView(actor: SalesActor, now: Date): Promise<HotListView> {
  const [entries, streak, mondayPinnedIds] = await Promise.all([
    listHotEntries(actor.userId),
    hotStreak(actor.userId, now),
    getMondayPinnedIds(actor.userId, now),
  ]);
  const pinned = new Set(mondayPinnedIds);
  const rows = await Promise.all(entries.map((entry) => rowFor(entry, actor, pinned, now)));
  return { entries: rows, streak, mondayPinnedIds, cap: HOT_CAP };
}
