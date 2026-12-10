import { toErrorResponse } from "@/lib/permissions";
import { requireSalesActor } from "@/lib/sales/actor";
import { requestMeta } from "@/lib/sales/audit";
import { contactArchiveSchema, setContactArchived } from "@/lib/sales/contact-archive";
import { contactKindFromPath } from "@/lib/sales/contacts-query";
import { fail, failResponse, readJson, respondOk } from "@/lib/sales/http";

type Context = { params: Promise<{ kind: string; contactId: string }> };

/** Archive (`{ archived: true }`) or restore (`{ archived: false }`) a person or an organization (its owner or an admin). */
export async function POST(request: Request, { params }: Context) {
  try {
    const actor = await requireSalesActor(request, null);
    const { kind: segment, contactId } = await params;
    const kind = contactKindFromPath(segment);
    if (!kind) return failResponse(fail(400, "Invalid input."));

    const body = await readJson(request, contactArchiveSchema);
    if (!body.ok) return failResponse(body);

    const result = await setContactArchived(actor, kind, contactId, body.data.archived, requestMeta(request), new Date());
    if (!result.ok) return failResponse(result);
    return respondOk({ ok: true });
  } catch (error) {
    return toErrorResponse(error);
  }
}
