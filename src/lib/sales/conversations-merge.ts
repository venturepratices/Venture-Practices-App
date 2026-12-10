// Pure shape + merge for the unified Conversations tab. Email rows come from
// Gmail (the signed-in user's own account), SMS rows come from the local
// ConversationMessage cache that mirrors HighLevel. Merging is a sort by
// `occurredAt` desc with a hard cap so the endpoint never ships more than it
// can render. Client-safe (no prisma, no server imports).

export type ConversationChannel = "email" | "sms";
export type ConversationDirection = "in" | "out" | "internal";

export type ConversationHandler = {
  /** TeamMember id, or null when unknown (SMS on a deal with no owner). */
  id: string | null;
  /** The teammate's display name. */
  name: string;
  /** The teammate's first name (for compact row attribution). */
  firstName: string;
};

export type ConversationItem = {
  /** Stable composite id: "gmail:<threadId>" or "sms:<ghlConversationId>:<ghlMessageId>". */
  id: string;
  channel: ConversationChannel;
  direction: ConversationDirection;
  /** Display name of the other party for incoming, or of the teammate for outgoing. */
  fromName: string;
  /** Email address or formatted phone number of the sender. */
  fromAddress: string;
  /** Display name of the recipient (best-effort). */
  toName: string | null;
  /** Email address or phone of the recipient (best-effort). */
  toAddress: string | null;
  /** Email subject, or null for SMS (synthesize in UI). */
  subject: string | null;
  /** First ~140 chars of the message body. */
  snippet: string;
  /** ISO 8601 UTC timestamp. */
  occurredAt: string;
  /** Who on our side owns this thread. Null if unknown. */
  handledBy: ConversationHandler | null;
  /** Count of messages in this thread (1 for a lone SMS). */
  msgCount: number;
  /** True when the Gmail thread is UNREAD, or the SMS is newer than our last poll. Not persisted. */
  unread: boolean;
  /** Original thread id, so the UI can open the right detail view. */
  threadRef: string;
};

/**
 * Merge email + SMS into one timeline, newest first, capped at `max`. Returns
 * a fresh array so callers can mutate it. Ties on occurredAt break by id to
 * keep the order stable across polls.
 */
export function mergeConversations(
  email: ConversationItem[],
  sms: ConversationItem[],
  max: number = 50,
): ConversationItem[] {
  const merged = [...email, ...sms];
  merged.sort((a, b) => {
    const diff = Date.parse(b.occurredAt) - Date.parse(a.occurredAt);
    if (diff !== 0) return diff;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  return merged.slice(0, Math.max(0, max));
}

/**
 * The newest occurredAt across items, or null when the list is empty. Callers
 * send this back as `?since=…` on the next poll to short-circuit when nothing
 * is newer.
 */
export function latestOccurredAt(items: ConversationItem[]): string | null {
  let latest: number = Number.NEGATIVE_INFINITY;
  let latestIso: string | null = null;
  for (const item of items) {
    const t = Date.parse(item.occurredAt);
    if (Number.isFinite(t) && t > latest) {
      latest = t;
      latestIso = item.occurredAt;
    }
  }
  return latestIso;
}

/** True when any item is newer than `since`. If since is null, returns items.length > 0. */
export function hasNewerThan(items: ConversationItem[], since: string | null): boolean {
  if (items.length === 0) return false;
  if (!since) return true;
  const sinceMs = Date.parse(since);
  if (!Number.isFinite(sinceMs)) return items.length > 0;
  return items.some((item) => {
    const t = Date.parse(item.occurredAt);
    return Number.isFinite(t) && t > sinceMs;
  });
}

/** Clip `body` at ~140 chars, collapsing newlines to single spaces. Safe on null/undefined. */
export function snippetFromBody(body: string | null | undefined, max: number = 140): string {
  if (!body) return "";
  const collapsed = body.replace(/\s+/g, " ").trim();
  if (collapsed.length <= max) return collapsed;
  return collapsed.slice(0, max - 1).trimEnd() + "…";
}

/** US phone pretty-printer; falls back to the raw string when it can't format. */
export function formatPhone(raw: string | null | undefined): string {
  if (!raw) return "";
  const digits = raw.replace(/\D/g, "");
  if (digits.length === 10) return `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}`;
  if (digits.length === 11 && digits.startsWith("1")) {
    return `+1 (${digits.slice(1, 4)}) ${digits.slice(4, 7)}-${digits.slice(7)}`;
  }
  return raw.trim();
}
