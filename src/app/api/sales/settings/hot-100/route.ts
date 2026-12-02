import { NextResponse } from "next/server";

import { requireAdmin, toErrorResponse } from "@/lib/permissions";
import { requestMeta } from "@/lib/sales/audit";
import { adminActor } from "@/lib/sales/bot-admin";
import { failResponse, readJson } from "@/lib/sales/http";
import { hotSettingsSchema, loadHotSettings, updateHotSettings } from "@/lib/sales/settings";

/** Admin: the saved Hot 100 choices, `{ settings }`. */
export async function GET() {
  try {
    await requireAdmin();
    return NextResponse.json({ settings: await loadHotSettings() });
  } catch (error) {
    return toErrorResponse(error);
  }
}

/** Admin: change auto-drop days, who can see a list, or the Monday digest. Answers `{ settings }` as saved. */
export async function PATCH(request: Request) {
  try {
    const admin = await requireAdmin();
    const body = await readJson(request, hotSettingsSchema);
    if (!body.ok) return failResponse(body);

    const settings = await updateHotSettings(adminActor(admin), body.data, requestMeta(request));
    return NextResponse.json({ settings });
  } catch (error) {
    return toErrorResponse(error);
  }
}
