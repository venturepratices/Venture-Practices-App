import { requireAdmin, toErrorResponse } from "@/lib/permissions";
import { prisma } from "@/lib/prisma";
import { assertSameOrigin, failResponse, respondOk } from "@/lib/sales/http";

export const maxDuration = 60;

/**
 * Admin: queue a deal.created push for every open deal with no HighLevel
 * opportunity. No person made these changes, so the rows are written straight
 * to the outbox. The key is fixed per deal, so running it twice queues each
 * deal once.
 */
export async function POST(request: Request) {
  try {
    await requireAdmin();
    const blocked = assertSameOrigin(request);
    if (blocked) return failResponse(blocked);

    const deals = await prisma.salesDeal.findMany({
      where: { status: "OPEN", ghlOpportunityId: null, archivedAt: null },
      select: { id: true, title: true },
    });

    const now = new Date();
    const { count } = await prisma.ghlSyncOutbox.createMany({
      data: deals.map((deal) => ({
        kind: "deal.created",
        entityType: "SalesDeal",
        entityId: deal.id,
        payload: { before: null, after: { id: deal.id, title: deal.title, backfill: true } },
        idempotencyKey: `deal.created:${deal.id}:backfill`,
        status: "pending",
        attempts: 0,
        nextAttemptAt: now,
      })),
      skipDuplicates: true,
    });

    return respondOk({ ok: true, openWithoutOpportunity: deals.length, queued: count, alreadyQueued: deals.length - count });
  } catch (error) {
    return toErrorResponse(error);
  }
}
