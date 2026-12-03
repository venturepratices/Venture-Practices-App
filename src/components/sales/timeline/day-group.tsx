import { EventRow, KIND_TINT } from "@/components/sales/timeline/event-row";
import { cn } from "@/lib/utils";
import type { TimelineEventKind, TimelineEventV2 } from "@/lib/sales/timeline-sources";

type Day = { dateLabel: string; relLabel: string; countsByKind: Partial<Record<TimelineEventKind, number>>; events: TimelineEventV2[]; monthKey: string };

export function DayGroup({ day, onOpen, onTogglePin, pins }: { day: Day; onOpen: (eventId: string) => void; onTogglePin: (event: TimelineEventV2) => void; pins: Set<string> }) {
  const counts = Object.entries(day.countsByKind) as Array<[TimelineEventKind, number]>;
  return (
    <section data-month={day.monthKey} aria-label={day.dateLabel}>
      <div className="sticky top-14 z-[5] flex items-baseline gap-2 border-b bg-background px-2 py-2">
        <h3 className="text-sm font-bold">{day.dateLabel}</h3>
        <span className="text-xs text-muted-foreground">{day.relLabel}</span>
        <div className="ml-auto hidden gap-1 min-[480px]:flex">
          {counts.map(([kind, n]) => (
            <span key={kind} className={cn("rounded-full px-2 py-0.5 text-[10.5px] font-medium", KIND_TINT[kind])}>
              {n} {kind}
            </span>
          ))}
        </div>
      </div>
      {day.events.map((e) => (
        <EventRow key={e.id} event={e} pinned={pins.has(`${e.kind}:${e.sourceId}`)} onOpen={() => onOpen(e.id)} onTogglePin={() => onTogglePin(e)} />
      ))}
    </section>
  );
}
