import { NextResponse } from "next/server";

import { toErrorResponse } from "@/lib/permissions";
import { requireSalesActor } from "@/lib/sales/actor";
import { assertSameOrigin, fail, failResponse } from "@/lib/sales/http";
import { parsePinInput, refuseUnlessVisible } from "@/lib/sales/timeline-pin-target";
import { pinEvent } from "@/lib/sales/timeline-pins";

/** Stars one timeline event for the signed-in person. Pinning twice is fine. */
export async function POST(request: Request) {
  try {
    const actor = await requireSalesActor(request, null);
    const blocked = assertSameOrigin(request);
    if (blocked) return failResponse(blocked);
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object") return failResponse(fail(400, "Invalid input."));

    const input = parsePinInput(body);
    if ("ok" in input) return failResponse(input);
    const hidden = await refuseUnlessVisible(actor, input.target);
    if (hidden) return failResponse(hidden);

    await pinEvent(actor, input.target, input.key);
    return NextResponse.json({ ok: true });
  } catch (error) {
    return toErrorResponse(error);
  }
}
