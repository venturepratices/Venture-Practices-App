"use client";

import { useState } from "react";
import Link from "next/link";
import { ArrowDown, ArrowUp, Clock, MoreVertical, Trash2 } from "lucide-react";

import type { HotListRow } from "@/lib/sales/hot-100/view";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { HotRowPeek } from "@/components/sales/hot-row-peek";

const BAR: Record<HotListRow["heat"], string> = {
  hot: "bg-secondary-accent",
  warm: "bg-status-warning-foreground",
  stale: "bg-muted-foreground",
};

const RING: Record<HotListRow["heat"], string> = {
  hot: "stroke-secondary-accent",
  warm: "stroke-primary",
  stale: "stroke-muted-foreground",
};

const CHIP = "inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium text-slate-600 dark:text-muted-foreground";

function touchLabel(lastTouchAt: string | null): string {
  if (!lastTouchAt) return "No contact yet";
  const days = Math.floor((Date.now() - new Date(lastTouchAt).getTime()) / 86_400_000);
  if (days <= 0) return "Today";
  return days === 1 ? "1 day ago" : `${days} days ago`;
}

function ScoreRing({ score, heat }: { score: number; heat: HotListRow["heat"] }) {
  const r = 16;
  const c = 2 * Math.PI * r;
  const pct = Math.max(0, Math.min(100, score));
  return (
    <div className="relative size-11 shrink-0" role="img" aria-label={`Score ${pct} out of 100`}>
      <svg viewBox="0 0 40 40" className="size-full -rotate-90">
        <circle cx="20" cy="20" r={r} fill="none" strokeWidth="4" className="stroke-muted" />
        <circle
          cx="20"
          cy="20"
          r={r}
          fill="none"
          strokeWidth="4"
          strokeLinecap="round"
          strokeDasharray={`${(pct / 100) * c} ${c}`}
          className={RING[heat]}
        />
      </svg>
      <span className="absolute inset-0 flex items-center justify-center text-[12px] font-bold tabular-nums">{pct}</span>
    </div>
  );
}

export function HotRow({
  row,
  index,
  isFirst,
  isLast,
  onReorder,
  onDoIt,
  onDrop,
}: {
  row: HotListRow;
  index: number;
  isFirst: boolean;
  isLast: boolean;
  onReorder: (direction: "up" | "down") => void;
  onDoIt: () => void;
  onDrop: () => void;
  viewer: { userId: string };
}) {
  const [peeking, setPeeking] = useState(false);
  const href = row.kind === "deal" ? `?deal=${encodeURIComponent(row.recordId)}` : `?lead=${encodeURIComponent(row.recordId)}`;

  return (
    <li className="list-none">
      <div className="overflow-hidden rounded-lg border bg-card transition-colors hover:border-primary">
        <div
          role="button"
          tabIndex={0}
          aria-expanded={peeking}
          onClick={() => setPeeking((open) => !open)}
          onKeyDown={(event) => {
            if (event.target !== event.currentTarget) return;
            if (event.key === "Enter" || event.key === " ") {
              event.preventDefault();
              setPeeking((open) => !open);
            }
          }}
          className="relative grid cursor-pointer grid-cols-[auto_1fr_auto] items-center gap-3 p-3.5 pl-5 outline-none focus-visible:ring-2 focus-visible:ring-ring max-sm:gap-2.5"
        >
          <span className={cn("absolute inset-y-0 left-0 w-1", BAR[row.heat])} aria-hidden />
          <span className="font-heading text-[26px] leading-none font-extrabold tracking-tight text-muted-foreground tabular-nums max-sm:text-[20px]">
            {String(index + 1).padStart(2, "0")}
          </span>
          <div className="min-w-0">
            <Link
              href={href}
              onClick={(event) => event.stopPropagation()}
              className="block truncate text-[15px] font-semibold hover:text-primary hover:underline"
            >
              {row.title}
            </Link>
            {row.organizationName ? (
              <p className="m-0 truncate text-xs text-muted-foreground">{row.organizationName}</p>
            ) : null}
            <div className="mt-1.5 flex flex-wrap gap-1.5">
              <span className={CHIP}>
                <Clock className="size-3" aria-hidden />
                {touchLabel(row.lastTouchAt)}
              </span>
              <span className={CHIP}>Score {row.score.total}</span>
              {row.source ? <span className={CHIP}>{row.source}</span> : null}
            </div>
          </div>
          <div className="flex items-center gap-1.5">
            <ScoreRing score={row.score.total} heat={row.heat} />
            <div onClick={(event) => event.stopPropagation()}>
              <DropdownMenu>
                <DropdownMenuTrigger
                  render={
                    <Button variant="ghost" size="icon" aria-label={`Actions for ${row.title}`} className="pointer-coarse:size-10" />
                  }
                >
                  <MoreVertical className="size-4" />
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem disabled={isFirst} onClick={() => onReorder("up")}>
                    <ArrowUp className="size-4" /> Move up
                  </DropdownMenuItem>
                  <DropdownMenuItem disabled={isLast} onClick={() => onReorder("down")}>
                    <ArrowDown className="size-4" /> Move down
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem onClick={onDrop}>
                    <Trash2 className="size-4" /> Drop from Hot 100
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2 border-t bg-muted px-3.5 py-2 pl-5">
          <span className="text-[10.5px] font-bold tracking-[0.08em] text-muted-foreground uppercase">Do this next</span>
          <span className="min-w-0 flex-1 text-[13px]">Call or message next</span>
          <Button
            size="sm"
            variant="accent-cta"
            className="pointer-coarse:h-10 max-sm:w-full"
            onClick={(event) => {
              event.stopPropagation();
              onDoIt();
            }}
          >
            Do it
          </Button>
        </div>
        {peeking ? <HotRowPeek row={row} /> : null}
      </div>
    </li>
  );
}
