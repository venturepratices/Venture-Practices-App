import { NextResponse } from "next/server";

import { runClientDeliveryCheck } from "@/lib/sales/client-delivery";
import { notify } from "@/lib/notify";

// Prisma + the Neon WebSocket driver require the Node.js runtime, not Edge.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * The Monday Client Delivery check (Robert's spec, docs/superpowers/plans/
 * 2026-12-15-client-delivery-tracker-scope.md): any open Client Delivery deal
 * whose In-Home Week is within the trigger window or past, with no mailing
 * plan already in motion, gets a dated "Build the next mailing plan" task and
 * a DM to its owner. A deal with no date at all stays flagged on the board —
 * this check creates nothing for that case (see client-delivery.ts). Runs
 * once a week by the Vercel Cron job in vercel.json, authenticated the same
 * CRON_SECRET-bearer way as every other cron route.
 */
export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET;
  const authHeader = request.headers.get("authorization");
  if (!secret || authHeader !== `Bearer ${secret}`) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const now = new Date();
  const result = await runClientDeliveryCheck(now);

  for (const deal of result.created) {
    await notify({
      recipientId: deal.ownerId,
      type: "CLIENT_DELIVERY_DUE",
      entityType: "SalesDeal",
      entityId: deal.dealId,
      entityLabel: deal.title,
      title: `Build the next mailing plan: ${deal.title}`,
      lines: [deal.overdue ? "In-Home Week has passed" : "In-Home Week is within 60 days"],
      linkPath: "/sales/client-delivery",
    });
  }

  return NextResponse.json({ ok: true, checked: result.checked, created: result.created.length });
}
