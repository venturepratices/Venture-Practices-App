import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { TimelineEventKind } from "@/lib/sales/timeline-types";

type Key = TimelineEventKind | "all";
const CHIPS: Array<[Key, string]> = [
  ["all", "All"], ["ad", "Ads"], ["form", "Forms"], ["text", "Texts"], ["call", "Calls"],
  ["booking", "Meetings"], ["email", "Emails"], ["stage", "Stage moves"], ["note", "Notes"], ["task", "Tasks"],
];

export function FilterChips({ counts, selected, onToggle, onReset }: { counts: Record<Key, number>; selected: Set<Key>; onToggle: (kind: Key, multi: boolean) => void; onReset: () => void }) {
  return (
    <div className="flex items-center gap-2 overflow-x-auto overscroll-x-contain pb-1" role="group" aria-label="Filter by type">
      {CHIPS.map(([kind, label]) => {
        const on = selected.has(kind);
        return (
          <button
            key={kind}
            type="button"
            aria-pressed={on}
            onClick={(e) => onToggle(kind, e.shiftKey)}
            className={cn(
              "inline-flex shrink-0 items-center whitespace-nowrap gap-1.5 rounded-full border px-3 py-1 text-xs font-medium outline-none transition-colors focus-visible:ring-[3px] focus-visible:ring-ring/50",
              on ? "border-primary bg-primary text-primary-foreground" : "bg-card hover:bg-muted",
            )}
          >
            {label}
            <span className={cn("rounded-full px-1.5 text-[10.5px] tabular-nums", on ? "bg-primary-foreground/20" : "bg-muted text-muted-foreground")}>{counts[kind] ?? 0}</span>
          </button>
        );
      })}
      <Button type="button" variant="ghost" size="sm" onClick={onReset} className="shrink-0">
        Reset
      </Button>
    </div>
  );
}
