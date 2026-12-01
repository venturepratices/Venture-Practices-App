// Pulls Pipedrive's emails and call logs into the app as read-only history
// entries (SalesHistoryEntry), before Pipedrive is switched off.
//
// What Pipedrive has, and when it has it:
// - Emails: only when email sync was on. Threads are listed per folder
//   ("/v1/mailbox/mailThreads?folder=inbox|sent|archive"), each thread's messages
//   at "/v1/mailbox/mailThreads/{id}/mailMessages", and one message with its body at
//   "/v1/mailbox/mailMessages/{id}?include_body=1". A company without the mailbox
//   feature answers 403 or 404: that means "no emails", not a failure.
// - Calls: only when calls were logged ("/v1/callLogs", at most 50 per page).
//
// Rules:
// - Read-only on Pipedrive (the client can only GET), and nothing here notifies
//   anyone: Sales is isolated from the rest of the app's notifications.
// - Safe to repeat. Every entry's `pipedriveId` ("email:123", "call:abc") is unique, a
//   row that already exists is never fetched or written again, and the insert itself
//   skips duplicates, so two admins pressing the button at once cannot double a row.
// - Chunked. A request has about a minute, so a pull stops between pages when the time is
//   nearly up and hands back where to carry on (`HistoryResume`). A rate-limit pause
//   mid-page also hands back that page's start; redoing a page is cheap because rows it
//   already stored are skipped without another request.
// - Bodies are stored as plain text, with links kept ("label (https://...)").
// - The token never appears in any value here: only the client holds it.

import { prisma } from "@/lib/prisma";
import { NOTE_MAX_CHARS } from "@/lib/sales/constants";
import { emailKey, phoneKey } from "@/lib/sales/contact-keys";
import { PipedriveError, type PipedriveClient, type PipedriveGetOne } from "@/lib/sales/pipedrive/client";
import {
  addCounts,
  EMAIL_FOLDERS,
  emptyCounts,
  type HistoryCounts,
  type HistoryFound,
  type HistoryResume,
  type PullResult,
} from "@/lib/sales/pipedrive/history-types";
import { htmlToPlainText, leadRef, parseUtc, refId } from "@/lib/sales/pipedrive/map";

export * from "@/lib/sales/pipedrive/history-types";

/** What the pullers need from the client: lists by page, and one record by path. */
export type HistoryClient = Pick<PipedriveClient, "pageBatches"> & PipedriveGetOne;

const THREADS_PATH = "/v1/mailbox/mailThreads";
const MESSAGE_PATH = "/v1/mailbox/mailMessages";
const CALLS_PATH = "/v1/callLogs";
const THREAD_PAGE = 50;
const CALL_PAGE = 50;
const TITLE_MAX = 500;
const NAME_MAX = 200;
const NAMES_MAX = 30;

// --- HTML to plain text, keeping links ---

const ANCHOR = /<a\b[^<>]*?\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>]+))[^<>]*>([\s\S]*?)<\/a\s*>/gi;
const escapeText = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/**
 * HTML as plain text with every link kept: `<a href="X">Y</a>` becomes "Y (X)", or just
 * "X" when the label already is the address. The shared htmlToPlainText drops a tag's
 * attributes, so on its own it would lose the address, which is the bug reported on
 * notes. Links are rewritten to text first (escaped, so the second pass decodes each
 * entity once and treats nothing as a tag), then the shared converter does the rest.
 */
export function htmlToTextKeepLinks(html: string | null | undefined): string {
  if (typeof html !== "string" || html === "") return "";
  const withLinks = html.replace(ANCHOR, (_whole, dq?: string, sq?: string, bare?: string, inner = "") => {
    const href = (dq ?? sq ?? bare ?? "").trim();
    const label = htmlToPlainText(inner).text.replace(/\s+/g, " ").trim();
    // Not a real destination (a page anchor, a script): keep only what the reader saw.
    if (!/^(?:https?:|mailto:|tel:)/i.test(decodeBasic(href))) return escapeText(label);
    const target = decodeBasic(href);
    const bareTarget = target.replace(/^(?:mailto:|tel:)/i, "");
    const plain = (v: string) => v.replace(/^https?:\/\//i, "").replace(/\/$/, "").toLowerCase();
    // The label is empty or only repeats the address: show the address once.
    if (label === "" || plain(label) === plain(target) || plain(label) === plain(bareTarget)) return escapeText(bareTarget);
    return `${escapeText(label)} (${escapeText(target)})`;
  });
  return htmlToPlainText(withLinks).text;
}

/** The entities that matter inside an address in an attribute. */
function decodeBasic(text: string): string {
  return text.replace(/&amp;/gi, "&").replace(/&#38;/g, "&").replace(/&quot;/gi, '"').replace(/&#x2f;/gi, "/");
}

// --- Small readers ---

function text(value: unknown): string {
  return typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim() : "";
}

const clipTo = (value: string, max: number) => (value.length > max ? `${value.slice(0, max - 3).trimEnd()}...` : value);
const asRecord = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
const asList = (value: unknown): Record<string, unknown>[] => (Array.isArray(value) ? value.map(asRecord) : []);

type Party = { name: string; email: string; personId: number | null };

function parties(value: unknown): Party[] {
  return asList(value)
    .map((p) => ({
      name: clipTo(text(p.name), NAME_MAX),
      email: clipTo(text(p.email_address ?? p.email), 320),
      personId: refId(p.linked_person_id),
    }))
    .filter((p) => p.name !== "" || p.email !== "");
}

// --- Matching to the app's own records ---

export type Links = { personId: string | null; dealId: string | null; leadId: string | null; organizationId: string | null };

type Hints = {
  /** The Pipedrive ids the entry itself points at. */
  personIds: number[];
  dealId: number | null;
  leadId: string | null;
  /** Counterpart addresses and numbers, normalised to the app's own keys. */
  emailKeys: string[];
  phoneKeys: string[];
};

/**
 * Finds which person, deal, lead and organization an entry belongs to.
 * Order: what Pipedrive itself linked (the exact deal or person), then the email
 * or phone match to a person, then that person's open deal. A deal or lead link
 * from Pipedrive is kept even when the deal is closed; a deal GUESSED from a
 * person is only ever an open one. No deal found still keeps the person.
 * Lookups are remembered for the length of one pull.
 */
export function createLinker(db: Pick<typeof prisma, "salesPerson" | "salesDeal" | "salesLead"> = prisma) {
  const people = new Map<string, Promise<{ id: string; organizationId: string | null } | null>>();
  const deals = new Map<string, Promise<{ id: string; personId: string | null; organizationId: string | null } | null>>();
  const leads = new Map<string, Promise<{ id: string; personId: string | null; organizationId: string | null } | null>>();
  const openDeals = new Map<string, Promise<{ id: string; organizationId: string | null } | null>>();

  const memo = <T>(cache: Map<string, Promise<T>>, key: string, load: () => Promise<T>) => {
    let hit = cache.get(key);
    if (!hit) {
      hit = load();
      cache.set(key, hit);
    }
    return hit;
  };

  const live = { archivedAt: null, mergedIntoId: null };

  async function person(h: Hints) {
    for (const id of h.personIds) {
      const found = await memo(people, `pd:${id}`, () =>
        db.salesPerson.findFirst({ where: { pipedriveId: id, ...live }, select: { id: true, organizationId: true } }),
      );
      if (found) return found;
    }
    for (const key of h.emailKeys) {
      const found = await memo(people, `e:${key}`, () =>
        db.salesPerson.findFirst({
          where: { emailKey: key, ...live },
          orderBy: { createdAt: "asc" },
          select: { id: true, organizationId: true },
        }),
      );
      if (found) return found;
    }
    for (const key of h.phoneKeys) {
      const found = await memo(people, `p:${key}`, () =>
        db.salesPerson.findFirst({
          where: { phoneKey: key, ...live },
          orderBy: { createdAt: "asc" },
          select: { id: true, organizationId: true },
        }),
      );
      if (found) return found;
    }
    return null;
  }

  return async function link(h: Hints): Promise<Links> {
    const out: Links = { personId: null, dealId: null, leadId: null, organizationId: null };

    const linkedDeal =
      h.dealId === null
        ? null
        : await memo(deals, `pd:${h.dealId}`, () =>
            db.salesDeal.findFirst({ where: { pipedriveId: h.dealId! }, select: { id: true, personId: true, organizationId: true } }),
          );
    const linkedLead =
      h.leadId === null
        ? null
        : await memo(leads, `pd:${h.leadId}`, () =>
            db.salesLead.findFirst({ where: { pipedriveId: h.leadId! }, select: { id: true, personId: true, organizationId: true } }),
          );

    const found = await person(h);
    out.personId = found?.id ?? linkedDeal?.personId ?? linkedLead?.personId ?? null;
    let organizationId = found?.organizationId ?? null;

    if (linkedDeal) {
      out.dealId = linkedDeal.id;
      organizationId = linkedDeal.organizationId ?? organizationId;
    } else if (out.personId) {
      const personId = out.personId;
      const open = await memo(openDeals, personId, () =>
        db.salesDeal.findFirst({
          where: { personId, status: "OPEN", archivedAt: null },
          orderBy: { updatedAt: "desc" },
          select: { id: true, organizationId: true },
        }),
      );
      if (open) {
        out.dealId = open.id;
        organizationId = open.organizationId ?? organizationId;
      }
    }
    if (linkedLead) {
      out.leadId = linkedLead.id;
      organizationId = organizationId ?? linkedLead.organizationId;
    }
    out.organizationId = organizationId;
    return out;
  };
}

// --- Mapping one record to a row ---

type Row = {
  kind: "EMAIL" | "CALL";
  occurredAt: Date;
  direction: "INBOUND" | "OUTBOUND";
  title: string;
  body: string;
  fromName: string | null;
  fromEmail: string | null;
  toNames: string[];
  pipedriveId: string;
};

type Mapped = { row: Row; hints: Hints } | { skip: true };

const SKIP = { skip: true } as const;

function idText(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value === "string" && value.trim() !== "") return value.trim();
  return null;
}

/** One mail message (the list entry merged with its detail) as a row. Drafts, and messages with no id or date, are skipped. */
export function mapEmail(message: Record<string, unknown>, threadDealId: number | null = null): Mapped {
  const id = idText(message.id);
  const occurredAt = parseUtc(message.message_time) ?? parseUtc(message.add_time);
  const isDraft = message.draft_flag === true || message.draft_flag === 1;
  if (id === null || occurredAt === null || isDraft) return SKIP;

  const from = parties(message.from);
  const recipients = [...parties(message.to), ...parties(message.cc)];
  const outbound = message.sent_flag === true || message.sent_flag === 1;
  const counterpart = outbound ? recipients : from;
  const subject = clipTo(text(message.subject), TITLE_MAX);
  const body = htmlToTextKeepLinks(typeof message.body === "string" ? message.body : "") || text(message.snippet);

  return {
    row: {
      kind: "EMAIL",
      occurredAt,
      direction: outbound ? "OUTBOUND" : "INBOUND",
      title: subject || "(no subject)",
      body: body.slice(0, NOTE_MAX_CHARS),
      fromName: from[0]?.name || null,
      fromEmail: from[0]?.email || null,
      toNames: recipients.map((p) => p.name || p.email).filter((n) => n !== "").slice(0, NAMES_MAX),
      pipedriveId: `email:${id}`,
    },
    hints: {
      personIds: [refId(message.linked_person_id), ...counterpart.map((p) => p.personId)].filter((n): n is number => n !== null),
      dealId: refId(message.deal_id) ?? threadDealId,
      leadId: leadRef(message.lead_id),
      emailKeys: [...new Set(counterpart.map((p) => emailKey(p.email)).filter((k): k is string => k !== null))],
      phoneKeys: [],
    },
  };
}

function duration(seconds: unknown): string {
  const n = typeof seconds === "number" ? seconds : typeof seconds === "string" ? Number(seconds) : NaN;
  if (!Number.isFinite(n) || n < 0) return "";
  const whole = Math.round(n);
  return `${Math.floor(whole / 60)}m ${whole % 60}s`;
}

/**
 * One call log as a row. Pipedrive's call log has no direction field, so a call is
 * shown as outbound (the call log is for calls a rep made). The summary lines come
 * first and the log's own note follows, untouched except for HTML turning into text.
 */
export function mapCall(call: Record<string, unknown>): Mapped {
  const id = idText(call.id);
  const occurredAt = parseUtc(call.start_time) ?? parseUtc(call.end_time);
  if (id === null || occurredAt === null) return SKIP;

  const outcome = text(call.outcome).replace(/_/g, " ");
  const to = text(call.to_phone_number);
  const from = text(call.from_phone_number);
  const note = htmlToTextKeepLinks(typeof call.note === "string" ? call.note : "");
  const summary = [
    outcome ? `Outcome: ${outcome}` : "",
    duration(call.duration) ? `Duration: ${duration(call.duration)}` : "",
    from ? `From: ${from}` : "",
    to ? `To: ${to}` : "",
  ].filter(Boolean);
  const body = [summary.join("\n"), note].filter(Boolean).join("\n\n");

  return {
    row: {
      kind: "CALL",
      occurredAt,
      direction: "OUTBOUND",
      title: clipTo(text(call.subject), TITLE_MAX) || (outcome ? `Call: ${outcome}` : "Call"),
      body: body.slice(0, NOTE_MAX_CHARS),
      fromName: null,
      fromEmail: null,
      toNames: to ? [to] : [],
      pipedriveId: `call:${id}`,
    },
    hints: {
      personIds: [refId(call.person_id)].filter((n): n is number => n !== null),
      dealId: refId(call.deal_id),
      leadId: leadRef(call.lead_id),
      emailKeys: [],
      phoneKeys: [...new Set([phoneKey(to), phoneKey(from)].filter((k): k is string => k !== null))],
    },
  };
}

// --- Writing ---

type Store = Pick<typeof prisma, "salesHistoryEntry" | "salesPerson" | "salesDeal" | "salesLead">;

/** Writes the mapped rows that are not already there. Returns the counts for them. */
async function save(db: Store, link: ReturnType<typeof createLinker>, mapped: Mapped[]): Promise<HistoryCounts> {
  const counts = emptyCounts();
  const fresh = new Map<string, { row: Row; hints: Hints }>();
  for (const m of mapped) {
    if ("skip" in m) counts.skipped++;
    else if (fresh.has(m.row.pipedriveId)) counts.alreadyHad++;
    else fresh.set(m.row.pipedriveId, m);
  }
  if (fresh.size === 0) return counts;

  const rows: Array<Row & Links> = [];
  for (const { row, hints } of fresh.values()) {
    const links = await link(hints);
    if (links.personId === null) counts.unmatched++;
    rows.push({ ...row, ...links });
  }
  const made = await db.salesHistoryEntry.createMany({ data: rows, skipDuplicates: true });
  counts.stored = made.count;
  counts.alreadyHad += rows.length - made.count;
  return counts;
}

async function existing(db: Store, ids: string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const found = await db.salesHistoryEntry.findMany({ where: { pipedriveId: { in: ids } }, select: { pipedriveId: true } });
  return new Set(found.map((f) => f.pipedriveId));
}

// --- The pullers ---

type PullOptions = {
  client: HistoryClient;
  /** False when the request's time is nearly up: the puller stops at the next page boundary. */
  hasTime: () => boolean;
  db?: Store;
};

/** A "no mailbox" answer: email sync was never on, so there is nothing to read. */
const isNoMailbox = (error: unknown) => error instanceof PipedriveError && (error.status === 403 || error.status === 404);

/**
 * Emails: threads per folder, each thread's messages, each new message's body.
 * Starts at `from` (default: the first folder's first page).
 */
export async function pullPipedriveEmails(
  opts: PullOptions & { from?: Extract<HistoryResume, { phase: "emails" }> },
): Promise<PullResult> {
  const { client, hasTime } = opts;
  const db = opts.db ?? prisma;
  const link = createLinker(db);
  let counts = emptyCounts();

  for (let folder = opts.from?.folder ?? 0; folder < EMAIL_FOLDERS.length; folder++) {
    let batchStart = folder === (opts.from?.folder ?? 0) ? (opts.from?.start ?? 0) : 0;
    try {
      const pages = client.pageBatches<Record<string, unknown>>(THREADS_PATH, {
        style: "offset",
        limit: THREAD_PAGE,
        params: { folder: EMAIL_FOLDERS[folder] },
        resumeAt: batchStart > 0 ? { start: batchStart } : undefined,
      });
      for await (const batch of pages) {
        counts = addCounts(counts, await saveThreads(client, db, link, batch.items));
        if (batch.resumeAt !== null) {
          const next = "start" in batch.resumeAt ? batch.resumeAt.start : 0;
          batchStart = next;
          if (!hasTime()) return { counts, resume: { phase: "emails", folder, start: next }, paused: false };
        }
      }
    } catch (error) {
      if (isNoMailbox(error)) break;
      if (error instanceof PipedriveError && error.status === 429) {
        return { counts, resume: { phase: "emails", folder, start: batchStart }, paused: true };
      }
      throw error;
    }
    if (!hasTime() && folder + 1 < EMAIL_FOLDERS.length) {
      return { counts, resume: { phase: "emails", folder: folder + 1, start: 0 }, paused: false };
    }
  }
  return { counts, resume: null, paused: false };
}

async function saveThreads(
  client: HistoryClient,
  db: Store,
  link: ReturnType<typeof createLinker>,
  threads: Record<string, unknown>[],
): Promise<HistoryCounts> {
  // 1. Every message of every thread on this page (a list call per thread).
  const listed: { message: Record<string, unknown>; threadDealId: number | null }[] = [];
  for (const thread of threads) {
    const threadId = refId(thread.id);
    if (threadId === null) continue;
    const threadDealId = refId(thread.deal_id);
    for await (const messages of client.pageBatches<Record<string, unknown>>(`${THREADS_PATH}/${threadId}/mailMessages`, {
      style: "offset",
    })) {
      for (const message of messages.items) listed.push({ message, threadDealId });
    }
  }

  // 2. Bodies only for messages the app does not have yet.
  const have = await existing(
    db,
    listed.map((l) => idText(l.message.id)).filter((id): id is string => id !== null).map((id) => `email:${id}`),
  );
  const alreadyHad = emptyCounts();
  const mapped: Mapped[] = [];
  for (const { message, threadDealId } of listed) {
    const id = idText(message.id);
    if (id !== null && have.has(`email:${id}`)) {
      alreadyHad.alreadyHad++;
      continue;
    }
    let full = message;
    if (id !== null && message.draft_flag !== true && message.draft_flag !== 1) {
      const detail = await client.getOne(`${MESSAGE_PATH}/${id}`, { include_body: 1 });
      if (detail) full = { ...message, ...detail };
    }
    mapped.push(mapEmail(full, threadDealId));
  }
  return addCounts(alreadyHad, await save(db, link, mapped));
}

/** Call logs: pages of calls, each stored with its note. Starts at `from` (default the first page). */
export async function pullPipedriveCallLogs(
  opts: PullOptions & { from?: Extract<HistoryResume, { phase: "calls" }> },
): Promise<PullResult> {
  const { client, hasTime } = opts;
  const db = opts.db ?? prisma;
  const link = createLinker(db);
  let counts = emptyCounts();
  let batchStart = opts.from?.start ?? 0;

  try {
    const pages = client.pageBatches<Record<string, unknown>>(CALLS_PATH, {
      style: "offset",
      limit: CALL_PAGE,
      resumeAt: batchStart > 0 ? { start: batchStart } : undefined,
    });
    for await (const batch of pages) {
      const ids = batch.items.map((c) => idText(c.id)).filter((id): id is string => id !== null).map((id) => `call:${id}`);
      const have = await existing(db, ids);
      const mapped: Mapped[] = [];
      const skipped = emptyCounts();
      for (const call of batch.items) {
        const id = idText(call.id);
        if (id !== null && have.has(`call:${id}`)) skipped.alreadyHad++;
        else mapped.push(mapCall(call));
      }
      counts = addCounts(counts, addCounts(skipped, await save(db, link, mapped)));
      if (batch.resumeAt !== null) {
        const next = "start" in batch.resumeAt ? batch.resumeAt.start : 0;
        batchStart = next;
        if (!hasTime()) return { counts, resume: { phase: "calls", start: next }, paused: false };
      }
    }
  } catch (error) {
    if (isNoMailbox(error)) return { counts, resume: null, paused: false };
    if (error instanceof PipedriveError && error.status === 429) {
      return { counts, resume: { phase: "calls", start: batchStart }, paused: true };
    }
    throw error;
  }
  return { counts, resume: null, paused: false };
}

/** Emails then calls, as one resumable pull. `resume` null means start from the top. */
export async function pullPipedriveHistory(opts: PullOptions & { resume?: HistoryResume | null }): Promise<PullResult> {
  let counts = emptyCounts();
  const at = opts.resume ?? { phase: "emails" as const, folder: 0, start: 0 };

  if (at.phase === "emails") {
    const emails = await pullPipedriveEmails({ ...opts, from: at });
    counts = addCounts(counts, emails.counts);
    if (emails.resume !== null) return { counts, resume: emails.resume, paused: emails.paused };
    if (!opts.hasTime()) return { counts, resume: { phase: "calls", start: 0 }, paused: false };
  }
  const calls = await pullPipedriveCallLogs({ ...opts, from: at.phase === "calls" ? at : undefined });
  return { counts: addCounts(counts, calls.counts), resume: calls.resume, paused: calls.paused };
}

/**
 * Counts by reading ONE page per list (one per mail folder, and one of calls). It
 * writes nothing. A mailbox that is not turned on counts as none.
 */
export async function countPipedriveHistory(client: HistoryClient): Promise<HistoryFound> {
  const found: HistoryFound = { emailThreads: 0, calls: 0, emailsMore: false, callsMore: false };

  async function firstPage(path: string, limit: number, params: Record<string, string | number> = {}) {
    for await (const batch of client.pageBatches<unknown>(path, { style: "offset", limit, params })) {
      return { count: batch.items.length, more: batch.resumeAt !== null };
    }
    return { count: 0, more: false };
  }

  try {
    for (const folder of EMAIL_FOLDERS) {
      const page = await firstPage(THREADS_PATH, 100, { folder });
      found.emailThreads += page.count;
      found.emailsMore ||= page.more;
    }
  } catch (error) {
    if (!isNoMailbox(error)) throw error;
    found.emailThreads = 0;
    found.emailsMore = false;
  }
  try {
    const page = await firstPage(CALLS_PATH, 50);
    found.calls = page.count;
    found.callsMore = page.more;
  } catch (error) {
    if (!isNoMailbox(error)) throw error;
  }
  return found;
}
