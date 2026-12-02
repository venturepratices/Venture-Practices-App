import { NextResponse } from "next/server";

import { toErrorResponse } from "@/lib/permissions";
import { requireSalesActor } from "@/lib/sales/actor";
import { failResponse, readJson } from "@/lib/sales/http";
import { addHotSchema } from "@/lib/sales/hot-100/schemas";
import { addHotEntry } from "@/lib/sales/hot-100/service";
import { loadHotListView } from "@/lib/sales/hot-100/view";

// Hot 100 is a person's own list: bots never reach it (scope null).

/** The signed-in person's list, with streak and this week's Monday picks. */
export async function GET(request: Request) {
  try {
    const actor = await requireSalesActor(request, null);
    const view = await loadHotListView(actor, new Date());
    return NextResponse.json(view);
  } catch (error) {
    return toErrorResponse(error);
  }
}

/** Add a lead or deal. 409 `{ code: "FULL" }` when the list already holds 100. */
export async function POST(request: Request) {
  try {
    const actor = await requireSalesActor(request, null);

    const body = await readJson(request, addHotSchema);
    if (!body.ok) return failResponse(body);

    const result = await addHotEntry(actor.userId, body.data, new Date());
    if (!result.ok) {
      if (result.code === "FULL") {
        return NextResponse.json({ error: "Your Hot 100 is full.", code: "FULL" }, { status: 409 });
      }
      if (result.code === "NOT_FOUND") {
        return NextResponse.json({ error: "Not found.", code: "NOT_FOUND" }, { status: 404 });
      }
      return NextResponse.json({ error: "Invalid input." }, { status: 400 });
    }
    return NextResponse.json({ entry: result.entry }, { status: 201 });
  } catch (error) {
    return toErrorResponse(error);
  }
}
