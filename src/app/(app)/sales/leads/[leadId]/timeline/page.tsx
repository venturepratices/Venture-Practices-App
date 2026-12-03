import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { buttonVariants } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { visibleLeadWhere } from "@/lib/sales/lead-access";
import { requireSalesPage } from "@/lib/sales/page-gate";
import { loadTimelineV2 } from "@/lib/sales/timeline-v2";
import { TimelineV2 } from "@/components/sales/timeline/timeline-v2";

export const metadata: Metadata = { title: "Lead Timeline" };

// Standalone full-page lead timeline. Gated here as well as in the Sales layout.
export default async function TimelinePage({ params, searchParams }: { params: Promise<{ leadId: string }>; searchParams: Promise<{ event?: string }> }) {
  const actor = await requireSalesPage();
  const { leadId } = await params;
  const { event } = await searchParams;
  const page = await loadTimelineV2(actor, { kind: "lead", id: leadId }, null);
  if (!page) notFound();
  const { prisma } = await import("@/lib/prisma");
  const lead = await prisma.salesLead.findFirst({ where: visibleLeadWhere(actor, leadId), select: { title: true } });

  return (
    <div className="mx-auto w-full max-w-5xl py-6">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <nav className="flex min-w-0 flex-wrap items-center text-sm text-muted-foreground">
          <Link href="/sales">Sales</Link>
          <span className="mx-1 opacity-50">/</span>
          <Link href="/sales/leads">Leads</Link>
          <span className="mx-1 opacity-50">/</span>
          <span className="min-w-0 max-w-[40ch] truncate">{lead?.title ?? "Lead"}</span>
          <span className="mx-1 opacity-50">/</span>
          <span className="font-semibold text-foreground">History</span>
        </nav>
        <Link href={`/sales/leads?lead=${leadId}`} className={cn(buttonVariants({ variant: "outline", size: "sm" }), "pointer-coarse:min-h-10")}>
          ← Back to lead
        </Link>
      </div>
      <TimelineV2 target={{ kind: "lead", id: leadId }} initial={page} initialEventId={event ?? null} />
    </div>
  );
}
