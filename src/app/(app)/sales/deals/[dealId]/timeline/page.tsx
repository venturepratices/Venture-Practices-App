import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { buttonVariants } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { visibleDealWhere } from "@/lib/sales/deal-access";
import { requireSalesPage } from "@/lib/sales/page-gate";
import { loadTimelineV2 } from "@/lib/sales/timeline-v2";
import { TimelineV2 } from "@/components/sales/timeline/timeline-v2";

export const metadata: Metadata = { title: "Deal Timeline" };

// Standalone full-page deal timeline. Gated here as well as in the Sales layout.
export default async function TimelinePage({ params, searchParams }: { params: Promise<{ dealId: string }>; searchParams: Promise<{ event?: string }> }) {
  const actor = await requireSalesPage();
  const { dealId } = await params;
  const { event } = await searchParams;
  const page = await loadTimelineV2(actor, { kind: "deal", id: dealId }, null);
  if (!page) notFound();
  const { prisma } = await import("@/lib/prisma");
  const deal = await prisma.salesDeal.findFirst({ where: visibleDealWhere(actor, dealId), select: { title: true } });

  return (
    <div className="mx-auto w-full max-w-5xl py-6">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <nav className="flex min-w-0 flex-wrap items-center text-sm text-muted-foreground">
          <Link href="/sales">Sales</Link>
          <span className="mx-1 opacity-50">/</span>
          <Link href="/sales/deals">Deals</Link>
          <span className="mx-1 opacity-50">/</span>
          <span className="min-w-0 max-w-[40ch] truncate">{deal?.title ?? "Deal"}</span>
          <span className="mx-1 opacity-50">/</span>
          <span className="font-semibold text-foreground">History</span>
        </nav>
        <Link href={`/sales/deals?deal=${dealId}`} className={cn(buttonVariants({ variant: "outline", size: "sm" }), "pointer-coarse:min-h-10")}>
          ← Back to deal
        </Link>
      </div>
      <TimelineV2 target={{ kind: "deal", id: dealId }} initial={page} initialEventId={event ?? null} />
    </div>
  );
}
