import { toErrorResponse } from "@/lib/permissions";
import { requireSalesActor } from "@/lib/sales/actor";
import { requestMeta } from "@/lib/sales/audit";
import { addDealLink, dealLinkSchema } from "@/lib/sales/deal-links";
import { failResponse, readJson, respondOk } from "@/lib/sales/http";

type Context = { params: Promise<{ dealId: string }> };

/** Pin a document link on a deal (`{ label, url }`, https only; owner or admin). Answers 201 `{ link }`. */
export async function POST(request: Request, { params }: Context) {
  try {
    const actor = await requireSalesActor(request, null);
    const { dealId } = await params;

    const body = await readJson(request, dealLinkSchema);
    if (!body.ok) return failResponse(body);

    const result = await addDealLink(actor, dealId, body.data, requestMeta(request));
    if (!result.ok) return failResponse(result);
    return respondOk({ link: result.link }, 201);
  } catch (error) {
    return toErrorResponse(error);
  }
}
