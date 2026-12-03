import { cn } from "@/lib/utils";
import type { SnapshotStripData } from "@/lib/sales/timeline-snapshot";

type Card = { label: string; value: string; sub?: string; tone?: string };

export function SnapshotStrip({ data }: { data: SnapshotStripData | null }) {
  if (!data) return null;
  const won = data.dealValue?.status.toUpperCase().includes("WON");
  const cards: Card[] = [
    { label: "Deal value", value: data.dealValue?.amountLabel ?? "None", sub: data.dealValue?.status, tone: won ? "text-emerald-600 dark:text-emerald-400" : undefined },
    { label: "Total touches", value: String(data.totalTouches.count), sub: data.totalTouches.spanLabel, tone: "text-primary" },
    { label: "Response rate", value: `${data.responseRate.percent}%`, sub: data.responseRate.detail },
    { label: "Avg reply", value: data.avgReply.label, sub: data.avgReply.fastestLabel },
    { label: "Journey", value: data.journeyDays ? `${data.journeyDays.count} days` : "None", sub: data.journeyDays?.detail },
  ];
  return (
    <section aria-label="Lead stats" className="grid grid-cols-2 gap-2.5 sm:grid-cols-5">
      {cards.map((c) => (
        <div key={c.label} className="rounded-lg border bg-card px-3.5 py-3">
          <div className="text-[10.5px] font-bold uppercase tracking-wide text-muted-foreground">{c.label}</div>
          <div className={cn("mt-0.5 text-xl font-bold", c.tone)}>{c.value}</div>
          {c.sub && <div className="mt-0.5 text-[11px] text-muted-foreground">{c.sub}</div>}
        </div>
      ))}
    </section>
  );
}
