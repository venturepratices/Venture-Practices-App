import { NextResponse } from "next/server";

import { toErrorResponse } from "@/lib/permissions";
import { chargeBotRows, requireSalesActor } from "@/lib/sales/actor";
import { fail, failResponse } from "@/lib/sales/http";
import { LEAD_NOT_FOUND } from "@/lib/sales/lead-access";
import { readTimelineCursor } from "@/lib/sales/timeline";
import { loadTimelineV2 } from "@/lib/sales/timeline-v2";

type Context = { params: Promise<{ leadId: string }> };

/** One page of a lead's unified timeline, newest first. A lead this person may not see is "Lead not found." (404). */
export async function GET(request: Request, { params }: Context) {
  try {
    const actor = await requireSalesActor(request, "read");
    const { leadId } = await params;

    const page = await loadTimelineV2(actor, { kind: "lead", id: leadId }, readTimelineCursor(request));
    if (!page) return failResponse(fail(404, LEAD_NOT_FOUND));
    await chargeBotRows(actor, page.events.length);
    return NextResponse.json(page);
  } catch (error) {
    return toErrorResponse(error);
  }
}
