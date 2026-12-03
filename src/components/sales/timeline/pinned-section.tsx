import { Star } from "lucide-react";
import { KIND_ICON, KIND_TINT } from "@/components/sales/timeline/event-row";
import { cn } from "@/lib/utils";
import type { TimelineEventV2 } from "@/lib/sales/timeline-sources";

export function PinnedSection({ events, onOpen }: { events: TimelineEventV2[]; onOpen: (eventId: string) => void }) {
  return (
    <section aria-label="Pinned moments" className="rounded-lg border bg-card px-4 py-3">
      <div className="mb-2 flex items-center gap-1.5 text-[10.5px] font-bold uppercase tracking-wide text-muted-foreground">
        <Star className="size-3.5 fill-secondary-accent text-secondary-accent" aria-hidden="true" />
        Pinned moments
      </div>
      {events.length === 0 ? (
        <p className="text-xs text-muted-foreground">No pinned moments yet. Tap the star on any event to pin it.</p>
      ) : (
        <ul>
          {events.map((e) => {
            const Icon = KIND_ICON[e.kind];
            return (
              <li key={e.id}>
                <button type="button" onClick={() => onOpen(e.id)} className="grid w-full grid-cols-[28px_1fr_auto] items-center gap-2.5 rounded px-1 py-1.5 text-left hover:bg-muted">
                  <span className={cn("flex size-7 items-center justify-center rounded-md", KIND_TINT[e.kind])}>
                    <Icon className="size-3.5" aria-hidden="true" />
                  </span>
                  <span className="truncate text-sm font-medium">{e.title}</span>
                  <span className="text-xs text-muted-foreground">{new Date(e.occurredAt).toLocaleDateString([], { month: "short", day: "numeric" })}</span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
