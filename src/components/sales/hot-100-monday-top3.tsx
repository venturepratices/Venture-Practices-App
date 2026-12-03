"use client";

import { useState } from "react";
import { Star } from "lucide-react";
import { toast } from "sonner";

import { patchHot } from "@/lib/sales/hot-100/client";
import type { HotListRow } from "@/lib/sales/hot-100/view";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";

const MAX = 3;

// The Monday Top 3 strip: the three accounts you promised to move this week.
// With none picked it offers a button that opens a picker over your list.
export function HotMondayTop3({ entries, onChanged }: { entries: HotListRow[]; onChanged: () => void }) {
  const pinned = entries.filter((entry) => entry.pinnedForWeek).slice(0, MAX);
  const [open, setOpen] = useState(false);
  const [picked, setPicked] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);

  function openPicker() {
    setPicked(pinned.map((entry) => entry.id));
    setOpen(true);
  }

  function toggle(id: string) {
    setPicked((current) => {
      if (current.includes(id)) return current.filter((item) => item !== id);
      return current.length >= MAX ? current : [...current, id];
    });
  }

  async function save() {
    setBusy(true);
    try {
      const before = new Set(pinned.map((entry) => entry.id));
      const after = new Set(picked);
      // Unpin first so the three-pin cap is never exceeded mid-save.
      const changes = [
        ...[...before].filter((id) => !after.has(id)).map((id) => ({ id, pinnedForWeek: false })),
        ...[...after].filter((id) => !before.has(id)).map((id) => ({ id, pinnedForWeek: true })),
      ];
      for (const change of changes) {
        const result = await patchHot(change.id, { pinnedForWeek: change.pinnedForWeek });
        if (!result.ok) {
          toast.error(result.error);
          return;
        }
      }
      setOpen(false);
      onChanged();
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mb-5 flex flex-wrap items-center gap-3 rounded-[10px] border bg-card px-3.5 py-2.5">
      <span className="inline-flex items-center gap-1.5 text-[10.5px] font-bold tracking-[0.08em] text-muted-foreground uppercase">
        <Star className="size-3.5 text-secondary-accent" aria-hidden /> Monday Top 3
      </span>
      {pinned.map((entry) => (
        <span key={entry.id} className="max-w-full truncate rounded-full bg-muted px-2.5 py-1 text-[12px] font-semibold">
          {entry.title}
        </span>
      ))}
      <Button
        variant="outline"
        size="sm"
        className="pointer-coarse:h-10 max-sm:w-full sm:ml-auto"
        onClick={openPicker}
        disabled={entries.length === 0}
      >
        {pinned.length === 0 ? "Pick your Monday Top 3" : "Change"}
      </Button>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Your Monday Top 3</DialogTitle>
            <DialogDescription>Pick up to three accounts to move first this week.</DialogDescription>
          </DialogHeader>
          <ul className="m-0 flex max-h-[50vh] list-none flex-col gap-1 overflow-y-auto p-0">
            {entries.map((entry) => (
              <li key={entry.id}>
                <label className="flex cursor-pointer items-center gap-2.5 rounded-md px-2 py-2 hover:bg-accent">
                  <Checkbox
                    checked={picked.includes(entry.id)}
                    onCheckedChange={() => toggle(entry.id)}
                    disabled={!picked.includes(entry.id) && picked.length >= MAX}
                  />
                  <span className="min-w-0 flex-1 truncate text-[13px] font-medium">{entry.title}</span>
                  {entry.organizationName ? (
                    <span className="truncate text-xs text-muted-foreground">{entry.organizationName}</span>
                  ) : null}
                </label>
              </li>
            ))}
          </ul>
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)} disabled={busy}>
              Cancel
            </Button>
            <Button onClick={save} disabled={busy}>
              Save
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
