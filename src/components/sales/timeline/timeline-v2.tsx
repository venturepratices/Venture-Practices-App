"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { DateJumper } from "@/components/sales/timeline/date-jumper";
import { DayGroup } from "@/components/sales/timeline/day-group";
import { EventModal } from "@/components/sales/timeline/event-modal";
import { FilterChips } from "@/components/sales/timeline/filter-chips";
import { JourneyBar } from "@/components/sales/timeline/journey-bar";
import { NextUp } from "@/components/sales/timeline/next-up";
import { PinnedSection } from "@/components/sales/timeline/pinned-section";
import { SearchBar } from "@/components/sales/timeline/search-bar";
import { SnapshotStrip } from "@/components/sales/timeline/snapshot-strip";
import { TeamRow } from "@/components/sales/timeline/team-row";
import {
  getDealTimelineV2,
  getLeadTimelineV2,
  pinTimelineEventRequest,
  unpinTimelineEventRequest,
  type PinRequestBody,
} from "@/lib/sales/api-client";
import { applyFilters, groupByDay, isInRecent, monthsFromGroups, splitRecentAndEarlier, type GroupedDay } from "@/lib/sales/timeline-client";
import { TIMELINE_EVENT_KINDS, type TimelineEventKind, type TimelineEventV2 } from "@/lib/sales/timeline-types";
import type { TimelineV2Page } from "@/lib/sales/timeline-v2";

type KindKey = TimelineEventKind | "all";
const pinKey = (kind: string, sourceId: string) => `${kind}:${sourceId}`;

export function TimelineV2({ target, initial, initialEventId = null }: { target: { kind: "lead" | "deal"; id: string }; initial: TimelineV2Page; initialEventId?: string | null }) {
  const [now] = useState(() => new Date());
  const [page, setPage] = useState<TimelineV2Page>(initial);
  const [query, setQuery] = useState("");
  const [kinds, setKinds] = useState<Set<KindKey>>(new Set(["all"]));
  const [actors, setActors] = useState<Set<string>>(new Set());
  const [showingEarlier, setShowingEarlier] = useState(false);
  const [openEventId, setOpenEventId] = useState<string | null>(initialEventId);
  const [loadingMore, setLoadingMore] = useState(false);
  const [activeMonth, setActiveMonth] = useState<string | null>(null);
  const pendingJumpRef = useRef<{ kind: "month" | "event"; key: string } | null>(null);

  const filtered = useMemo(() => applyFilters(page.events, { query, kinds, actors }), [page.events, query, kinds, actors]);
  const grouped = useMemo(() => groupByDay(filtered, now), [filtered, now]);
  const { recent, earlier } = useMemo(() => splitRecentAndEarlier(grouped, now), [grouped, now]);
  const months = useMemo(() => monthsFromGroups(grouped), [grouped]);
  const pinSet = useMemo(() => new Set((page.pins ?? []).map((p) => pinKey(p.eventKind, p.eventId))), [page.pins]);
  const pinnedEvents = useMemo(() => page.events.filter((e) => pinSet.has(pinKey(e.kind, e.sourceId))), [page.events, pinSet]);
  const visibleKindCounts = useMemo(() => {
    const counts = { all: page.events.length } as Record<KindKey, number>;
    for (const k of TIMELINE_EVENT_KINDS) counts[k] = 0;
    for (const e of page.events) counts[e.kind] += 1;
    return counts;
  }, [page.events]);
  const openEvent = page.events.find((e) => e.id === openEventId) ?? null;

  const onToggleKind = useCallback((kind: KindKey, multi: boolean) => {
    setKinds((prev) => {
      if (kind === "all") return new Set<KindKey>(["all"]);
      const next = new Set<KindKey>(multi ? prev : []);
      next.delete("all");
      if (multi && prev.has(kind)) next.delete(kind);
      else next.add(kind);
      return next.size === 0 ? new Set<KindKey>(["all"]) : next;
    });
  }, []);

  const onToggleActor = useCallback((key: string) => {
    setActors((prev) => {
      const next = new Set(prev);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  }, []);

  const runJump = useCallback((kind: "month" | "event", key: string) => {
    const sel = kind === "month" ? `section[data-month="${CSS.escape(key)}"]` : `[data-event-id="${CSS.escape(key)}"]`;
    const el = document.querySelector(sel);
    el?.scrollIntoView({ behavior: "smooth", block: kind === "month" ? "start" : "center" });
    if (kind === "month" && el) setActiveMonth(key);
    if (kind === "event") window.setTimeout(() => setOpenEventId(key), 350);
  }, []);

  const onJumpTo = useCallback(
    (eventId: string) => {
      if (!showingEarlier && earlier.some((d) => d.events.some((e) => e.id === eventId))) {
        pendingJumpRef.current = { kind: "event", key: eventId };
        setShowingEarlier(true);
        return;
      }
      runJump("event", eventId);
    },
    [showingEarlier, earlier, runJump],
  );

  const onJumpMonth = useCallback(
    (monthKey: string) => {
      if (!showingEarlier && !isInRecent(monthKey, recent) && earlier.some((d) => d.monthKey === monthKey)) {
        pendingJumpRef.current = { kind: "month", key: monthKey };
        setShowingEarlier(true);
        return;
      }
      runJump("month", monthKey);
    },
    [showingEarlier, recent, earlier, runJump],
  );

  useEffect(() => {
    if (!showingEarlier || !pendingJumpRef.current) return;
    const { kind, key } = pendingJumpRef.current;
    pendingJumpRef.current = null;
    const frame = requestAnimationFrame(() => runJump(kind, key));
    return () => cancelAnimationFrame(frame);
  }, [showingEarlier, runJump]);

  const onToggleStar = useCallback(
    async (event: TimelineEventV2) => {
      const key = { eventKind: event.kind, eventId: event.sourceId };
      const wasPinned = pinSet.has(pinKey(event.kind, event.sourceId));
      const setPinned = (add: boolean) =>
        setPage((p) => {
          const rest = (p.pins ?? []).filter((x) => !(x.eventKind === key.eventKind && x.eventId === key.eventId));
          return { ...p, pins: add ? [...rest, key] : rest };
        });
      setPinned(!wasPinned);
      const body: PinRequestBody = { targetKind: target.kind, targetId: target.id, eventKind: event.kind, eventId: event.sourceId };
      let ok = false;
      try {
        ok = (await (wasPinned ? unpinTimelineEventRequest(body) : pinTimelineEventRequest(body))).ok;
      } catch {
        ok = false;
      }
      if (!ok) {
        setPinned(wasPinned);
        toast.error("Could not update pin");
      }
    },
    [pinSet, target.kind, target.id],
  );

  const onShowMore = useCallback(async () => {
    if (loadingMore || page.nextCursor === null) return;
    setLoadingMore(true);
    const load = target.kind === "lead" ? getLeadTimelineV2 : getDealTimelineV2;
    try {
      const res = await load(target.id, page.nextCursor);
      if (!res.ok) {
        toast.error("Could not load more history");
        return;
      }
      setPage((p) => ({ ...p, events: [...p.events, ...res.data.events], nextCursor: res.data.nextCursor }));
    } catch {
      toast.error("Could not load more history");
    } finally {
      setLoadingMore(false);
    }
  }, [loadingMore, page.nextCursor, target.kind, target.id]);

  const dayGroup = (day: GroupedDay) => (
    <DayGroup key={`${day.monthKey}-${day.dateLabel}`} day={day} onOpen={setOpenEventId} onTogglePin={onToggleStar} pins={pinSet} />
  );
  const btn = "w-full rounded-lg border bg-card px-4 py-2 text-sm font-medium hover:bg-muted disabled:opacity-50";

  return (
    <div className="grid gap-4 lg:grid-cols-[1fr_200px]">
      <div className="flex min-w-0 flex-col gap-3">
        <SnapshotStrip data={page.snapshot} />
        <JourneyBar data={page.journey} onJump={onJumpTo} />
        <NextUp data={page.nextUp} />
        <TeamRow team={page.team ?? []} selected={actors} onToggle={onToggleActor} />
        <SearchBar value={query} matchCount={query ? filtered.length : null} onChange={setQuery} onClear={() => setQuery("")} />
        <FilterChips
          counts={visibleKindCounts}
          selected={kinds}
          onToggle={onToggleKind}
          onReset={() => {
            setQuery("");
            setKinds(new Set(["all"]));
            setActors(new Set());
          }}
        />
        {pinnedEvents.length > 0 && <PinnedSection events={pinnedEvents} onOpen={setOpenEventId} />}
        {recent.map(dayGroup)}
        {earlier.length > 0 && (
          <>
            <button type="button" className={btn} aria-expanded={showingEarlier} onClick={() => setShowingEarlier((v) => !v)}>
              {showingEarlier ? "Hide earlier history" : "Show earlier history"}
            </button>
            {showingEarlier && earlier.map(dayGroup)}
          </>
        )}
        {page.nextCursor !== null && (
          <button type="button" className={btn} disabled={loadingMore} onClick={onShowMore}>
            {loadingMore ? "Loading..." : "Load more"}
          </button>
        )}
        {grouped.length === 0 && <p className="py-6 text-center text-sm text-muted-foreground">Nothing matches these filters.</p>}
      </div>
      <DateJumper months={months} activeMonthKey={activeMonth ?? months[0]?.key ?? null} onJump={onJumpMonth} />
      <EventModal event={openEvent} onClose={() => setOpenEventId(null)} onJump={onJumpTo} />
    </div>
  );
}
