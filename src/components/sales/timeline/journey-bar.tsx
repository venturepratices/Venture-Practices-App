import { cn } from "@/lib/utils";
import type { JourneyData } from "@/lib/sales/timeline-journey";

const BAR = { upcoming: "bg-muted", done: "bg-primary", active: "bg-secondary-accent" } as const;

export function JourneyBar({ data, onJump }: { data: JourneyData | null; onJump: (eventId: string) => void }) {
  if (!data) return null;
  return (
    <section aria-label="Deal journey" className="rounded-lg border bg-card px-4 py-3">
      <div className="mb-2.5 flex items-baseline justify-between gap-3">
        <span className="text-[10.5px] font-bold uppercase tracking-wide text-muted-foreground">Journey</span>
        <span className="truncate text-xs text-muted-foreground">{data.subtitle}</span>
      </div>
      <div className="grid gap-1.5 overflow-x-auto" style={{ gridTemplateColumns: `repeat(${data.steps.length}, minmax(64px, 1fr))` }}>
        {data.steps.map((s) => (
          <button
            key={s.key}
            type="button"
            disabled={!s.jumpEventId}
            onClick={() => s.jumpEventId && onJump(s.jumpEventId)}
            className="flex min-w-0 flex-col gap-1 rounded-md text-left outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50 enabled:cursor-pointer enabled:hover:opacity-80 disabled:cursor-default"
          >
            <span className={cn("h-1.5 w-full rounded-full", BAR[s.state])} />
            <span className={cn("truncate text-xs font-semibold", s.state === "upcoming" ? "text-muted-foreground" : "text-foreground")}>{s.label}</span>
            <span className="text-[10px] text-muted-foreground">{s.whenLabel}</span>
          </button>
        ))}
      </div>
    </section>
  );
}
