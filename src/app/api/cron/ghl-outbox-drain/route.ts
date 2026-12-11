import { NextResponse } from "next/server";

import { reportCronFailure } from "@/lib/cron-failure";
import { getSyncConfig } from "@/lib/ghl/config";
import { drainGhlOutboxBatch } from "@/lib/ghl/drain";
import { checkBearer } from "@/lib/secret-compare";

// Prisma + the Neon WebSocket driver require the Node.js runtime, not Edge.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// Hobby caps functions at 60 seconds.
export const maxDuration = 60;

const BATCH_SIZE = 50;
const MAX_BATCHES = 10;

/**
 * Daily reconciliation for the Sales to HighLevel sync. Changes normally leave
 * the outbox within seconds of being made (src/lib/sales/http.ts starts a drain
 * after each response). This pass picks up anything that missed that: idle
 * periods, retries that came due overnight, a drain cut short. Up to 500 rows
 * per run. Authenticated by CRON_SECRET like every other cron route.
 */
export async function GET(request: Request) {
  if (!checkBearer(request, process.env.CRON_SECRET)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    if (!(await getSyncConfig()).enabled) {
      return NextResponse.json({ ok: true, skipped: true, reason: "sync-disabled" });
    }

    const totals = { picked: 0, succeeded: 0, failed: 0, retried: 0, skipped: 0 };
    for (let batch = 0; batch < MAX_BATCHES; batch++) {
      const result = await drainGhlOutboxBatch(BATCH_SIZE);
      totals.picked += result.picked;
      totals.succeeded += result.succeeded;
      totals.failed += result.failed;
      totals.retried += result.retried;
      totals.skipped += result.skipped;
      if (result.picked === 0) break;
    }
    return NextResponse.json({ ok: true, ...totals });
  } catch (error) {
    console.error("HighLevel outbox drain failed:", error);
    await reportCronFailure("ghl-outbox-drain", error);
    return NextResponse.json({ ok: false, error: "Drain failed" }, { status: 500 });
  }
}
