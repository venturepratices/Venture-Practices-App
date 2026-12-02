import { NextResponse } from "next/server";

import { requireAdmin, toErrorResponse } from "@/lib/permissions";
import { loadSyncHealth } from "@/lib/sales/sync-health";

/** Admin: the sync's counters, its last 50 outbox rows and its settings. */
export async function GET() {
  try {
    await requireAdmin();
    return NextResponse.json(await loadSyncHealth());
  } catch (error) {
    return toErrorResponse(error);
  }
}
