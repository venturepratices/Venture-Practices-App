import { toErrorResponse } from "@/lib/permissions";
import { requireSalesActor } from "@/lib/sales/actor";
import { requestMeta } from "@/lib/sales/audit";
import { createDeliveryCard, deliveryCardSchema } from "@/lib/sales/delivery-handoff";
import { failResponse, readJson, respondOk } from "@/lib/sales/http";

type Context = { params: Promise<{ dealId: string }> };

/** Hand a Sales deal off to Client Delivery: one new card in the stage picked (201 `{ deal: { id } }`). */
export async function POST(request: Request, { params }: Context) {
  try {
    const actor = await requireSalesActor(request, null);
    const { dealId } = await params;

    const body = await readJson(request, deliveryCardSchema);
    if (!body.ok) return failResponse(body);

    const result = await createDeliveryCard(actor, dealId, body.data, requestMeta(request), new Date());
    if (!result.ok) return failResponse(result);
    return respondOk({ deal: result.deal }, 201);
  } catch (error) {
    return toErrorResponse(error);
  }
}
