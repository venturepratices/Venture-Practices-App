import { NextResponse } from "next/server";

import { reportCronFailure } from "@/lib/cron-failure";
import { scheduleGhlDrain } from "@/lib/ghl/drain";
import { runDeliveryCheck } from "@/lib/sales/delivery-check";
import { applyMissedMeetingRule } from "@/lib/sales/no-show";
import { checkBearer } from "@/lib/secret-compare";

// Prisma + the Neon WebSocket driver require the Node.js runtime, not Edge.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Daily missed-meeting pass for Sales (spec rule 5, Decision 1): a meeting on
 * an open deal not marked done by the end of its day moves the deal to No Show,
 * is marked missed, and gets a reschedule call. See src/lib/sales/no-show.ts.
 * Triggered by the Vercel Cron job in vercel.json at 11:00 UTC (6 or 7 AM
 * Eastern), authenticated by CRON_SECRET like every other cron route. Sales is
 * private, so this sends nothing to Slack or email; the deal's history records
 * what the rule did.
 *
 * The same run also does the daily in-home-week check for Client Delivery cards
 * (src/lib/sales/delivery-check.ts): the next-plan task and the missing-date
 * flag. The two jobs are independent: one failing is reported to Sentry and
 * answers 500, but never hides the other's result.
 */
export async function GET(request: Request) {
  if (!checkBearer(request, process.env.CRON_SECRET)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const now = new Date();
  let failed = false;
  let missed = { moved: 0, meetingsMarked: 0 };
  let delivery = { planCreated: 0, flagCreated: 0, failed: 0 };

  try {
    missed = await applyMissedMeetingRule(now);
  } catch (error) {
    failed = true;
    console.error("Sales missed-meeting rule failed:", error instanceof Error ? error.message : "unknown error");
    await reportCronFailure("sales-no-show", error);
  }
  try {
    delivery = await runDeliveryCheck(now);
    // A card that failed was logged and skipped (tomorrow's run tries it again), but it must not stay silent.
    if (delivery.failed > 0) {
      failed = true;
      await reportCronFailure(
        "sales-delivery-check",
        new Error(`${delivery.failed} Client Delivery ${delivery.failed === 1 ? "card" : "cards"} failed the in-home-week check.`),
      );
    }
  } catch (error) {
    failed = true;
    console.error("Sales in-home-week check failed:", error instanceof Error ? error.message : "unknown error");
    await reportCronFailure("sales-delivery-check", error);
  }

  scheduleGhlDrain();
  const { failed: deliveryCardsFailed, ...deliveryCounts } = delivery;
  return NextResponse.json({ ok: !failed, ...missed, ...deliveryCounts, deliveryCardsFailed }, { status: failed ? 500 : 200 });
}
