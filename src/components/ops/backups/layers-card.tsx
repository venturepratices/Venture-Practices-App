import { Check, Minus } from "lucide-react";

import { Pill, type Tone } from "@/components/ops/backups/ui-bits";
import { Card } from "@/components/ui/card";
import type { BackupLayer, BackupLayerId, BackupLayerState } from "@/lib/drive/dashboard-types";
import { cn } from "@/lib/utils";

/** The ones the app can never see for itself, or only sometimes: a neutral line, never a failure. */
const FROM_OUTSIDE: BackupLayerId[] = ["watcher", "tidy"];

const DOT: Record<BackupLayerState | "setup", { dot: string; word: string }> = {
  on: { dot: "bg-emerald-600 text-white dark:bg-emerald-500 dark:text-zinc-950", word: "In place" },
  off: { dot: "bg-amber-600 text-white dark:bg-amber-400 dark:text-zinc-950", word: "Needs a look" },
  unknown: { dot: "bg-muted-foreground/30 text-slate-600 dark:text-slate-300", word: "Cannot be confirmed" },
  setup: { dot: "bg-muted-foreground/30 text-slate-600 dark:text-slate-300", word: "Not set up" },
};

/**
 * "How your data is protected": six lines, one per layer, straight from the data. The count in the heading is
 * only the lines that are in place, so it can never say 6 of 6 while the app cannot see the watcher.
 */
export function LayersCard({ layers, notSetUp }: { layers: BackupLayer[]; notSetUp: boolean }) {
  const inPlace = layers.filter((layer) => layer.state === "on").length;
  const tone: Tone = notSetUp ? "mute" : layers.some((layer) => layer.state === "off") ? "warn" : "ok";
  return (
    <Card id="protection" role="region" tabIndex={-1} aria-labelledby="protection-title" className="@container/prot scroll-mt-2 gap-0 py-0 outline-none focus-visible:ring-2 focus-visible:ring-ring">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 px-4 pt-4">
        <h2 id="protection-title" className="text-sm leading-5 font-semibold">
          How your data is protected
        </h2>
        <Pill tone={tone} className="tabular-nums">
          {inPlace} of {layers.length} in place
        </Pill>
      </div>
      <p className="px-4 pt-0.5 pb-3 text-[0.8125rem] leading-5 text-muted-foreground">Six layers, each guarding against a different kind of problem.</p>
      <ul className="border-t">
        {layers.map((layer) => {
          const key = notSetUp && layer.state === "off" ? "setup" : layer.state;
          const look = DOT[key];
          const needsLook = layer.state === "off" && !notSetUp;
          const outside = layer.state === "unknown" && FROM_OUTSIDE.includes(layer.id);
          return (
            <li
              key={layer.id}
              data-layer-state={layer.state}
              className={cn("grid grid-cols-[20px_minmax(0,1fr)] items-start gap-x-3 gap-y-0.5 border-t px-4 py-3 first:border-t-0 @min-[680px]/prot:grid-cols-[20px_300px_minmax(0,1fr)] @min-[680px]/prot:items-baseline", needsLook && "bg-status-warning/60")}
            >
              <span aria-hidden="true" className={cn("row-span-2 mt-px flex size-5 items-center justify-center self-start rounded-full @min-[680px]/prot:row-span-1", look.dot)}>
                {layer.state === "on" ? <Check className="size-3 stroke-[3]" /> : needsLook ? <b className="text-xs leading-none">!</b> : <Minus className="size-3 stroke-[3]" />}
              </span>
              <span className="text-sm leading-5 font-semibold">{layer.title}</span>
              <span className={cn("col-start-2 min-w-0 text-[0.84rem] leading-5 text-muted-foreground @min-[680px]/prot:col-start-3", needsLook && "text-foreground/80")}>
                <span className="sr-only">{look.word}: </span>
                {outside ? (
                  <Pill tone="mute" className="mb-1 align-middle @max-[679px]/prot:flex @min-[680px]/prot:mr-1.5 @min-[680px]/prot:mb-0">
                    Cannot be seen from the app
                  </Pill>
                ) : null}
                {layer.detail}
              </span>
            </li>
          );
        })}
      </ul>
    </Card>
  );
}
