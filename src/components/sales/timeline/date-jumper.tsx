import { cn } from "@/lib/utils";

export function DateJumper({ months, activeMonthKey, onJump }: { months: Array<{ key: string; label: string; count: number }>; activeMonthKey: string | null; onJump: (monthKey: string) => void }) {
  return (
    <nav aria-label="Jump to month" className="sticky top-[72px] hidden self-start rounded-lg border bg-card p-2 lg:block">
      <div className="px-2 pb-1.5 text-[10.5px] font-bold uppercase tracking-wide text-muted-foreground">Jump to</div>
      {months.map((m) => (
        <button
          key={m.key}
          type="button"
          onClick={() => onJump(m.key)}
          aria-current={m.key === activeMonthKey ? "true" : undefined}
          className={cn("flex w-full items-center justify-between gap-4 rounded-md px-2 py-1.5 text-xs font-medium outline-none hover:bg-muted focus-visible:ring-[3px] focus-visible:ring-ring/50", m.key === activeMonthKey && "bg-accent text-accent-foreground hover:bg-accent")}
        >
          <span>{m.label}</span>
          <span className="tabular-nums text-muted-foreground">{m.count}</span>
        </button>
      ))}
    </nav>
  );
}
