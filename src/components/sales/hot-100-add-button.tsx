"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { Flame } from "lucide-react";
import { toast } from "sonner";

import { addHot, fetchHotList } from "@/lib/sales/hot-100/client";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { HotHundredSwapDialog, readHotEntries, type HotEntry } from "@/components/sales/hot-100-swap-dialog";

// "Hot 100" on the deal and lead panels. Not on the list: adds it (or opens the
// swap dialog when all 100 slots are taken). On the list: opens the list at it.

const CAP = 100;

type State = { status: "loading" } | { status: "ready"; entries: HotEntry[] } | { status: "error" };

export function HotHundredAddButton({
  leadId,
  dealId,
  className,
}: {
  leadId?: string;
  dealId?: string;
  className?: string;
}) {
  const router = useRouter();
  const [state, setState] = useState<State>({ status: "loading" });
  const [busy, setBusy] = useState(false);
  const [swapOpen, setSwapOpen] = useState(false);
  const targetId = leadId ?? dealId ?? "";

  const load = useCallback(async () => {
    const result = await fetchHotList();
    setState(result.ok ? { status: "ready", entries: readHotEntries(result.data) } : { status: "error" });
  }, []);

  useEffect(() => {
    let cancelled = false;
    void fetchHotList().then((result) => {
      if (cancelled) return;
      setState(result.ok ? { status: "ready", entries: readHotEntries(result.data) } : { status: "error" });
    });
    return () => {
      cancelled = true;
    };
  }, [targetId]);

  if (!leadId === !dealId) return null;

  const entries = state.status === "ready" ? state.entries : [];
  const existing = entries.find((entry) => (leadId ? entry.leadId === leadId : entry.dealId === dealId)) ?? null;
  const full = entries.length >= CAP;

  async function click() {
    if (busy || state.status !== "ready") return;
    if (existing) {
      router.push(`/sales/hot-100#entry-${existing.id}`);
      return;
    }
    if (full) {
      setSwapOpen(true);
      return;
    }
    setBusy(true);
    const result = await addHot(leadId ? { leadId } : { dealId });
    setBusy(false);
    if (!result.ok) {
      if (result.code === "FULL") setSwapOpen(true);
      else toast.error(result.error);
      return;
    }
    toast("Added to Hot 100.");
    await load();
  }

  const on = existing !== null;

  return (
    <>
      <Button
        size="sm"
        variant="outline"
        disabled={state.status !== "ready" || busy}
        aria-pressed={on}
        title={on ? "Open on your Hot 100" : "Add to your Hot 100"}
        onClick={() => void click()}
        className={cn(on && "border-secondary-accent text-secondary-accent", "max-sm:flex-1 pointer-coarse:min-h-10", className)}
      >
        <Flame aria-hidden="true" className={cn("size-3.5", on && "fill-current")} />
        {on ? `On Hot 100 #${existing.rank}` : "Hot 100"}
      </Button>
      <HotHundredSwapDialog
        open={swapOpen}
        onOpenChange={setSwapOpen}
        leadId={leadId}
        dealId={dealId}
        onAdded={() => void load()}
      />
    </>
  );
}
