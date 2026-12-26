import { prisma } from "@/lib/prisma";
import { decryptSecret } from "@/lib/credential-crypto";
import {
  CallSyncOutOfTimeError,
  HighLevelApiError,
  HighLevelTokenUnreadableError,
  describeSyncError,
  describeSyncWarning,
} from "@/lib/highlevel-errors";

/**
 * HighLevel (LeadConnector) Conversations integration — read-only v1.
 *
 * We connect to one agency's own HighLevel account using a per-client Private
 * Integration Token (stored encrypted on ClientHighLevelConnection). This module
 * is the whole server-side surface: a thin API client, a defensive normalizer
 * (payload shapes vary and must never crash a sync), a sync-on-view helper, and
 * the storage guardrail (inline prune) that keeps our local cache bounded.
 *
 * HighLevel remains the system of record — ConversationMessage is only a lean
 * cache, so pruning it can never lose data (older history re-pulls on demand).
 */

const HL_BASE = "https://services.leadconnectorhq.com";
const HL_VERSION = "2021-07-28"; // required Version header for the v2 Conversations API
const HL_TIMEOUT_MS = 15_000; // a stuck request must not hold a page or the daily job

// --- Storage guardrail knobs (see the plan's "Automated storage guardrail"). ---
// Storage is bounded by construction: every sync prunes the client back within
// these limits, so the cache can't grow unbounded even if no cron ever runs.
export const RETENTION_DAYS = 180; // drop messages older than this
export const MAX_MESSAGES_PER_CLIENT = 2000; // hard ceiling on newest-kept rows per client

// --- Sync knobs. ---
export const SYNC_THROTTLE_MS = 60_000; // sync-on-view skips if we synced within this window
const MAX_CONVERSATIONS_PER_SYNC = 50; // bound the per-sync fan-out (lean cache)
const MAX_BODY_CHARS = 5000; // truncate long/HTML email bodies to keep storage small

// The daily call sync stops itself here. Its route is killed at 60 seconds, and
// a killed run reports nothing: this leaves room for one last request to time
// out (15s) and for the failure report to be sent (2s).
const DAILY_CALL_SYNC_BUDGET_MS = 42_000;

// ---------------------------------------------------------------------------
// API client
// ---------------------------------------------------------------------------

async function hlFetch(path: string, token: string): Promise<unknown> {
  const res = await fetch(`${HL_BASE}${path}`, {
    headers: {
      Authorization: `Bearer ${token}`,
      Version: HL_VERSION,
      Accept: "application/json",
    },
    // Conversations are time-sensitive; never serve a stale cached fetch.
    cache: "no-store",
    signal: AbortSignal.timeout(HL_TIMEOUT_MS),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new HighLevelApiError(res.status, detail);
  }
  return res.json();
}

type HlConversation = {
  id: string;
  contactId?: string;
  contactName?: string;
  fullName?: string;
};

/** Recent conversations for a location (bounded — this is a lean cache, not a mirror). */
async function searchConversations(locationId: string, token: string): Promise<HlConversation[]> {
  const data = (await hlFetch(
    `/conversations/search?locationId=${encodeURIComponent(locationId)}&limit=${MAX_CONVERSATIONS_PER_SYNC}`,
    token
  )) as { conversations?: HlConversation[] } | null;
  return Array.isArray(data?.conversations) ? data.conversations : [];
}

/**
 * Validate a token + location before we persist them. Throws if HighLevel
 * rejects the token or the location is unreachable, so the connect route can
 * refuse to store a broken connection.
 */
export async function verifyHighLevelConnection(locationId: string, token: string): Promise<void> {
  await searchConversations(locationId, token);
}

/** Messages for one conversation. Tolerates the two response shapes HighLevel uses. */
async function getMessages(conversationId: string, token: string): Promise<unknown[]> {
  const data = (await hlFetch(`/conversations/${encodeURIComponent(conversationId)}/messages`, token)) as {
    messages?: unknown[] | { messages?: unknown[] };
  } | null;
  const m = data?.messages;
  if (Array.isArray(m)) return m;
  if (m && typeof m === "object" && Array.isArray((m as { messages?: unknown[] }).messages)) {
    return (m as { messages: unknown[] }).messages;
  }
  return [];
}

// ---------------------------------------------------------------------------
// Normalizer — maps a raw HighLevel message (from the API OR, later, a webhook
// body) into our ConversationMessage shape. Written defensively: any single bad
// message returns null and is skipped rather than throwing the whole sync.
// ---------------------------------------------------------------------------

export type NormalizedMessage = {
  ghlMessageId: string;
  ghlConversationId: string | null;
  ghlContactId: string;
  contactName: string | null;
  channel: "SMS" | "Email" | "Call" | "Voicemail";
  direction: "inbound" | "outbound";
  subject: string | null;
  body: string;
  ghlTimestamp: Date;
};

/**
 * Bucket HighLevel's many message types into our tabs. Voicemail is its own
 * bucket (distinct from a plain Call) so it can be labeled and shown in the
 * Conversations timeline like HighLevel does; everything else that isn't SMS/
 * Email/Call/Voicemail (chat channels like WhatsApp/FB/IG) → SMS so it still
 * shows rather than vanishing.
 *
 * Voicemail may not always show up as its own top-level messageType — some
 * APIs nest it under a call's status instead (e.g. a TYPE_CALL whose meta
 * indicates a voicemail was left). We check a few plausible nested fields
 * defensively since the exact real shape hasn't been confirmed against live
 * data yet.
 */
function bucketChannel(messageType: string, m: Record<string, unknown>): "SMS" | "Email" | "Call" | "Voicemail" {
  const t = messageType.toUpperCase();
  const meta = (m.meta as Record<string, unknown> | undefined) ?? undefined;
  const callMeta = (meta?.call as Record<string, unknown> | undefined) ?? undefined;
  const callSignals = [m.callStatus, m.status, callMeta?.status, callMeta?.type]
    .filter(Boolean)
    .map((v) => String(v).toUpperCase());

  // Check voicemail/call BEFORE email — "VOICEMAIL" contains the substring
  // "EMAIL", so an email-first check would misclassify voicemails.
  if (t.includes("VOICEMAIL") || callSignals.some((s) => s.includes("VOICEMAIL"))) return "Voicemail";
  if (t.includes("CALL")) return "Call";
  if (t.includes("EMAIL")) return "Email";
  return "SMS";
}

/**
 * Strip HTML down to lean plain text for email bodies — but preserve the
 * original line structure (paragraphs/breaks/list items) by converting
 * block-level tags to newlines FIRST. Collapsing all whitespace (including
 * newlines) to single spaces, as an earlier version did, flattened every
 * structured email into one unreadable run-on paragraph.
 */
function toPlainText(input: string): string {
  const withBreaks = input
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, "\n")
    .replace(/<li[^>]*>/gi, "• ")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&#39;/gi, "'")
    .replace(/&quot;/gi, '"');

  // Collapse runs of spaces/tabs (not newlines), trim each line, and cap
  // consecutive blank lines at one so the result stays compact but readable.
  const collapsed = withBreaks
    .replace(/[ \t]+/g, " ")
    .split("\n")
    .map((line) => line.trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return collapsed.length > MAX_BODY_CHARS ? `${collapsed.slice(0, MAX_BODY_CHARS)}…` : collapsed;
}

export function normalizeMessage(raw: unknown, convo?: HlConversation): NormalizedMessage | null {
  if (!raw || typeof raw !== "object") return null;
  const m = raw as Record<string, unknown>;

  const id = m.id ?? m.messageId;
  if (!id) return null;

  const messageType = String(m.messageType ?? m.type ?? "");
  const dateStr = m.dateAdded ?? m.dateUpdated ?? m.createdAt;
  const parsed = dateStr ? new Date(String(dateStr)) : null;
  const ghlTimestamp = parsed && !Number.isNaN(parsed.getTime()) ? parsed : new Date(0);

  const meta = (m.meta as Record<string, unknown> | undefined) ?? undefined;
  const emailMeta = (meta?.email as Record<string, unknown> | undefined) ?? undefined;
  const subjectRaw = m.subject ?? emailMeta?.subject ?? null;
  const rawBody = m.body ?? emailMeta?.snippet ?? m.lastMessageBody ?? "";

  const ghlContactId = String(m.contactId ?? convo?.contactId ?? "");
  const contactName = convo?.contactName ?? convo?.fullName ?? null;

  return {
    ghlMessageId: String(id),
    ghlConversationId: convo?.id ?? null,
    ghlContactId,
    contactName: contactName ? String(contactName) : null,
    channel: bucketChannel(messageType, m),
    direction: m.direction === "outbound" ? "outbound" : "inbound",
    subject: subjectRaw ? String(subjectRaw) : null,
    body: toPlainText(String(rawBody)),
    ghlTimestamp,
  };
}

// ---------------------------------------------------------------------------
// Storage guardrail — inline prune. Runs on every sync; bounds each client's
// cache immediately so total storage can never run away.
// ---------------------------------------------------------------------------

export async function pruneClientConversations(clientId: string): Promise<number> {
  const cutoff = new Date(Date.now() - RETENTION_DAYS * 24 * 60 * 60 * 1000);

  // Layer 1: drop anything older than the retention window.
  const aged = await prisma.conversationMessage.deleteMany({
    where: { clientId, ghlTimestamp: { lt: cutoff } },
  });

  // Layer 2: hard ceiling — keep only the newest MAX_MESSAGES_PER_CLIENT rows.
  const excess = await prisma.conversationMessage.findMany({
    where: { clientId },
    orderBy: { ghlTimestamp: "desc" },
    skip: MAX_MESSAGES_PER_CLIENT,
    select: { id: true },
  });
  let cappedCount = 0;
  if (excess.length > 0) {
    const res = await prisma.conversationMessage.deleteMany({
      where: { id: { in: excess.map((e) => e.id) } },
    });
    cappedCount = res.count;
  }

  return aged.count + cappedCount;
}

/** Prune every connected client — used by the daily safety-net cron. */
export async function pruneAllConnectedClients(): Promise<Record<string, number>> {
  const connections = await prisma.clientHighLevelConnection.findMany({ select: { clientId: true } });
  const pruned: Record<string, number> = {};
  for (const conn of connections) {
    pruned[conn.clientId] = await pruneClientConversations(conn.clientId);
  }
  return pruned;
}

// ---------------------------------------------------------------------------
// Sync — pull recent messages for a client, upsert (deduped), then prune.
// ---------------------------------------------------------------------------

export type SyncResult =
  // `warnings` is only present when one part of the sync worked and the other
  // did not (plain-language sentences, safe to show on screen).
  | { status: "synced"; upserted: number; pruned: number; warnings?: string[] }
  | { status: "skipped"; reason: "not_connected" | "throttled" };

/** Message half of the sync: pull recent conversations' messages, upsert, prune. */
async function syncMessages(
  clientId: string,
  locationId: string,
  token: string
): Promise<{ upserted: number; pruned: number }> {
  const conversations = await searchConversations(locationId, token);

  let upserted = 0;
  for (const convo of conversations) {
    const rawMessages = await getMessages(convo.id, token);
    for (const raw of rawMessages) {
      const norm = normalizeMessage(raw, convo);
      if (!norm) continue;
      await prisma.conversationMessage.upsert({
        where: { ghlMessageId: norm.ghlMessageId },
        create: { clientId, ...norm },
        update: {
          body: norm.body,
          subject: norm.subject,
          direction: norm.direction,
          contactName: norm.contactName,
          channel: norm.channel,
          ghlTimestamp: norm.ghlTimestamp,
          ghlConversationId: norm.ghlConversationId,
        },
      });
      upserted++;
    }
  }

  const pruned = await pruneClientConversations(clientId);
  return { upserted, pruned };
}

/** Call-detail half of the sync: status, tracking number and caller per call. */
async function syncCalls(clientId: string, locationId: string, token: string, deadline?: number): Promise<void> {
  const { syncHighLevelCalls } = await import("@/lib/highlevel-calls");
  await syncHighLevelCalls({ clientId, locationId }, token, deadline);
}

function decryptConnectionToken(encryptedToken: string): string {
  try {
    return decryptSecret(encryptedToken);
  } catch {
    throw new HighLevelTokenUnreadableError();
  }
}

/**
 * Fetch recent conversations/messages for a client and upsert them, then prune.
 * Deduped on ghlMessageId so repeated syncs never create duplicates. Throttled
 * by lastSyncAt unless `force` is set (connect-time backfill and "Sync now" force).
 * Throws on HighLevel API errors so callers can surface a clear message; the
 * sync-on-view caller wraps this in try/catch and still renders the cache.
 */
export async function syncClientConversations(
  clientId: string,
  opts: { force?: boolean } = {}
): Promise<SyncResult> {
  const conn = await prisma.clientHighLevelConnection.findUnique({ where: { clientId } });
  if (!conn) return { status: "skipped", reason: "not_connected" };

  if (
    !opts.force &&
    conn.lastSyncAt &&
    Date.now() - conn.lastSyncAt.getTime() < SYNC_THROTTLE_MS
  ) {
    return { status: "skipped", reason: "throttled" };
  }

  const token = decryptConnectionToken(conn.encryptedToken);

  // The two halves run independently, calls FIRST. The call numbers (Robert's
  // weekly report) only need the conversation search, while messages also
  // need a second permission and are blocked outright on HIPAA sub-accounts.
  // When messages ran first, any failure there meant the calls never loaded.
  let callsError: unknown = null;
  try {
    await syncCalls(clientId, conn.locationId, token);
  } catch (error) {
    callsError = error;
  }

  let upserted = 0;
  let pruned = 0;
  let messagesError: unknown = null;
  try {
    ({ upserted, pruned } = await syncMessages(clientId, conn.locationId, token));
  } catch (error) {
    messagesError = error;
  }

  // Say which part failed and why, but never what was in the records.
  if (callsError) logPartFailure("call-detail", clientId, callsError);
  if (messagesError) logPartFailure("message", clientId, messagesError);

  // Both failed: nothing was refreshed, so tell the caller (the cause is
  // almost always shared, for example a refused token).
  if (callsError && messagesError) throw callsError;

  await prisma.clientHighLevelConnection.update({
    where: { clientId },
    data: { lastSyncAt: new Date() },
  });

  const warnings: string[] = [];
  if (messagesError) warnings.push(describeSyncWarning("messages", messagesError));
  if (callsError) warnings.push(describeSyncWarning("calls", callsError));

  return warnings.length > 0
    ? { status: "synced", upserted, pruned, warnings }
    : { status: "synced", upserted, pruned };
}

function logPartFailure(part: "call-detail" | "message", clientId: string, error: unknown): void {
  console.warn(
    `[highlevel] ${part} sync failed for client ${clientId}: ${describeSyncError(error)}`
  );
}

/**
 * Daily job: refresh the call details for every connected client, so the
 * global Calls page and Robert's weekly numbers stay current without anyone
 * having to open a client's tab first. Calls only (no message history), and
 * one client failing never stops the others.
 *
 * Clients go in order of who was refreshed longest ago, so when time runs out
 * the ones left over are first in line next time. They are listed in
 * `failures` too, which is what the cron route reports.
 */
export async function syncCallsForAllConnectedClients(): Promise<{
  clients: number;
  synced: number;
  failures: Array<{ clientId: string; error: string }>;
}> {
  const deadline = Date.now() + DAILY_CALL_SYNC_BUDGET_MS;
  const [connections, freshness] = await Promise.all([
    prisma.clientHighLevelConnection.findMany({
      select: { clientId: true, locationId: true, encryptedToken: true },
    }),
    // Not the connection's own lastSyncAt: this job never moves that one.
    prisma.highLevelCallSummary.groupBy({ by: ["clientId"], _max: { lastSyncedAt: true } }),
  ]);
  const lastSynced = new Map(freshness.map((f) => [f.clientId, f._max.lastSyncedAt?.getTime() ?? 0]));
  connections.sort((a, b) => (lastSynced.get(a.clientId) ?? 0) - (lastSynced.get(b.clientId) ?? 0));

  let synced = 0;
  const failures: Array<{ clientId: string; error: string }> = [];
  for (const conn of connections) {
    try {
      if (Date.now() >= deadline) throw new CallSyncOutOfTimeError();
      const token = decryptConnectionToken(conn.encryptedToken);
      await syncCalls(conn.clientId, conn.locationId, token, deadline);
      synced++;
    } catch (error) {
      failures.push({ clientId: conn.clientId, error: describeSyncError(error) });
    }
  }
  return { clients: connections.length, synced, failures };
}

// ---------------------------------------------------------------------------
// TODO(send): future outbound-reply support. HighLevel's V2 Conversations API
// has POST /conversations/messages ("Send a new message") for SMS + email.
// Adding it here (encrypt/decrypt token flow is already in place) is the whole
// server-side change needed — the read-only v1 data model already fits.
// ---------------------------------------------------------------------------
