import { NextResponse } from "next/server";

import { toErrorResponse } from "@/lib/permissions";
import { requireSalesActor } from "@/lib/sales/actor";
import { clearDemoHotEntries, seedDemoHotEntries } from "@/lib/sales/hot-100/demo";
import { assertSameOrigin, failResponse } from "@/lib/sales/http";

// Admin-only demo seed for Hot 100. Creates (or revives) five fake practices
// owned by the caller and pins them to the caller's own Hot 100. Delete clears
// them again. Bots never reach this route (scope null).

export async function POST(request: Request) {
  try {
    const actor = await requireSalesActor(request, null);
    const blocked = assertSameOrigin(request);
    if (blocked) return failResponse(blocked);
    if (!actor.isAdmin) {
      return NextResponse.json({ error: "Admins only." }, { status: 403 });
    }
    const result = await seedDemoHotEntries(actor, new Date());
    if (!result.ok) {
      const message =
        result.code === "NO_PIPELINE"
          ? "No active sales pipeline found. Add one before loading the demo."
          : "No open stage found on the first sales pipeline.";
      return NextResponse.json({ error: message, code: result.code }, { status: 409 });
    }
    return NextResponse.json(
      { ok: true, createdDeals: result.createdDeals, pinnedEntries: result.pinnedEntries },
      { status: 201 },
    );
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function DELETE(request: Request) {
  try {
    const actor = await requireSalesActor(request, null);
    const blocked = assertSameOrigin(request);
    if (blocked) return failResponse(blocked);
    if (!actor.isAdmin) {
      return NextResponse.json({ error: "Admins only." }, { status: 403 });
    }
    const result = await clearDemoHotEntries(actor);
    return NextResponse.json({ ok: true, removedDeals: result.removedDeals });
  } catch (error) {
    return toErrorResponse(error);
  }
}
