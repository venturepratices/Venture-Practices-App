// The pure parts of the Pipedrive person/organization file pull: reading one row of
// Pipedrive's file list, the pager over that list, deciding what to do with a row, and
// working out a stored type and name. No database, no network of its own (the pager is
// handed a client), so all of it is unit-testable.
//
// The main import (import-files.ts) copies files that sit on deals and leads. This pull
// is for the rest: files that sit on a person or an organization only.

import { PIPEDRIVE_PULL_FILE_MAX_BYTES } from "@/lib/sales/constants";
import type { PageToken, PipedriveClient } from "@/lib/sales/pipedrive/client";
import { leadRef, parseUtc, refId } from "@/lib/sales/pipedrive/map";

export const FILES_PATH = "/v1/files";
/** Pipedrive allows at most 100 files per page of this list. */
export const FILES_PAGE_LIMIT = 100;

/** One entry of Pipedrive's file list, read defensively (any field may be missing or the wrong kind). */
export type PullRow = {
  id: number | null;
  name: string;
  /** The size Pipedrive lists, 0 when it lists none (the real bytes are checked after the download). */
  size: number;
  addedAt: Date | null;
  active: boolean;
  /** Kept on an outside service (Google Drive): there are no bytes to take, only a link. */
  remote: boolean;
  dealId: number | null;
  leadId: string | null;
  personId: number | null;
  orgId: number | null;
  /** Pipedrive's email message id (as text) when the file came in on an email, else null. */
  emailId: string | null;
  activityId: number | null;
  noteId: number | null;
};

/** One line of trimmed text; control characters, direction overrides and lone surrogates become spaces. */
export function plain(value: unknown): string {
  if (typeof value !== "string") return "";
  return value
    .replace(/[\u0000-\u001f\u007f-\u009f‎‏؜‪-‮⁦-⁩]/g, " ")
    .replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function idText(value: unknown): string | null {
  const raw = value !== null && typeof value === "object" ? (value as { value?: unknown }).value : value;
  if (typeof raw === "number" && Number.isInteger(raw) && raw > 0) return String(raw);
  if (typeof raw === "string" && raw.trim() !== "") return raw.trim().slice(0, 200);
  return null;
}

export function readPullRow(raw: Record<string, unknown>): PullRow {
  const size = typeof raw.file_size === "number" && Number.isFinite(raw.file_size) && raw.file_size > 0 ? raw.file_size : 0;
  return {
    id: refId(raw.id),
    name: plain(raw.name) || plain(raw.file_name),
    size,
    addedAt: parseUtc(raw.add_time),
    active: raw.active_flag !== false,
    remote: plain(raw.remote_location) !== "",
    dealId: refId(raw.deal_id),
    leadId: leadRef(raw.lead_id),
    personId: refId(raw.person_id),
    orgId: refId(raw.org_id),
    emailId: idText(raw.email_message_id) ?? idText(raw.mail_message_id),
    activityId: refId(raw.activity_id),
    noteId: refId(raw.note_id),
  };
}

/**
 * The pager. Walks Pipedrive's whole file list (`/v1/files`, 100 a page) and hands back each page
 * with its position in the list, so a caller can save "carry on at file N". `resumeAt` starts
 * partway down the list. Rate limits and retries are the client's job (it waits 1s, 2s, 4s, 8s on a
 * 429 and then pauses the run).
 */
export async function* listAllFiles(
  client: PipedriveClient,
  resumeAt: PageToken | null = null,
): AsyncGenerator<{ page: PullRow[]; pageStart: number; nextPage: PageToken | null }, void, void> {
  let pageStart = resumeAt && "start" in resumeAt ? resumeAt.start : 0;
  const batches = client.pageBatches<Record<string, unknown>>(FILES_PATH, {
    style: "offset",
    limit: FILES_PAGE_LIMIT,
    ...(resumeAt ? { resumeAt } : {}),
  });
  try {
    for await (const batch of batches) {
      const nextPage = batch.resumeAt;
      yield { page: batch.items.map(readPullRow), pageStart, nextPage };
      if (nextPage === null) return;
      pageStart = "start" in nextPage ? nextPage.start : pageStart + batch.items.length;
    }
  } finally {
    await batches.return(undefined);
  }
}

/** How many files the whole list holds, so the screen can say "X of N". One cheap request per 100 files. */
export async function countAllFiles(client: PipedriveClient): Promise<number> {
  let total = 0;
  for await (const batch of listAllFiles(client)) total += batch.page.length;
  return total;
}

// --- Deciding about one row ---

/** Why a file was not pulled. "deleted", "already-pulled" and "on-deal-or-lead" are normal and need no action. */
export type SkipReason =
  | "deleted"
  | "already-pulled"
  | "on-deal-or-lead"
  | "linked-drive"
  | "no-person-or-org"
  | "parent-not-copied"
  | "no-id"
  | "too-big";

/** Reasons the team must act on: each is named in the report. (no-person-or-org and parent-not-copied are no longer produced: those files are saved as orphans.) */
export const ALERT_REASONS: ReadonlySet<SkipReason> = new Set<SkipReason>([
  "linked-drive",
  "no-id",
  "too-big",
]);

export type PullTarget = {
  personId: string | null;
  organizationId: string | null;
  dealId: string | null;
  leadId: string | null;
  ownerId: string;
  /** True when nothing in the app matched: saved anyway so no file is lost. */
  orphan: boolean;
  /** Where Pipedrive had it when nothing matched a person or organization ("email:123", "activity:5", "note:7"), for sorting out later. */
  sourceRef: string | null;
};

export type Decision = { kind: "pull"; target: PullTarget } | { kind: "skip"; reason: SkipReason };

/** An app person or organization a Pipedrive id was matched to. */
export type Matched = { id: string; ownerId: string };

/** Where a file's email, activity or note sits in the app. */
export type Placed = { personId: string | null; organizationId: string | null; dealId: string | null; leadId: string | null };

export type DecideContext = {
  /** Who owns files that match nothing (the admin who started the pull). */
  fallbackOwnerId: string;
  /** SalesHistoryEntry rows by pipedriveId ("email:123"). */
  history: ReadonlyMap<string, Placed>;
  activities: ReadonlyMap<number, Placed>;
  notes: ReadonlyMap<number, Placed>;
  /** Pipedrive file ids that already have a row (the deduper). */
  pulled: ReadonlySet<number>;
  persons: ReadonlyMap<number, Matched>;
  orgs: ReadonlyMap<number, Matched>;
};

/** What to do with one listed file. Order matters: cheapest and most final answers first. */
export function decideRow(row: PullRow, ctx: DecideContext): Decision {
  if (row.id === null) return { kind: "skip", reason: "no-id" };
  if (!row.active) return { kind: "skip", reason: "deleted" };
  if (ctx.pulled.has(row.id)) return { kind: "skip", reason: "already-pulled" };
  // Deal and lead files belong to the main copy.
  if (row.dealId !== null || row.leadId !== null) return { kind: "skip", reason: "on-deal-or-lead" };
  if (row.remote) return { kind: "skip", reason: "linked-drive" };
  if (row.size > PIPEDRIVE_PULL_FILE_MAX_BYTES) return { kind: "skip", reason: "too-big" };

  const person = row.personId === null ? undefined : ctx.persons.get(row.personId);
  const org = row.orgId === null ? undefined : ctx.orgs.get(row.orgId);
  const owner = person ?? org;
  if (owner) {
    return {
      kind: "pull",
      target: {
        personId: person?.id ?? null,
        organizationId: org?.id ?? null,
        dealId: null,
        leadId: null,
        ownerId: owner.ownerId,
        orphan: false,
        sourceRef: null,
      },
    };
  }

  // No person or organization match: try the email, activity or note the file hangs on.
  const sourceRef =
    row.emailId !== null ? `email:${row.emailId}` : row.activityId !== null ? `activity:${row.activityId}` : row.noteId !== null ? `note:${row.noteId}` : null;
  const placed =
    (row.emailId !== null ? ctx.history.get(`email:${row.emailId}`) : undefined) ??
    (row.activityId !== null ? ctx.activities.get(row.activityId) : undefined) ??
    (row.noteId !== null ? ctx.notes.get(row.noteId) : undefined);
  if (placed && (placed.personId || placed.organizationId || placed.dealId || placed.leadId)) {
    return { kind: "pull", target: { ...placed, ownerId: ctx.fallbackOwnerId, orphan: false, sourceRef } };
  }
  // Nothing matched: still saved, as an orphan, so the file is not lost.
  return {
    kind: "pull",
    target: { personId: null, organizationId: null, dealId: null, leadId: null, ownerId: ctx.fallbackOwnerId, orphan: true, sourceRef },
  };
}

/** The plain-words line for a skipped file. */
export const SKIP_TEXT: Record<SkipReason, string> = {
  deleted: "Deleted in Pipedrive.",
  "already-pulled": "Already pulled.",
  "on-deal-or-lead": "Sits on a deal or lead, which the main copy handles.",
  "linked-drive":
    "A Google Drive link, not an uploaded file. Pipedrive holds only the link, so there are no bytes to pull. Open it in Pipedrive and save the file by hand.",
  "no-person-or-org": "Not attached to a person, organization, deal or lead, so there is nowhere to put it. Download it from Pipedrive by hand.",
  "parent-not-copied":
    "Its person or organization was not copied into the app, so there is nowhere to put it. Run the main copy first, or download it from Pipedrive by hand.",
  "no-id": "The file had no usable id in Pipedrive.",
  "too-big": "Over the 25 MB limit. Download it from Pipedrive by hand.",
};

// --- Stored type and name ---

const EXTENSION_TYPES: Record<string, string> = {
  pdf: "application/pdf",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  txt: "text/plain",
  csv: "text/csv",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  zip: "application/zip",
  mp3: "audio/mpeg",
  mp4: "video/mp4",
};

const TYPE_EXTENSIONS: Record<string, string> = Object.fromEntries(
  Object.entries(EXTENSION_TYPES)
    .filter(([ext]) => ext !== "jpeg")
    .map(([ext, type]) => [type, ext]),
);

/** The ending of a file name as 1 to 8 lower-case letters and digits, or null. */
export function extensionOf(name: string): string | null {
  const match = /\.([A-Za-z0-9]{1,8})$/.exec(name);
  return match ? match[1].toLowerCase() : null;
}

/**
 * What to store a file as. Any type is taken. The type Pipedrive's download answered with wins unless
 * it says nothing useful (octet-stream or missing); then the name's ending decides; then
 * application/octet-stream. The extension is the name's own, else the one the type implies, else "bin".
 * The type is only a label for the download header: the file is always sent as an attachment.
 */
export function storedType(name: string, headerType: string | null): { contentType: string; ext: string } {
  const header = (headerType ?? "").split(";")[0].trim().toLowerCase();
  const usable = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/.test(header) && header !== "application/octet-stream";
  const nameExt = extensionOf(name);
  const contentType = (usable ? header : null) ?? (nameExt ? EXTENSION_TYPES[nameExt] : undefined) ?? "application/octet-stream";
  return { contentType, ext: nameExt ?? TYPE_EXTENSIONS[contentType] ?? "bin" };
}
