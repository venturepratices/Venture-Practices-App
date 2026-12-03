import type { TimelineEventKind, TimelineEventV2 } from "@/lib/sales/timeline-sources";

// Pure helpers behind the timeline container: filtering, day grouping, month list.

export type TimelineFilterState = {
  query: string;
  kinds: Set<TimelineEventKind | "all">;
  actors: Set<string>;
};

export type GroupedDay = {
  dateLabel: string;
  relLabel: string;
  monthKey: string;
  countsByKind: Partial<Record<TimelineEventKind, number>>;
  events: TimelineEventV2[];
};

const RECENT_DAYS = 30;

export function teamActorKey(entry: { actorId: string | null; name: string; role: "team" | "lead" | "auto" }): string {
  return entry.actorId ?? `${entry.role}:${entry.name}`;
}

export function applyFilters(events: TimelineEventV2[], state: TimelineFilterState): TimelineEventV2[] {
  const q = state.query.trim().toLowerCase();
  const allKinds = state.kinds.size === 0 || state.kinds.has("all");
  return events.filter((e) => {
    if (!allKinds && !state.kinds.has(e.kind)) return false;
    if (state.actors.size > 0 && !state.actors.has(teamActorKey({ actorId: e.actor.id, name: e.actor.name, role: e.actor.role }))) return false;
    if (q && !`${e.title} ${e.preview}`.toLowerCase().includes(q)) return false;
    return true;
  });
}

const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
const pad = (n: number) => String(n).padStart(2, "0");
const dayDiff = (now: Date, d: Date) => Math.round((startOfDay(now).getTime() - startOfDay(d).getTime()) / 86_400_000);

function relLabel(days: number): string {
  if (days <= 0) return "Today";
  if (days === 1) return "Yesterday";
  if (days < 14) return `${days} days ago`;
  if (days < 60) return `${Math.floor(days / 7)} weeks ago`;
  return `${Math.floor(days / 30)} months ago`;
}

export function groupByDay(events: TimelineEventV2[], now: Date): GroupedDay[] {
  const groups = new Map<string, GroupedDay>();
  for (const e of events) {
    const d = new Date(e.occurredAt);
    const key = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    let g = groups.get(key);
    if (!g) {
      g = {
        dateLabel: d.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" }),
        relLabel: relLabel(dayDiff(now, d)),
        monthKey: key.slice(0, 7),
        countsByKind: {},
        events: [],
      };
      groups.set(key, g);
    }
    g.countsByKind[e.kind] = (g.countsByKind[e.kind] ?? 0) + 1;
    g.events.push(e);
  }
  return [...groups.values()];
}

// Recent = within 30 days of now, judged from each day's first event.
export function splitRecentAndEarlier(groups: GroupedDay[], now: Date): { recent: GroupedDay[]; earlier: GroupedDay[] } {
  const recent: GroupedDay[] = [];
  const earlier: GroupedDay[] = [];
  for (const g of groups) {
    const days = dayDiff(now, new Date(g.events[0].occurredAt));
    (days <= RECENT_DAYS ? recent : earlier).push(g);
  }
  return { recent, earlier };
}

export function monthsFromGroups(groups: GroupedDay[]): Array<{ key: string; label: string; count: number }> {
  const out = new Map<string, { key: string; label: string; count: number }>();
  for (const g of groups) {
    const count = g.events.length;
    const hit = out.get(g.monthKey);
    if (hit) hit.count += count;
    else {
      const [y, m] = g.monthKey.split("-").map(Number);
      out.set(g.monthKey, { key: g.monthKey, label: new Date(y, m - 1, 1).toLocaleDateString("en-US", { month: "long", year: "numeric" }), count });
    }
  }
  return [...out.values()];
}

/** True when a rendered recent day group belongs to this month. */
export function isInRecent(monthKey: string, recent: GroupedDay[]): boolean {
  return recent.some((d) => d.monthKey === monthKey);
}
