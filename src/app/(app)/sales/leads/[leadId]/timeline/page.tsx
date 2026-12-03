import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { requireSalesPage } from "@/lib/sales/page-gate";
import { loadTimelineV2 } from "@/lib/sales/timeline-v2";
import { TimelineV2 } from "@/components/sales/timeline/timeline-v2";

export const metadata: Metadata = { title: "Lead Timeline" };

// Standalone full-page lead timeline. Gated here as well as in the Sales layout.
export default async function TimelinePage({ params }: { params: Promise<{ leadId: string }> }) {
  const actor = await requireSalesPage();
  const { leadId } = await params;
  const page = await loadTimelineV2(actor, { kind: "lead", id: leadId }, null);
  if (!page) notFound();

  return (
    <div className="mx-auto w-full max-w-5xl py-6">
      <nav className="mb-4 flex flex-wrap items-center text-sm text-muted-foreground">
        <Link href="/sales">Sales</Link>
        <span className="mx-1 opacity-50">/</span>
        <Link href="/sales/leads">Leads</Link>
        <span className="mx-1 opacity-50">/</span>
        <span className="font-semibold text-foreground">Timeline</span>
      </nav>
      <TimelineV2 target={{ kind: "lead", id: leadId }} initial={page} />
    </div>
  );
}
