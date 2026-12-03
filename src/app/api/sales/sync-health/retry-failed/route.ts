import { requireAdmin, toErrorResponse } from "@/lib/permissions";
import { prisma } from "@/lib/prisma";
import { assertSameOrigin, failResponse, respondOk } from "@/lib/sales/http";

/** Admin: put every failed outbox row back in the queue with a fresh attempt count. */
export async function POST(request: Request) {
  try {
    await requireAdmin();
    const blocked = assertSameOrigin(request);
    if (blocked) return failResponse(blocked);

    const { count } = await prisma.ghlSyncOutbox.updateMany({
      where: { status: "failed" },
      data: { status: "pending", attempts: 0, nextAttemptAt: new Date() },
    });
    return respondOk({ ok: true, requeued: count });
  } catch (error) {
    return toErrorResponse(error);
  }
}
