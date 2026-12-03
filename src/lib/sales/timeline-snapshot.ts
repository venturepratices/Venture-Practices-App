import { formatMoney } from "@/lib/sales/format";
import type { TimelineEventV2 } from "@/lib/sales/timeline-sources";
import { formatDate } from "@/lib/utils";

// Pure calculator for the stats strip above the lead history timeline.
// No database, no clock: the caller passes the events, the deal facts and "now".

export type DealFacts = { valueCents: number; status: "OPEN" | "WON" | "LOST"; wonAt: Date | null };

export type SnapshotStripData = {
  dealValue: { amountLabel: string; status: string } | null;
  totalTouches: { count: number; spanLabel: string };
  responseRate: { percent: number; detail: string };
  avgReply: { label: string; fastestLabel: string };
  journeyDays: { count: number; detail: string } | null;
};

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const REPLY_WINDOW_MS = 72 * HOUR;

/** "$28.5k" style label for thousands and up; smaller amounts use the normal money format. */
function compactMoney(cents: number): string {
  const dollars = cents / 100;
  if (dollars >= 1_000_000) return `$${trim(dollars / 1_000_000)}M`;
  if (dollars >= 1_000) return `$${trim(dollars / 1_000)}k`;
  return formatMoney(cents);
}

function trim(n: number): string {
  return String(Math.round(n * 10) / 10);
}

/** "45s", "18m", "3h 12m", "2d 4h". */
function shortDuration(ms: number): string {
  if (ms < MINUTE) return `${Math.floor(ms / 1000)}s`;
  if (ms < HOUR) return `${Math.floor(ms / MINUTE)}m`;
  if (ms < DAY) return `${Math.floor(ms / HOUR)}h ${Math.floor((ms % HOUR) / MINUTE)}m`;
  return `${Math.floor(ms / DAY)}d ${Math.floor((ms % DAY) / HOUR)}h`;
}

function dealStatus(deal: DealFacts): string {
  if (deal.status === "LOST") return "Closed Lost";
  if (deal.status === "OPEN") return "In pipeline";
  return deal.wonAt ? `Closed Won ${formatDate(deal.wonAt, { month: "short", day: "numeric" })}` : "Closed Won";
}

/** Pairs each outreach, oldest first, with the first unused inbound reply inside the window. Returns the gaps in ms. */
function replyGaps(outreach: number[], replies: number[]): number[] {
  const used = new Set<number>();
  const gaps: number[] = [];
  for (const sent of outreach) {
    const i = replies.findIndex((t, idx) => !used.has(idx) && t >= sent && t - sent <= REPLY_WINDOW_MS);
    if (i === -1) continue;
    used.add(i);
    gaps.push(replies[i] - sent);
  }
  return gaps;
}

export function computeSnapshot(events: TimelineEventV2[], deal: DealFacts | null, now: Date): SnapshotStripData {
  const times = (pred: (e: TimelineEventV2) => boolean) =>
    events.filter(pred).map((e) => new Date(e.occurredAt).getTime()).sort((a, b) => a - b);

  const touches = events.filter((e) => e.kind !== "stage");
  const oldest = events.length ? Math.min(...events.map((e) => new Date(e.occurredAt).getTime())) : null;
  const spanDays = oldest === null ? 0 : Math.max(1, Math.floor((now.getTime() - oldest) / DAY));

  const outreach = times((e) => e.direction === "out" && ["text", "call", "email", "booking"].includes(e.kind));
  const replies = times((e) => e.direction === "in" && (e.kind === "text" || e.kind === "email"));
  const gaps = replyGaps(outreach, replies);

  const firstAd = times((e) => e.kind === "ad")[0];
  const journey = firstAd !== undefined && deal?.status === "WON" && deal.wonAt ? Math.floor((deal.wonAt.getTime() - firstAd) / DAY) : null;

  return {
    dealValue: deal ? { amountLabel: compactMoney(deal.valueCents), status: dealStatus(deal) } : null,
    totalTouches: { count: touches.length, spanLabel: oldest === null ? "No touches yet" : `Across ${spanDays} ${spanDays === 1 ? "day" : "days"}` },
    responseRate: {
      percent: outreach.length ? Math.round((gaps.length / outreach.length) * 100) : 0,
      detail: outreach.length ? `${gaps.length} of ${outreach.length} outreach` : "No outreach yet",
    },
    avgReply: gaps.length
      ? {
          label: shortDuration(gaps.reduce((a, b) => a + b, 0) / gaps.length),
          fastestLabel: `Fastest ${shortDuration(Math.min(...gaps))}`,
        }
      : { label: "No replies yet", fastestLabel: "" },
    journeyDays: journey === null ? null : { count: journey, detail: "Ad to signed contract" },
  };
}
