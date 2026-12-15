import { NextResponse } from "next/server";

import { toErrorResponse } from "@/lib/permissions";
import { requestMeta } from "@/lib/sales/audit";
import { requireSalesActor } from "@/lib/sales/actor";
import { addToClientDelivery, addToClientDeliverySchema, loadClientDeliveryBoard } from "@/lib/sales/client-delivery";
import { failResponse, readJson } from "@/lib/sales/http";

/**
 * The Client Delivery urgency board: every open card this person may see,
 * bucketed into its four columns. Not open to bots yet (no Client Delivery
 * scope exists); a bot key is refused the same as any other route scoped null.
 */
export async function GET(request: Request) {
  try {
    const actor = await requireSalesActor(request, null);
    const data = await loadClientDeliveryBoard(actor, new Date());
    return NextResponse.json(data ?? { columns: [], summary: { total: 0, overdue: 0, flagged: 0 }, members: [] });
  } catch (error) {
    return toErrorResponse(error);
  }
}

/** "+ Add to Client Delivery": starts a card by hand (201 `{ deal: { id } }`). Not open to bots. */
export async function POST(request: Request) {
  try {
    const actor = await requireSalesActor(request, null);

    const body = await readJson(request, addToClientDeliverySchema);
    if (!body.ok) return failResponse(body);

    const result = await addToClientDelivery(actor, body.data, requestMeta(request), new Date());
    if (!result.ok) return failResponse(result);
    return NextResponse.json({ deal: result.deal }, { status: 201 });
  } catch (error) {
    return toErrorResponse(error);
  }
}
