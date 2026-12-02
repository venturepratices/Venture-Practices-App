import { NextResponse } from "next/server";

import { toErrorResponse } from "@/lib/permissions";
import { requireSalesActor } from "@/lib/sales/actor";
import { assertSameOrigin, failResponse, readJson } from "@/lib/sales/http";
import { patchHotSchema } from "@/lib/sales/hot-100/schemas";
import { dropHotEntry, patchHotEntry } from "@/lib/sales/hot-100/service";

type Context = { params: Promise<{ entryId: string }> };

const NOT_FOUND = "Not on your Hot 100.";

/** Change the rank or note, or pin to / unpin from this week's Monday Top 3 (409 `MAX_PICKS` past three). */
export async function PATCH(request: Request, { params }: Context) {
  try {
    const actor = await requireSalesActor(request, null);
    const { entryId } = await params;

    const body = await readJson(request, patchHotSchema);
    if (!body.ok) return failResponse(body);

    const result = await patchHotEntry(actor.userId, entryId, body.data, new Date());
    if (!result.ok) {
      if (result.code === "MAX_PICKS") {
        return NextResponse.json({ error: "You can pick up to 3 for Monday.", code: "MAX_PICKS" }, { status: 409 });
      }
      return NextResponse.json({ error: NOT_FOUND }, { status: 404 });
    }
    return NextResponse.json({ entry: result.entry });
  } catch (error) {
    return toErrorResponse(error);
  }
}

/** Drop from the list (soft: the row is kept and can be revived). */
export async function DELETE(request: Request, { params }: Context) {
  try {
    const actor = await requireSalesActor(request, null);
    const blocked = assertSameOrigin(request);
    if (blocked) return failResponse(blocked);
    const { entryId } = await params;

    const result = await dropHotEntry(actor.userId, entryId, new Date());
    if (!result.ok) return NextResponse.json({ error: NOT_FOUND }, { status: 404 });
    return NextResponse.json({ ok: true });
  } catch (error) {
    return toErrorResponse(error);
  }
}
