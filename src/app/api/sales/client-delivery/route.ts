import { NextResponse } from "next/server";

import { toErrorResponse } from "@/lib/permissions";
import { requireSalesUser } from "@/lib/sales/access";
import { requestMeta } from "@/lib/sales/audit";
import { addToClientDelivery, addToClientDeliverySchema, loadClientDeliveryBoard } from "@/lib/sales/client-delivery";
import { failResponse, readJson } from "@/lib/sales/http";

/** The Client Delivery urgency board: every open card this person may see, bucketed into its four columns. */
export async function GET() {
  try {
    const actor = await requireSalesUser();
    const data = await loadClientDeliveryBoard(actor, new Date());
    return NextResponse.json(data ?? { columns: [], summary: { total: 0, overdue: 0, flagged: 0 }, members: [] });
  } catch (error) {
    return toErrorResponse(error);
  }
}

/** "+ Add to Client Delivery": starts a card by hand (201 `{ deal: { id } }`). */
export async function POST(request: Request) {
  try {
    const actor = await requireSalesUser();

    const body = await readJson(request, addToClientDeliverySchema);
    if (!body.ok) return failResponse(body);

    const result = await addToClientDelivery(actor, body.data, requestMeta(request), new Date());
    if (!result.ok) return failResponse(result);
    return NextResponse.json({ deal: result.deal }, { status: 201 });
  } catch (error) {
    return toErrorResponse(error);
  }
}
