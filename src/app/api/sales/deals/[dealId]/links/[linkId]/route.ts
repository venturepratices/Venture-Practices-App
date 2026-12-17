import { toErrorResponse } from "@/lib/permissions";
import { requireSalesActor } from "@/lib/sales/actor";
import { requestMeta } from "@/lib/sales/audit";
import { removeDealLink } from "@/lib/sales/deal-links";
import { assertSameOrigin, failResponse, respondOk } from "@/lib/sales/http";

type Context = { params: Promise<{ dealId: string; linkId: string }> };

/** Remove a pinned document link from a deal (owner or admin). Answers `{ ok: true }`. */
export async function DELETE(request: Request, { params }: Context) {
  try {
    const actor = await requireSalesActor(request, null);
    const blocked = assertSameOrigin(request);
    if (blocked) return failResponse(blocked);
    const { dealId, linkId } = await params;

    const result = await removeDealLink(actor, dealId, linkId, requestMeta(request));
    if (!result.ok) return failResponse(result);
    return respondOk({ ok: true });
  } catch (error) {
    return toErrorResponse(error);
  }
}
