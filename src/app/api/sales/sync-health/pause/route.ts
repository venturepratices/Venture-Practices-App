import { z } from "zod";

import { requireAdmin, toErrorResponse } from "@/lib/permissions";
import { prisma } from "@/lib/prisma";
import { failResponse, readJson, respondOk } from "@/lib/sales/http";

const bodySchema = z.strictObject({ paused: z.boolean() });

/** Admin: pause or resume the push to HighLevel. Paused rows stay queued. */
export async function POST(request: Request) {
  try {
    await requireAdmin();
    const body = await readJson(request, bodySchema);
    if (!body.ok) return failResponse(body);

    const pausedAt = body.data.paused ? new Date() : null;
    await prisma.ghlSyncConfig.upsert({
      where: { id: "singleton" },
      create: { id: "singleton", pausedAt },
      update: { pausedAt },
    });
    return respondOk({ ok: true, paused: body.data.paused });
  } catch (error) {
    return toErrorResponse(error);
  }
}
