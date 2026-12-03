"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useMemo } from "react";

import { groupByDay, type GroupedDay } from "@/lib/sales/timeline-client";
import type { TimelineTarget } from "@/lib/sales/timeline-types";
import type { TimelineV2Page } from "@/lib/sales/timeline-v2";
import { DayGroup } from "./day-group";

const PREVIEW_COUNT = 5;
const NO_PINS = new Set<string>();

/** The panel's History preview: the 5 newest moments, with a way to the full timeline page. */
export function CompactHistory({ target, initial }: { target: TimelineTarget; initial: TimelineV2Page }) {
  const router = useRouter();
  const base = `/sales/${target.kind === "lead" ? "leads" : "deals"}/${target.id}/timeline`;

  const groups = useMemo(() => {
    const out: GroupedDay[] = [];
    let left = PREVIEW_COUNT;
    for (const g of groupByDay(initial.events.slice(0, PREVIEW_COUNT), new Date())) {
      if (left <= 0) break;
      const events = g.events.slice(0, left);
      left -= events.length;
      out.push({ ...g, events });
    }
    return out;
  }, [initial.events]);

  const open = (eventId: string) => router.push(`${base}?event=${encodeURIComponent(eventId)}`);

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-baseline justify-between gap-2">
        <h3 className="text-[11px] font-bold uppercase tracking-wider text-muted-foreground">Recent history</h3>
        <Link href={base} className="text-[12.5px] font-semibold text-primary hover:underline">
          View full history →
        </Link>
      </div>
      {groups.length === 0 ? (
        <p className="rounded-xl border bg-card p-3 text-[13px] text-muted-foreground">No history yet.</p>
      ) : (
        <div className="overflow-hidden rounded-xl border bg-card">
          {groups.map((day) => (
            <DayGroup key={day.monthKey + day.dateLabel} day={day} onOpen={open} onTogglePin={() => router.push(base)} pins={NO_PINS} />
          ))}
        </div>
      )}
      <Link
        href={base}
        className="w-full rounded-lg border border-dashed border-border py-2 text-center text-[13px] font-semibold text-primary hover:bg-muted pointer-coarse:py-3"
      >
        View full history →
      </Link>
    </div>
  );
}
