"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { CircleHelp, Flame } from "lucide-react";
import { toast } from "sonner";

import { doItHot, dropHot, reorderHot } from "@/lib/sales/hot-100/client";
import type { HotListView } from "@/lib/sales/hot-100/view";
import { Button } from "@/components/ui/button";
import { HotMondayTop3 } from "@/components/sales/hot-100-monday-top3";
import { HotRow } from "@/components/sales/hot-row";

const CAP = 100;

const STEPS = [
  { n: 1, bold: "Add", rest: "deals and leads from their panel." },
  { n: 2, bold: "Rank", rest: "them, best chance first." },
  { n: 3, bold: "Do it", rest: "every day to keep your streak." },
];

export function HotHundredView({
  data,
  viewer,
}: {
  data: HotListView;
  viewer: { userId: string; isAdmin: boolean };
}) {
  const router = useRouter();
  const [entries, setEntries] = useState(data.entries);
  const [seen, setSeen] = useState(data);
  const [streak, setStreak] = useState(data.streak);
  const [demoBusy, setDemoBusy] = useState<"load" | "clear" | null>(null);
  // Take fresh server data when a refresh brings it in.
  if (seen !== data) {
    setSeen(data);
    setEntries(data.entries);
    setStreak(data.streak);
  }

  const count = entries.length;
  const pct = Math.min(100, Math.round((count / CAP) * 100));

  async function reorder(index: number, direction: "up" | "down") {
    const target = direction === "up" ? index - 1 : index + 1;
    if (target < 0 || target >= entries.length) return;
    const previous = entries;
    const next = [...entries];
    [next[index], next[target]] = [next[target], next[index]];
    setEntries(next);
    const result = await reorderHot(next.map((entry) => entry.id));
    if (!result.ok) {
      setEntries(previous);
      toast.error(result.error);
    }
  }

  async function doIt(id: string) {
    const result = await doItHot(id);
    if (!result.ok) {
      toast.error(result.error);
      return;
    }
    if (typeof result.data.streak === "number") setStreak(result.data.streak);
    toast.success("Logged. Nice work.");
    router.refresh();
  }

  async function drop(id: string) {
    const result = await dropHot(id);
    if (!result.ok) {
      toast.error(result.error);
      return;
    }
    setEntries((current) => current.filter((entry) => entry.id !== id));
    toast.success("Dropped from Hot 100");
    router.refresh();
  }

  async function loadDemo() {
    if (demoBusy) return;
    setDemoBusy("load");
    try {
      const response = await fetch("/api/sales/hot-100/demo", { method: "POST" });
      const body = (await response.json().catch(() => ({}))) as { error?: string };
      if (!response.ok) {
        toast.error(body.error ?? "Could not load the demo.");
        return;
      }
      toast.success("Demo practices added to your Hot 100.");
      router.refresh();
    } finally {
      setDemoBusy(null);
    }
  }

  async function clearDemo() {
    if (demoBusy) return;
    setDemoBusy("clear");
    try {
      const response = await fetch("/api/sales/hot-100/demo", { method: "DELETE" });
      const body = (await response.json().catch(() => ({}))) as { error?: string };
      if (!response.ok) {
        toast.error(body.error ?? "Could not clear the demo.");
        return;
      }
      toast.success("Demo practices removed.");
      router.refresh();
    } finally {
      setDemoBusy(null);
    }
  }

  return (
    <div className="mx-auto w-full max-w-[1080px] p-4 sm:p-6">
      {count === 0 ? (
        <div className="mb-5 grid gap-2.5 sm:grid-cols-3">
          {STEPS.map((step) => (
            <div key={step.n} className="flex items-center gap-2.5 rounded-[10px] border bg-muted px-3.5 py-3 text-[13px]">
              <span className="w-6 shrink-0 font-heading text-[22px] leading-none font-extrabold text-primary">{step.n}</span>
              <span>
                <strong className="font-bold">{step.bold}</strong> {step.rest}
              </span>
            </div>
          ))}
        </div>
      ) : null}

      <div className="mb-5 flex flex-wrap items-end justify-between gap-6 border-b pb-5">
        <div>
          <h1 className="m-0 font-heading text-[clamp(44px,7vw,76px)] leading-[0.95] font-extrabold tracking-[-0.03em]">
            Hot <span className="text-secondary-accent">100</span>
          </h1>
          <p className="mt-2.5 mb-0 max-w-[46ch] text-[13.5px] text-muted-foreground">
            Your hundred best chances, ranked. Work from the top.
          </p>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1.5 rounded-full bg-muted px-2.5 py-1 text-[12px] font-semibold">
              <Flame className="size-4 text-secondary-accent" aria-hidden />
              <span className="tabular-nums">{streak}</span> {streak === 1 ? "day" : "days"}
            </span>
            <Link
              href="/sales/hot-100/guide"
              className="inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[12px] font-semibold text-slate-600 hover:border-primary hover:text-primary dark:text-muted-foreground"
            >
              <CircleHelp className="size-3.5" aria-hidden />
              How it works
            </Link>
          </div>
          {viewer.isAdmin ? (
            <div className="mt-3 flex flex-wrap items-center gap-2 text-[12px] text-muted-foreground">
              <span className="font-semibold uppercase tracking-wide">Admin test</span>
              <Button
                variant="outline"
                size="sm"
                className="pointer-coarse:h-10"
                onClick={() => void loadDemo()}
                disabled={demoBusy !== null}
              >
                {demoBusy === "load" ? "Loading..." : "Load demo practices"}
              </Button>
              <Button
                variant="outline"
                size="sm"
                className="pointer-coarse:h-10"
                onClick={() => void clearDemo()}
                disabled={demoBusy !== null}
              >
                {demoBusy === "clear" ? "Clearing..." : "Clear demo"}
              </Button>
            </div>
          ) : null}
        </div>
        <div className="min-w-[200px] rounded-[10px] border bg-card px-4 py-3 max-sm:w-full">
          <div className="mb-1.5 flex items-baseline justify-between">
            <span className="font-heading text-[26px] font-bold tracking-tight tabular-nums">
              {String(count).padStart(2, "0")} <span className="text-[17px] font-medium text-muted-foreground">/ {CAP}</span>
            </span>
            <span className="text-[10px] font-bold tracking-[0.08em] text-muted-foreground uppercase">Slots used</span>
          </div>
          <div
            className="h-1.5 overflow-hidden rounded-full bg-muted"
            role="progressbar"
            aria-valuenow={count}
            aria-valuemin={0}
            aria-valuemax={CAP}
          >
            <div className="h-full rounded-full bg-gradient-to-r from-amber-400 to-secondary-accent" style={{ width: `${pct}%` }} />
          </div>
        </div>
      </div>

      <HotMondayTop3 entries={entries} onChanged={() => router.refresh()} />

      {count === 0 ? (
        <div className="rounded-lg border border-dashed bg-card p-8 text-center text-[13.5px] text-muted-foreground">
          Your Hot 100 is empty. Add deals and leads from their panel&apos;s Add to Hot 100 button.
        </div>
      ) : (
        <ol className="m-0 flex list-none flex-col gap-3 p-0">
          {entries.map((row, index) => (
            <HotRow
              key={row.id}
              row={row}
              index={index}
              isFirst={index === 0}
              isLast={index === entries.length - 1}
              onReorder={(direction) => void reorder(index, direction)}
              onDoIt={() => void doIt(row.id)}
              onDrop={() => void drop(row.id)}
              viewer={viewer}
            />
          ))}
        </ol>
      )}
    </div>
  );
}
