import { NextResponse } from "next/server";

import { toErrorResponse } from "@/lib/permissions";
import { requireSalesActor } from "@/lib/sales/actor";
import { failResponse, readJson } from "@/lib/sales/http";
import { doItSchema } from "@/lib/sales/hot-100/schemas";
import { hotStreak, recordDoIt } from "@/lib/sales/hot-100/service";

/** Marks the next action on an entry done: logs a finished task on its deal or lead and answers with the new streak. */
export async function POST(request: Request) {
  try {
    const actor = await requireSalesActor(request, null);

    const body = await readJson(request, doItSchema);
    if (!body.ok) return failResponse(body);

    const now = new Date();
    const result = await recordDoIt(actor.userId, body.data.id, now);
    if (!result.ok) return NextResponse.json({ error: "Not on your Hot 100." }, { status: 404 });

    const streak = await hotStreak(actor.userId, now);
    return NextResponse.json({ ok: true, streak }, { status: 201 });
  } catch (error) {
    return toErrorResponse(error);
  }
}
