import { CalendarCheck, CheckCircle2, Mail, Phone } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { NextUpData } from "@/lib/sales/timeline-v2";

const ICON = { call: Phone, booking: CalendarCheck, task: CheckCircle2, email: Mail } as const;

export function NextUp({ data }: { data: NextUpData | null }) {
  if (!data) return null;
  const Icon = ICON[data.kind];
  return (
    <section aria-label="Next up" className="flex items-center gap-3 rounded-lg border bg-card px-4 py-3">
      <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-secondary-accent text-white">
        <Icon className="size-4" aria-hidden="true" />
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-2">
          <span className="text-[10.5px] font-bold uppercase tracking-wide text-muted-foreground">Next up</span>
          <span className="text-xs font-medium text-secondary-accent">{data.whenLabel}</span>
        </div>
        <div className="truncate text-sm font-semibold">{data.title}</div>
        <div className="truncate text-xs text-muted-foreground">{data.subtitle}</div>
      </div>
      {data.actionLink && (
        <Button size="sm" variant="outline" render={<a href={data.actionLink} />}>
          Open
        </Button>
      )}
    </section>
  );
}
