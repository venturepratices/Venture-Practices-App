"use client";

import { useEffect, useEffectEvent, useRef, useState } from "react";

import { getDealTimelineV2, getLeadTimelineV2 } from "@/lib/sales/api-client";
import type { TimelineV2Page } from "@/lib/sales/timeline-v2";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { CompactHistory } from "@/components/sales/timeline/compact-history";

type Shown = { status: "loading" } | { status: "error"; message: string } | { status: "ready"; page: TimelineV2Page; version: number };

/**
 * The History section of the lead and deal panels: loads the first page of
 * the v2 timeline and mounts it. `refreshKey` changes after every saved
 * change; the timeline then loads again from the top, and what shows stays
 * until the new page lands.
 */
export function PanelTimeline({ target, refreshKey }: { target: { kind: "lead" | "deal"; id: string }; refreshKey: unknown }) {
  const [shown, setShown] = useState<Shown>({ status: "loading" });
  const latest = useRef(0);
  const version = useRef(0);
  const [attempt, setAttempt] = useState(0);

  const load = useEffectEvent(() => {
    const ticket = ++latest.current;
    const fetchPage = target.kind === "lead" ? getLeadTimelineV2 : getDealTimelineV2;
    void fetchPage(target.id, null).then((result) => {
      if (ticket !== latest.current) return;
      if (result.ok) setShown({ status: "ready", page: result.data, version: ++version.current });
      else setShown((current) => (current.status === "ready" ? current : { status: "error", message: result.error }));
    });
  });

  useEffect(() => {
    load();
  }, [target.kind, target.id, refreshKey, attempt]);

  if (shown.status === "ready") {
    return <CompactHistory key={`${target.id}:${shown.version}`} target={target} initial={shown.page} />;
  }
  if (shown.status === "error") {
    return (
      <div role="alert" className="flex flex-col items-start gap-2 text-[13px] text-muted-foreground">
        <span>Could not load history. {shown.message}</span>
        <Button
          size="sm"
          variant="outline"
          className="pointer-coarse:min-h-10"
          onClick={() => {
            setShown({ status: "loading" });
            setAttempt((n) => n + 1);
          }}
        >
          Try again
        </Button>
      </div>
    );
  }
  return (
    <div aria-busy="true" aria-label="Loading history" className="flex flex-col gap-2">
      <Skeleton className="h-4 w-24" />
      <Skeleton className="h-14 w-full" />
      <Skeleton className="h-14 w-full" />
    </div>
  );
}
