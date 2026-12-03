import { formatDate } from "@/lib/utils";
import type { DealFacts } from "@/lib/sales/timeline-snapshot";
import type { TimelineEventV2 } from "@/lib/sales/timeline-sources";

export type JourneyStep = {
  key: string;
  label: string;
  state: "done" | "active" | "upcoming";
  whenLabel: string;
  jumpEventId: string | null;
};

export type JourneyData = { steps: JourneyStep[]; subtitle: string };

type StepTemplate = {
  key: string;
  label: string;
  /** The event that completes this step, or null when no event qualifies. */
  match: (events: TimelineEventV2[]) => TimelineEventV2 | null;
};

const DAY = 24 * 60 * 60 * 1000;
const PROPOSAL_WORDS = ["proposal", "quote", "sow"];

/** Earliest event (by time) that passes the test. */
function earliest(events: TimelineEventV2[], test: (e: TimelineEventV2) => boolean): TimelineEventV2 | null {
  let best: TimelineEventV2 | null = null;
  for (const e of events) {
    if (!test(e)) continue;
    if (!best || Date.parse(e.occurredAt) < Date.parse(best.occurredAt)) best = e;
  }
  return best;
}

const ofKind = (kind: TimelineEventV2["kind"]) => (events: TimelineEventV2[]) =>
  earliest(events, (e) => e.kind === kind);

const DEAL_STEPS: StepTemplate[] = [
  { key: "ad", label: "Ad view", match: ofKind("ad") },
  { key: "form", label: "Form fill", match: ofKind("form") },
  {
    key: "walkthrough",
    label: "Walkthrough",
    match: (events) =>
      earliest(events, (e) => e.kind === "call" && e.direction === "in") ??
      earliest(events, (e) => e.kind === "booking") ??
      earliest(events, (e) => e.kind === "call"),
  },
  {
    key: "proposal",
    label: "Proposal",
    match: (events) =>
      earliest(events, (e) => {
        if (e.kind !== "email" || e.direction !== "out") return false;
        const text = `${e.title} ${e.preview}`.toLowerCase();
        return PROPOSAL_WORDS.some((w) => text.includes(w));
      }),
  },
  { key: "won", label: "Won", match: () => null },
  { key: "review", label: "Next review", match: () => null },
];

const LEAD_STEPS: StepTemplate[] = [
  { key: "ad", label: "Ad view", match: ofKind("ad") },
  { key: "form", label: "Form fill", match: ofKind("form") },
  {
    key: "reply",
    label: "Qualified",
    match: (events) =>
      earliest(events, (e) => e.direction === "in" && (e.kind === "text" || e.kind === "call")),
  },
  { key: "booking", label: "Meeting booked", match: ofKind("booking") },
  { key: "next", label: "Next scheduled", match: () => null },
];

const shortDate = (d: Date | string) => formatDate(d, { month: "short", day: "numeric" });
const wholeDays = (from: number, to: number) => Math.max(0, Math.floor((to - from) / DAY));

function buildSteps(events: TimelineEventV2[], deal: DealFacts | null): JourneyStep[] {
  const templates = deal ? DEAL_STEPS : LEAD_STEPS;
  let activeTaken = false;
  const steps = templates.map((t): JourneyStep => {
    const hit = t.match(events);
    if (hit) {
      return { key: t.key, label: t.label, state: "done", whenLabel: shortDate(hit.occurredAt), jumpEventId: hit.id };
    }
    const state = activeTaken ? "upcoming" : "active";
    activeTaken = true;
    return { key: t.key, label: t.label, state, whenLabel: "", jumpEventId: null };
  });

  if (deal) {
    // "Won" and "Next review" never match an event; their state comes from the deal.
    const proposalDone = steps.find((s) => s.key === "proposal")?.state === "done";
    const won = steps.find((s) => s.key === "won")!;
    if (deal.status === "WON") {
      won.state = "done";
      won.whenLabel = deal.wonAt ? shortDate(deal.wonAt) : "";
    } else {
      won.state = deal.status === "OPEN" && proposalDone ? "active" : "upcoming";
      won.whenLabel = "";
    }
    const review = steps.find((s) => s.key === "review")!;
    review.state = "upcoming";
  }
  return steps;
}

function buildSubtitle(events: TimelineEventV2[], deal: DealFacts | null, now: Date): string {
  if (events.length === 0) return "";
  if (deal && deal.status !== "OPEN") {
    const word = deal.status === "WON" ? "Won" : "Lost";
    const ad = earliest(events, (e) => e.kind === "ad");
    const end = deal.status === "WON" ? deal.wonAt : null;
    if (ad && end) return `Ad view to ${word} in ${wholeDays(Date.parse(ad.occurredAt), end.getTime())} days`;
    return `Deal closed ${word}`;
  }
  const oldest = earliest(events, () => true)!;
  const days = wholeDays(Date.parse(oldest.occurredAt), now.getTime());
  const dayWord = days === 1 ? "day" : "days";
  return deal ? `${days} ${dayWord} in pipeline` : `${days} ${dayWord} active`;
}

/** The journey bar: ordered steps (deal: 6, lead: 5) plus a one-line summary. */
export function buildJourney(events: TimelineEventV2[], deal: DealFacts | null, now: Date): JourneyData {
  return { steps: buildSteps(events, deal), subtitle: buildSubtitle(events, deal, now) };
}
