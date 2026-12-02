import { NextResponse } from "next/server";

import { requireAdmin, toErrorResponse } from "@/lib/permissions";
import { failResponse, readJson } from "@/lib/sales/http";
import { saveSyncConfig, syncConfigSchema } from "@/lib/sales/sync-health";

/** Admin: replace the pipeline, stage, lost reason and custom field maps, or the archived tag. Only the fields sent change. */
export async function PUT(request: Request) {
  try {
    await requireAdmin();
    const body = await readJson(request, syncConfigSchema);
    if (!body.ok) return failResponse(body);

    await saveSyncConfig(body.data);
    return NextResponse.json({ ok: true });
  } catch (error) {
    return toErrorResponse(error);
  }
}
