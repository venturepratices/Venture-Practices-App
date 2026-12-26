"use client";

import { useEffect, useState } from "react";
import { toast } from "sonner";

import { addHot, dropHot, fetchHotList } from "@/lib/sales/hot-100/client";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";

// Shown when the list is full: the five coldest active entries, each with a
// Drop button. Dropping one frees its slot and adds the new lead or deal.

export type HotEntry = {
  id: string;
  leadId: string | null;
  dealId: string | null;
  rank: number;
  name: string;
  score: number;
  lastTouchAt: string | null;
};

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** Reads the list route's answer (`{ entries: [...] }` or a bare array) into plain entries. */
export function readHotEntries(data: unknown): HotEntry[] {
  const root = record(data);
  const rows = Array.isArray(data) ? data : root && Array.isArray(root.entries) ? root.entries : [];
  const out: HotEntry[] = [];
  for (const row of rows) {
    const entry = record(row);
    const id = entry ? text(entry.id) : null;
    if (!entry || !id) continue;
    const scoreField = entry.score;
    const score = num(scoreField) ?? num(record(scoreField)?.total) ?? 0;
    const deal = record(entry.deal);
    const lead = record(entry.lead);
    const name =
      text(entry.name) ?? text(entry.title) ?? text(deal?.title) ?? text(lead?.title) ?? "Untitled";
    out.push({
      id,
      // The list route sends { kind, recordId }.
      leadId: text(entry.leadId) ?? (entry.kind === "lead" ? text(entry.recordId) : null),
      dealId: text(entry.dealId) ?? (entry.kind === "deal" ? text(entry.recordId) : null),
      rank: num(entry.rank) ?? 0,
      name,
      score,
      lastTouchAt: text(entry.lastTouchAt),
    });
  }
  return out;
}

function touchLabel(iso: string | null): string {
  if (!iso) return "No touch yet";
  const days = Math.floor((Date.now() - new Date(iso).getTime()) / 86_400_000);
  if (days <= 0) return "Today";
  return days === 1 ? "1d ago" : `${days}d ago`;
}

/** Lowest score first; a tie goes to the oldest last touch (never touched counts as oldest). */
function coldest(entries: HotEntry[]): HotEntry[] {
  const time = (entry: HotEntry) => (entry.lastTouchAt ? new Date(entry.lastTouchAt).getTime() : 0);
  return [...entries].sort((a, b) => a.score - b.score || time(a) - time(b)).slice(0, 5);
}

const LOAD_ERROR = "Couldn't load your Hot 100.";

export function HotHundredSwapDialog({
  open,
  onOpenChange,
  leadId,
  dealId,
  onAdded,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  leadId?: string;
  dealId?: string;
  /** After the swap went through. */
  onAdded: () => void;
}) {
  const [entries, setEntries] = useState<HotEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  // Track the open edge in render so the reset happens before the fetch,
  // without a synchronous setState inside the effect.
  const [loadedFor, setLoadedFor] = useState<boolean>(false);
  if (open !== loadedFor) {
    setLoadedFor(open);
    if (open) {
      setEntries(null);
      setError(null);
    }
  }

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    void fetchHotList().then((result) => {
      if (cancelled) return;
      if (result.ok) setEntries(coldest(readHotEntries(result.data)));
      else setError(result.error || LOAD_ERROR);
    });
    return () => {
      cancelled = true;
    };
  }, [open]);

  async function swap(entry: HotEntry) {
    if (busyId) return;
    setBusyId(entry.id);
    setError(null);
    const dropped = await dropHot(entry.id);
    if (!dropped.ok) {
      setError(dropped.error);
      setBusyId(null);
      return;
    }
    const added = await addHot(leadId ? { leadId } : { dealId });
    setBusyId(null);
    if (!added.ok) {
      setError(`Dropped ${entry.name}, but could not add the new one. ${added.error}`);
      return;
    }
    toast(`Added to Hot 100, replacing ${entry.name}.`);
    onOpenChange(false);
    onAdded();
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !busyId && onOpenChange(next)}>
      <DialogContent className="sm:max-w-[480px]">
        <DialogHeader>
          <DialogTitle>Your Hot 100 is full</DialogTitle>
          <DialogDescription>Drop one of your coldest accounts to make room.</DialogDescription>
        </DialogHeader>

        {error ? (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        ) : null}

        {entries === null && !error ? (
          <p className="text-sm text-muted-foreground">Loading...</p>
        ) : entries && entries.length > 0 ? (
          <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
            {entries.map((entry) => (
              <li key={entry.id} className="flex items-center gap-2.5 rounded-lg border bg-card px-3 py-2 text-[13px]">
                <span className="w-8 shrink-0 font-semibold text-muted-foreground tabular-nums">#{entry.rank}</span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-medium">{entry.name}</span>
                  <span className="block text-[11.5px] text-muted-foreground">
                    Score {entry.score} · {touchLabel(entry.lastTouchAt)}
                  </span>
                </span>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busyId !== null}
                  onClick={() => void swap(entry)}
                  className="shrink-0 pointer-coarse:min-h-10"
                >
                  {busyId === entry.id ? "Dropping..." : "Drop"}
                </Button>
              </li>
            ))}
          </ul>
        ) : entries ? (
          <p className="text-sm text-muted-foreground">Nothing to drop.</p>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
