import { NextResponse } from "next/server";

import { toErrorResponse } from "@/lib/permissions";
import { requireSalesActor } from "@/lib/sales/actor";
import { assertSameOrigin, failResponse } from "@/lib/sales/http";
import { parsePinInput, refuseUnlessVisible } from "@/lib/sales/timeline-pin-target";
import { unpinEvent } from "@/lib/sales/timeline-pins";

type Context = { params: Promise<{ kind: string; eventId: string }> };

/** Removes the signed-in person's star. Unpinning something not pinned is fine. */
export async function DELETE(request: Request, { params }: Context) {
  try {
    const actor = await requireSalesActor(request, null);
    const blocked = assertSameOrigin(request);
    if (blocked) return failResponse(blocked);
    const { kind, eventId } = await params;
    const query = new URL(request.url).searchParams;

    const input = parsePinInput({ targetKind: query.get("targetKind"), targetId: query.get("targetId"), eventKind: kind, eventId });
    if ("ok" in input) return failResponse(input);
    const hidden = await refuseUnlessVisible(actor, input.target);
    if (hidden) return failResponse(hidden);

    await unpinEvent(actor, input.target, input.key);
    return NextResponse.json({ ok: true });
  } catch (error) {
    return toErrorResponse(error);
  }
}
