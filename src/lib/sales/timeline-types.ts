// Pure types and constants for the lead/deal history timeline.
// Kept apart from timeline-sources.ts so client components can import these
// without dragging server-only helpers (prisma, next/server, audit) into the
// client bundle.

export const TIMELINE_EVENT_KINDS = ["ad", "form", "text", "call", "booking", "email", "stage", "note", "task"] as const;
export type TimelineEventKind = (typeof TIMELINE_EVENT_KINDS)[number];
export type TimelineDirection = "in" | "out" | null;

export type TimelineEventV2 = {
  /** "<kind>:<sourceId>", stable across pages. */
  id: string;
  sourceId: string;
  kind: TimelineEventKind;
  /** ISO 8601, always parseable. */
  occurredAt: string;
  direction: TimelineDirection;
  actor: { id: string | null; name: string; role: "team" | "lead" | "auto" };
  title: string;
  preview: string;
  source: "audit" | "activity" | "note" | "history" | "hl-message" | "hl-call";
  raw: Record<string, unknown>;
};

export type TimelineTarget = { kind: "lead" | "deal"; id: string };
