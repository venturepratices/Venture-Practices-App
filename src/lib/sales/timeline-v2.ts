import type { prisma } from "@/lib/prisma";
import type { SalesActor } from "@/lib/sales/access";
import { TIMELINE_V2_PAGE_SIZE } from "@/lib/sales/constants";
import { visibleDealWhere } from "@/lib/sales/deal-access";
import { visibleLeadWhere } from "@/lib/sales/lead-access";
import { buildJourney, type JourneyData } from "@/lib/sales/timeline-journey";
import { loadPinsForTarget, type PinKey } from "@/lib/sales/timeline-pins";
import { computeSnapshot, type DealFacts, type SnapshotStripData } from "@/lib/sales/timeline-snapshot";
import {
  activityEvents, auditEvents, hlCallEvents, hlMessageEvents, historyEvents, noteEvents,
  type TimelineEventV2,
} from "@/lib/sales/timeline-sources";
import { formatDate } from "@/lib/utils";

// The unified lead/deal history timeline: reads every source, merges, dedups,
// sorts newest first and pages. The first page also carries the strip, journey,
// next-up card, team row and this viewer's pins; later pages carry events only.

export type TimelineV2Target = { kind: "lead"; id: string } | { kind: "deal"; id: string };
export type TimelineV2Cursor = { at: string; id: string } | null;
export type PanelActivity = { id: string; type: string; subject: string; dueAt: string; hasTime: boolean };
export type NextUpData = {
  kind: "call" | "booking" | "task" | "email";
  title: string;
  whenLabel: string;
  subtitle: string;
  actionLink: string | null;
};
export type TeamRowEntry = { actorId: string | null; name: string; role: "team" | "lead" | "auto"; count: number };
export type TimelineV2Page = {
  events: TimelineEventV2[];
  nextCursor: TimelineV2Cursor;
  pins: PinKey[] | null;
  team: TeamRowEntry[] | null;
  snapshot: SnapshotStripData | null;
  journey: JourneyData | null;
  nextUp: NextUpData | null;
};

type TimelineDb = Pick<typeof prisma, "salesLead" | "salesDeal" | "salesActivity" | "teamMember" | "salesAuditLog" | "salesNote" | "salesHistoryEntry" | "conversationMessage" | "highLevelCallSummary" | "salesTimelinePin">;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const NEXT_UP_ACTIVITIES_MAX = 10;
const TEAM_ROW_MAX = 8;
const SOURCE_PRIORITY: Record<TimelineEventV2["source"], number> = {
  "hl-call": 6, "hl-message": 5, activity: 4, history: 3, audit: 2, note: 1,
};

/**
 * Several sources can describe one real action (a done activity shows up as an
 * audit row and an activity row). Heuristic: events from DIFFERENT sources that
 * share (minute, kind, direction, actor id) are one action, and only the
 * highest-priority source's events are kept. Same-source events never collapse.
 */
function dedupe(events: TimelineEventV2[]): TimelineEventV2[] {
  const best = new Map<string, number>();
  const keyOf = (e: TimelineEventV2) =>
    [Math.floor(Date.parse(e.occurredAt) / MINUTE), e.kind, e.direction, e.actor.id].join("|");
  for (const e of events) {
    const k = keyOf(e);
    best.set(k, Math.max(best.get(k) ?? 0, SOURCE_PRIORITY[e.source]));
  }
  return events.filter((e) => SOURCE_PRIORITY[e.source] === best.get(keyOf(e)));
}

function newestFirst(a: TimelineEventV2, b: TimelineEventV2): number {
  const diff = Date.parse(b.occurredAt) - Date.parse(a.occurredAt);
  if (diff !== 0) return diff;
  return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
}

/** Keeps only events strictly older than the cursor position. */
function afterCursor(events: TimelineEventV2[], cursor: NonNullable<TimelineV2Cursor>): TimelineEventV2[] {
  const at = Date.parse(cursor.at);
  return events.filter((e) => {
    const t = Date.parse(e.occurredAt);
    return t < at || (t === at && e.id < cursor.id);
  });
}

/** "5 minutes", "3 hours", "2 days" (singular at 1). */
function shortDuration(ms: number): string {
  const unit = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
  if (ms < HOUR) return unit(Math.max(1, Math.round(ms / MINUTE)), "minute");
  if (ms < DAY) return unit(Math.round(ms / HOUR), "hour");
  return unit(Math.round(ms / DAY), "day");
}

const NEXT_UP_KIND: Record<string, NextUpData["kind"]> = { CALL: "call", MEETING: "booking", EMAIL: "email" };

export function buildNextUp(_events: TimelineEventV2[], openActivities: PanelActivity[], now: Date): NextUpData | null {
  if (openActivities.length === 0) return null;
  const next = [...openActivities].sort((a, b) => Date.parse(a.dueAt) - Date.parse(b.dueAt))[0];
  const due = new Date(next.dueAt);
  const diff = due.getTime() - now.getTime();
  let whenLabel: string;
  if (Math.abs(diff) < HOUR) whenLabel = "Due now";
  else if (diff < 0) whenLabel = `Overdue by ${shortDuration(-diff)}`;
  else if (diff < 30 * DAY) whenLabel = `In ${shortDuration(diff)}`;
  else whenLabel = formatDate(due, { month: "long", day: "numeric" });
  const title = next.subject.length > 80 ? `${next.subject.slice(0, 80)}...` : next.subject;
  return { kind: NEXT_UP_KIND[next.type] ?? "task", title, whenLabel, subtitle: "", actionLink: null };
}

const ROLE_ORDER: TeamRowEntry["role"][] = ["team", "lead", "auto"];

export function buildTeamRow(events: TimelineEventV2[]): TeamRowEntry[] {
  const buckets = new Map<string, { actorId: string | null; name: string; roles: Map<TeamRowEntry["role"], number>; count: number }>();
  for (const e of events) {
    const key = e.actor.id ?? e.actor.name;
    const b = buckets.get(key) ?? { actorId: e.actor.id, name: e.actor.name, roles: new Map(), count: 0 };
    b.count += 1;
    b.roles.set(e.actor.role, (b.roles.get(e.actor.role) ?? 0) + 1);
    buckets.set(key, b);
  }
  return [...buckets.values()]
    .map((b) => {
      const role = ROLE_ORDER.reduce((top, r) => ((b.roles.get(r) ?? 0) > (b.roles.get(top) ?? 0) ? r : top), ROLE_ORDER[0]);
      return { actorId: b.actorId, name: b.name, role, count: b.count };
    })
    .sort((a, b) => b.count - a.count)
    .slice(0, TEAM_ROW_MAX);
}

type Resolved = { ghlContactId: string | null; deal: DealFacts | null };

async function resolveTarget(db: TimelineDb, actor: SalesActor, target: TimelineV2Target): Promise<Resolved | null> {
  if (target.kind === "lead") {
    const lead = await db.salesLead.findFirst({
      where: visibleLeadWhere(actor, target.id),
      select: { id: true, ghlContactId: true, convertedDealId: true },
    });
    return lead ? { ghlContactId: lead.ghlContactId, deal: null } : null;
  }
  const deal = await db.salesDeal.findFirst({
    where: visibleDealWhere(actor, target.id),
    select: { id: true, valueCents: true, status: true, wonAt: true, convertedFromLead: { select: { id: true, ghlContactId: true } } },
  });
  if (!deal) return null;
  return {
    ghlContactId: deal.convertedFromLead?.ghlContactId ?? null,
    deal: { valueCents: deal.valueCents, status: deal.status, wonAt: deal.wonAt },
  };
}

async function loadOpenActivities(db: TimelineDb, target: TimelineV2Target): Promise<PanelActivity[]> {
  const rows = await db.salesActivity.findMany({
    // dealId: null on the lead branch: an activity moved to the deal on convert belongs to the deal now.
    where: { ...(target.kind === "lead" ? { leadId: target.id, dealId: null } : { dealId: target.id }), doneAt: null, archivedAt: null },
    orderBy: [{ dueAt: "asc" }, { id: "asc" }],
    take: NEXT_UP_ACTIVITIES_MAX,
    select: { id: true, type: true, subject: true, dueAt: true, hasTime: true },
  });
  return rows.map((r) => ({ ...r, dueAt: r.dueAt.toISOString() }));
}

/** One page of the timeline, or null when the viewer may not see the lead or deal. */
export async function loadTimelineV2(
  actor: SalesActor,
  target: TimelineV2Target,
  cursor: TimelineV2Cursor,
  db?: TimelineDb,
  now: Date = new Date(),
): Promise<TimelineV2Page | null> {
  const client = db ?? (await import("@/lib/prisma")).prisma;
  const resolved = await resolveTarget(client, actor, target);
  if (!resolved) return null;

  // Audit runs first: it reports which notes it already shows, so the note reader skips them.
  const audit = await auditEvents(client, target);
  const sourceResults = await Promise.all([
    Promise.resolve(audit.events),
    activityEvents(client, target),
    noteEvents(client, target, audit.coveredNoteIds),
    historyEvents(client, target),
    hlMessageEvents(client, resolved.ghlContactId),
    hlCallEvents(client, resolved.ghlContactId),
  ]);
  const merged = dedupe(sourceResults.flat()).sort(newestFirst);

  const remaining = cursor ? afterCursor(merged, cursor) : merged;
  const events = remaining.slice(0, TIMELINE_V2_PAGE_SIZE);
  const last = events[events.length - 1];
  const nextCursor = remaining.length > events.length && last ? { at: last.occurredAt, id: last.id } : null;

  if (cursor) return { events, nextCursor, pins: null, team: null, snapshot: null, journey: null, nextUp: null };

  const [pins, openActivities] = await Promise.all([loadPinsForTarget(actor, target, client), loadOpenActivities(client, target)]);
  return {
    events,
    nextCursor,
    pins,
    team: buildTeamRow(merged),
    snapshot: computeSnapshot(merged, resolved.deal, now),
    journey: buildJourney(merged, resolved.deal, now),
    nextUp: buildNextUp(merged, openActivities, now),
  };
}
