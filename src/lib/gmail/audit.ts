import "server-only";

import { logActivity } from "@/lib/activity-log";
import type { Prisma } from "@/generated/prisma/client";

/**
 * Audit logging for the Gmail in-app area.
 *
 * Writes to the shared ActivityLog table (see prisma/schema.prisma) so every
 * Gmail connect, disconnect, thread view, and reply send is traceable to the
 * actor + time. Shape follows src/lib/marketing/audit.ts.
 *
 * Design rules:
 *  - Every log call is wrapped in try/catch and NEVER throws — a logging
 *    outage must not break a Gmail read or a reply send.
 *  - Views are rate-limited per (actor, surface, subject) via an in-memory
 *    TTL cache so scrolling back and forth in a lead panel doesn't fill the
 *    table with duplicates.
 *  - Writes (connect, disconnect, reply.send) are NOT rate-limited — every
 *    sensitive action is recorded.
 *  - metadata carries only identifiers: a Gmail thread id, a scope list, the
 *    other party's email (identifier the user already sees). NEVER a subject
 *    line, message body, or recipient name other than that identifier.
 */

const GMAIL_ENTITY_TYPE = "gmail";

const VIEW_DEDUPE_WINDOW_MS = 5 * 60 * 1000;
const viewDedupe = new Map<string, number>();

function dedupeKey(actorId: string, surface: string, subjectId: string): string {
  return `${actorId}::${surface}::${subjectId}`;
}

function isRecentlyLogged(actorId: string, surface: string, subjectId: string): boolean {
  const key = dedupeKey(actorId, surface, subjectId);
  const last = viewDedupe.get(key);
  if (last === undefined) return false;
  if (Date.now() - last > VIEW_DEDUPE_WINDOW_MS) {
    viewDedupe.delete(key);
    return false;
  }
  return true;
}

function markLogged(actorId: string, surface: string, subjectId: string): void {
  viewDedupe.set(dedupeKey(actorId, surface, subjectId), Date.now());
  if (viewDedupe.size > 2000) {
    const half = Math.floor(viewDedupe.size / 2);
    const keys = [...viewDedupe.keys()].slice(0, half);
    for (const k of keys) viewDedupe.delete(k);
  }
}

export type GmailViewSurface =
  | "gmail.threads.list"
  | "gmail.thread.open";

export type GmailActionSurface =
  | "gmail.connect"
  | "gmail.disconnect"
  | "gmail.reply.send"
  | "gmail.reply.denied";

export interface GmailActorHint {
  userId: string;
  name?: string | null;
}

/**
 * Record that `actor` looked at Gmail for `subjectId` (usually a lead/deal id
 * or a thread id). Deduped per (actor, surface, subject) within 5 minutes.
 * Never throws.
 */
export async function logGmailView(
  actor: GmailActorHint,
  surface: GmailViewSurface,
  subjectId: string,
  metadata?: Record<string, string | number | boolean | null>
): Promise<void> {
  try {
    if (isRecentlyLogged(actor.userId, surface, subjectId)) return;
    markLogged(actor.userId, surface, subjectId);
    await logActivity({
      actorId: actor.userId,
      actorName: actor.name ?? null,
      entityType: GMAIL_ENTITY_TYPE,
      entityId: subjectId,
      entityLabel: surfaceLabel(surface),
      action: surface,
      description: `Viewed ${surfaceLabel(surface)}`,
      details: (metadata ?? {}) as Prisma.InputJsonValue,
    });
  } catch (error) {
    console.error("[gmail/audit] view log failed", {
      surface,
      actorId: actor.userId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Record a Gmail action (connect, disconnect, reply.send, reply.denied).
 * NOT rate-limited — every call is written.
 */
export async function logGmailAction(
  actor: GmailActorHint,
  action: GmailActionSurface,
  description: string,
  metadata?: Record<string, string | number | boolean | null>
): Promise<void> {
  try {
    await logActivity({
      actorId: actor.userId,
      actorName: actor.name ?? null,
      entityType: GMAIL_ENTITY_TYPE,
      entityId: action,
      entityLabel: actionLabel(action),
      action,
      description,
      details: (metadata ?? {}) as Prisma.InputJsonValue,
    });
  } catch (error) {
    console.error("[gmail/audit] action log failed", {
      action,
      actorId: actor.userId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

function surfaceLabel(surface: GmailViewSurface): string {
  switch (surface) {
    case "gmail.threads.list":
      return "Gmail · Threads for a lead";
    case "gmail.thread.open":
      return "Gmail · Opened a thread";
  }
}

function actionLabel(action: GmailActionSurface): string {
  switch (action) {
    case "gmail.connect":
      return "Gmail · Connected";
    case "gmail.disconnect":
      return "Gmail · Disconnected";
    case "gmail.reply.send":
      return "Gmail · Reply sent";
    case "gmail.reply.denied":
      return "Gmail · Reply denied";
  }
}
