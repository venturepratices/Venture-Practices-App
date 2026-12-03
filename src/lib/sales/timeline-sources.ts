import type { prisma } from "@/lib/prisma";
import { shortName } from "@/lib/sales/format";
import { describeAuditRow } from "@/lib/sales/timeline";

// Per-source readers for the lead/deal history timeline. Each one reads one
// existing table and normalizes its rows into the shared TimelineEventV2 shape;
// the aggregator (a later task) merges, sorts and pages them. Every reader
// takes the database as an argument so tests can pass a fake, and looks up
// names with one IN query, never one query per row.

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

type Actor = TimelineEventV2["actor"];

/** How many rows one source reads. The aggregator trims the merged list. */
const SOURCE_LIMIT = 500;
const PREVIEW_MAX = 200;
const EPOCH_ISO = "1970-01-01T00:00:00.000Z";

/** An ISO string for any stored date; an unreadable or missing one falls back to the epoch. */
function safeIso(value: unknown): string {
  const date = value instanceof Date ? value : typeof value === "string" ? new Date(value) : null;
  return date && !Number.isNaN(date.getTime()) ? date.toISOString() : EPOCH_ISO;
}

function preview(text: string | null | undefined): string {
  const flat = (text ?? "").replace(/\s+/g, " ").trim();
  return flat.length > PREVIEW_MAX ? `${flat.slice(0, PREVIEW_MAX - 3)}...` : flat;
}

function rec(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function direction(value: string | null | undefined): TimelineDirection {
  const v = (value ?? "").toLowerCase();
  if (v.startsWith("in")) return "in";
  if (v.startsWith("out")) return "out";
  return null;
}

/** The field a sales row points at its lead or deal with. */
function targetWhere(target: TimelineTarget) {
  return target.kind === "lead" ? { leadId: target.id } : { dealId: target.id };
}

type TeamDb = Pick<typeof prisma, "teamMember">;

/** Team member id to full name, in one IN query. */
async function nameMap(db: TeamDb, ids: Array<string | null | undefined>): Promise<Map<string, string>> {
  const unique = [...new Set(ids.filter((id): id is string => !!id))];
  if (unique.length === 0) return new Map();
  const rows = await db.teamMember.findMany({ where: { id: { in: unique } }, select: { id: true, name: true } });
  return new Map(rows.map((row) => [row.id, row.name]));
}

function teamActor(id: string | null, names: Map<string, string>): Actor {
  return { id, name: shortName((id && names.get(id)) || "Team member"), role: "team" };
}

/** What an audit action means on the timeline, or null for an action the timeline leaves out. */
function auditKind(action: string): TimelineEventKind | null {
  if (action.startsWith("note_")) return "note";
  if (action.startsWith("activity_")) return "task";
  const stageLike = ["created", "stage_changed", "status_changed", "converted", "archived"];
  return stageLike.includes(action) ? "stage" : null;
}

type AuditDb = Pick<typeof prisma, "salesAuditLog" | "teamMember" | "salesNote" | "salesDeal">;

export async function auditEvents(
  db: AuditDb,
  target: TimelineTarget,
): Promise<{ events: TimelineEventV2[]; coveredNoteIds: Set<string> }> {
  const sources = [{ entityType: target.kind === "lead" ? "SalesLead" : "SalesDeal", entityId: target.id }];
  if (target.kind === "deal") {
    const deal = await db.salesDeal.findFirst({ where: { id: target.id }, select: { convertedFromLead: { select: { id: true } } } });
    if (deal?.convertedFromLead) sources.push({ entityType: "SalesLead", entityId: deal.convertedFromLead.id });
  }
  const rows = await db.salesAuditLog.findMany({
    where: { OR: sources },
    orderBy: [{ at: "desc" }, { id: "desc" }],
    take: SOURCE_LIMIT,
    select: { id: true, at: true, entityType: true, actorType: true, actorId: true, action: true, before: true, after: true },
  });
  const kept = rows.filter((row) => auditKind(row.action) !== null);
  const noteIdOf = (row: (typeof kept)[number]) => {
    const id = rec(row.after).noteId;
    return row.action.startsWith("note_") && typeof id === "string" ? id : null;
  };
  const noteIds = kept.map(noteIdOf).filter((id): id is string => id !== null);
  const ownerIds = kept.flatMap((row) => [rec(row.after).ownerId, rec(row.before).ownerId]).filter((v): v is string => typeof v === "string");

  const [names, notes] = await Promise.all([
    nameMap(db, [...kept.map((row) => row.actorId), ...ownerIds]),
    noteIds.length > 0
      ? db.salesNote.findMany({ where: { id: { in: noteIds } }, select: { id: true, body: true } })
      : Promise.resolve([]),
  ]);
  const bodyById = new Map(notes.map((note) => [note.id, note.body]));

  const events = kept.map((row): TimelineEventV2 => {
    const kind = auditKind(row.action) as TimelineEventKind;
    const { text } = describeAuditRow(row, names);
    const noteId = noteIdOf(row);
    const actor: Actor = row.actorId
      ? teamActor(row.actorId, names)
      : { id: null, name: row.actorType === "WEBHOOK" ? "HighLevel" : "Automatic", role: "auto" };
    return {
      id: `${kind}:${row.id}`,
      sourceId: row.id,
      kind,
      occurredAt: safeIso(row.at),
      direction: null,
      actor,
      title: text,
      preview: noteId ? preview(bodyById.get(noteId)) : "",
      source: "audit",
      raw: { action: row.action, entityType: row.entityType, before: row.before, after: row.after },
    };
  });
  return { events, coveredNoteIds: new Set(noteIds) };
}

const ACTIVITY_KIND: Record<string, TimelineEventKind> = { CALL: "call", MEETING: "booking", EMAIL: "email" };

type ActivityDb = Pick<typeof prisma, "salesActivity" | "teamMember">;

export async function activityEvents(db: ActivityDb, target: TimelineTarget): Promise<TimelineEventV2[]> {
  const rows = await db.salesActivity.findMany({
    where: { ...targetWhere(target), doneAt: { not: null }, archivedAt: null },
    orderBy: { doneAt: "desc" },
    take: SOURCE_LIMIT,
    select: { id: true, type: true, subject: true, note: true, doneAt: true, ownerId: true },
  });
  const names = await nameMap(db, rows.map((row) => row.ownerId));
  return rows.map((row): TimelineEventV2 => {
    const kind = ACTIVITY_KIND[row.type] ?? "task";
    const note = (row.note ?? "").toLowerCase();
    const dir: TimelineDirection = kind === "task" ? null : note.includes("outbound") ? "out" : note.includes("inbound") ? "in" : null;
    return {
      id: `${kind}:${row.id}`,
      sourceId: row.id,
      kind,
      occurredAt: safeIso(row.doneAt),
      direction: dir,
      actor: teamActor(row.ownerId, names),
      title: row.subject,
      preview: preview(row.note),
      source: "activity",
      raw: { type: row.type, subject: row.subject, note: row.note },
    };
  });
}

type NoteDb = Pick<typeof prisma, "salesNote" | "teamMember">;

export async function noteEvents(db: NoteDb, target: TimelineTarget, excludeNoteIds?: Set<string>): Promise<TimelineEventV2[]> {
  const skip = excludeNoteIds ? [...excludeNoteIds] : [];
  const rows = await db.salesNote.findMany({
    where: { ...targetWhere(target), archivedAt: null, ...(skip.length > 0 ? { id: { notIn: skip } } : {}) },
    orderBy: { createdAt: "desc" },
    take: SOURCE_LIMIT,
    select: { id: true, body: true, authorId: true, createdAt: true },
  });
  const names = await nameMap(db, rows.map((row) => row.authorId));
  return rows.map(
    (row): TimelineEventV2 => ({
      id: `note:${row.id}`,
      sourceId: row.id,
      kind: "note",
      occurredAt: safeIso(row.createdAt),
      direction: null,
      actor: teamActor(row.authorId, names),
      title: "Note added",
      preview: preview(row.body),
      source: "note",
      raw: { body: row.body },
    }),
  );
}

const HISTORY_KIND: Record<string, TimelineEventKind> = { EMAIL: "email", CALL: "call", NOTE: "note", ACTIVITY_NOTE: "note" };
const HISTORY_DIRECTION: Record<string, TimelineDirection> = { INBOUND: "in", OUTBOUND: "out", INTERNAL: null };

type HistoryDb = Pick<typeof prisma, "salesHistoryEntry">;

export async function historyEvents(db: HistoryDb, target: TimelineTarget): Promise<TimelineEventV2[]> {
  const rows = await db.salesHistoryEntry.findMany({
    where: targetWhere(target),
    orderBy: { occurredAt: "desc" },
    take: SOURCE_LIMIT,
    select: { id: true, kind: true, occurredAt: true, direction: true, title: true, body: true, fromName: true, fromEmail: true },
  });
  return rows.map((row): TimelineEventV2 => {
    const kind = HISTORY_KIND[row.kind] ?? "note";
    const dir = HISTORY_DIRECTION[row.direction] ?? null;
    const name = row.fromName ?? row.fromEmail ?? (dir === "in" ? "Lead" : "Team");
    return {
      id: `${kind}:${row.id}`,
      sourceId: row.id,
      kind,
      occurredAt: safeIso(row.occurredAt),
      direction: dir,
      actor: { id: null, name, role: dir === "in" ? "lead" : "team" },
      title: row.title,
      preview: preview(row.body),
      source: "history",
      raw: { kind: row.kind, title: row.title, body: row.body, fromName: row.fromName, fromEmail: row.fromEmail },
    };
  });
}

const CHANNEL_KIND: Record<string, TimelineEventKind> = { sms: "text", email: "email", call: "call", voicemail: "call" };

type HlMessageDb = Pick<typeof prisma, "conversationMessage">;

export async function hlMessageEvents(db: HlMessageDb, ghlContactId: string | null): Promise<TimelineEventV2[]> {
  if (!ghlContactId) return [];
  const rows = await db.conversationMessage.findMany({
    where: { ghlContactId },
    orderBy: { ghlTimestamp: "desc" },
    take: SOURCE_LIMIT,
    select: { id: true, channel: true, direction: true, subject: true, body: true, ghlTimestamp: true, contactName: true },
  });
  return rows.map((row): TimelineEventV2 => {
    const kind = CHANNEL_KIND[row.channel.toLowerCase()] ?? "text";
    const dir = direction(row.direction);
    const label = kind === "text" ? "Text" : kind === "email" ? "Email" : "Call";
    const title = kind === "email" && row.subject ? row.subject : `${label} ${dir === "in" ? "received" : dir === "out" ? "sent" : "message"}`;
    return {
      id: `${kind}:${row.id}`,
      sourceId: row.id,
      kind,
      occurredAt: safeIso(row.ghlTimestamp),
      direction: dir,
      actor: { id: null, name: dir === "in" ? (row.contactName ?? "Lead") : "Team", role: dir === "in" ? "lead" : "team" },
      title,
      preview: preview(row.body),
      source: "hl-message",
      raw: { channel: row.channel, subject: row.subject, body: row.body },
    };
  });
}

type HlCallDb = Pick<typeof prisma, "highLevelCallSummary">;

export async function hlCallEvents(db: HlCallDb, ghlContactId: string | null): Promise<TimelineEventV2[]> {
  if (!ghlContactId) return [];
  const rows = await db.highLevelCallSummary.findMany({
    where: { ghlContactId, lastCallAt: { not: null } },
    orderBy: { lastCallAt: "desc" },
    take: SOURCE_LIMIT,
    select: { id: true, direction: true, status: true, lastCallAt: true, contactName: true, trackingNumber: true },
  });
  return rows.map((row): TimelineEventV2 => {
    const dir = direction(row.direction);
    return {
      id: `call:${row.id}`,
      sourceId: row.id,
      kind: "call",
      occurredAt: safeIso(row.lastCallAt),
      direction: dir,
      actor: { id: null, name: dir === "in" ? (row.contactName ?? "Lead") : "Team", role: dir === "in" ? "lead" : "team" },
      title: `${dir === "in" ? "Inbound" : dir === "out" ? "Outbound" : "Phone"} call`,
      preview: preview(row.status),
      source: "hl-call",
      raw: { status: row.status, trackingNumber: row.trackingNumber },
    };
  });
}
