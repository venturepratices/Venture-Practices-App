import { cn } from "@/lib/utils";
import type { TeamRowEntry } from "@/lib/sales/timeline-v2";

const PALETTE = ["bg-sky-600", "bg-emerald-600", "bg-violet-600", "bg-amber-600", "bg-rose-600", "bg-indigo-600"];

function hash(s: string): number {
  let h = 0;
  for (const ch of s) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return h;
}

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  return ((parts[0]?.[0] ?? "?") + (parts.length > 1 ? parts[parts.length - 1][0] : "")).toUpperCase();
}

export function TeamRow({ team, selected, onToggle }: { team: TeamRowEntry[]; selected: Set<string>; onToggle: (actorId: string) => void }) {
  if (team.length === 0) return null;
  return (
    <section aria-label="Team on this lead" className="rounded-lg border bg-card px-4 py-3">
      <div className="mb-2 text-[10.5px] font-bold uppercase tracking-wide text-muted-foreground">Team on this lead</div>
      <div className="flex flex-wrap gap-2">
        {team.map((m) => {
          const key = m.actorId ?? `${m.role}:${m.name}`;
          const on = selected.has(key);
          return (
            <button
              key={key}
              type="button"
              aria-pressed={on}
              onClick={() => onToggle(key)}
              className={cn(
                "inline-flex items-center gap-2 rounded-full border py-1 pl-1 pr-2.5 text-xs font-medium outline-none transition-colors focus-visible:ring-[3px] focus-visible:ring-ring/50",
                on ? "border-accent-foreground/30 bg-accent text-accent-foreground" : "bg-card hover:bg-muted",
              )}
            >
              <span className={cn("flex size-[22px] items-center justify-center rounded-full text-[10px] font-bold text-white", PALETTE[hash(key) % PALETTE.length])} aria-hidden="true">
                {initials(m.name)}
              </span>
              {m.name}
              <span className="rounded-full bg-muted px-1.5 text-[10.5px] tabular-nums text-muted-foreground">{m.count}</span>
            </button>
          );
        })}
      </div>
    </section>
  );
}
