import { NextResponse } from "next/server";

import { toErrorResponse } from "@/lib/permissions";
import { requireSalesActor } from "@/lib/sales/actor";
import { failResponse, readJson } from "@/lib/sales/http";
import { reorderSchema } from "@/lib/sales/hot-100/schemas";
import { reorderHotEntries } from "@/lib/sales/hot-100/service";

/** Rewrites ranks to match `order` (entry ids, first is rank 1). */
export async function POST(request: Request) {
  try {
    const actor = await requireSalesActor(request, null);

    const body = await readJson(request, reorderSchema);
    if (!body.ok) return failResponse(body);

    await reorderHotEntries(actor.userId, body.data.order);
    return NextResponse.json({ ok: true });
  } catch (error) {
    return toErrorResponse(error);
  }
}
