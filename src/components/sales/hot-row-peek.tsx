"use client";

import type { HotListRow } from "@/lib/sales/hot-100/view";

// The expanded half of a Hot 100 row: who this is, and a place for what to say.
export function HotRowPeek({ row }: { row: HotListRow }) {
  return (
    <div className="grid gap-3 border-t px-3.5 py-3 sm:grid-cols-2">
      <div>
        <h3 className="m-0 mb-1.5 text-[10.5px] font-bold tracking-[0.08em] text-muted-foreground uppercase">Who this is</h3>
        <ul className="m-0 flex list-none flex-col gap-1 p-0 text-[13px]">
          <li>
            <span className="text-muted-foreground">Name: </span>
            <span className="font-semibold">{row.title}</span>
          </li>
          <li>
            <span className="text-muted-foreground">Organization: </span>
            {row.organizationName ?? "None"}
          </li>
          <li>
            <span className="text-muted-foreground">Stage: </span>
            {row.stageName ?? "Not in a pipeline yet"}
          </li>
          <li>
            <span className="text-muted-foreground">Last contact: </span>
            {row.lastTouchAt ? new Date(row.lastTouchAt).toLocaleDateString() : "No contact yet"}
          </li>
        </ul>
      </div>
      <div>
        <h3 className="m-0 mb-1.5 text-[10.5px] font-bold tracking-[0.08em] text-muted-foreground uppercase">What to say</h3>
        <p className="m-0 rounded-lg border border-dashed bg-muted p-3 text-[13px] text-slate-600 italic dark:text-muted-foreground">
          Suggested openers are coming soon.
        </p>
      </div>
    </div>
  );
}
