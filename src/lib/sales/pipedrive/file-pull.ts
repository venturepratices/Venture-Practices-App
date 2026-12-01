// The one-time Pipedrive file pull for files on people and organizations (the main copy,
// import-files.ts, takes deal and lead files). Pipedrive is switched off soon, so every file
// that sits only on a person or organization is downloaded into the app's private Blob store
// and linked to the matching SalesPerson / SalesOrganization.
//
// How it runs: the screen starts a run (or picks up the one already running) and then calls
// `continue` until it says done. Each call works for up to a deadline, then saves the run: its
// place in Pipedrive's file list, its counts and its report (the manifest). A rate limit (429)
// pauses the run instead of failing it; the client has already retried 1s, 2s, 4s, 8s by then.
//
// Safe to run twice: a file whose Pipedrive id already has a row (SalesFile.pipedriveId is
// unique) is counted as "already pulled" and left alone; a row written a moment earlier by another
// request counts as pulled.
//
// Any file type is taken (the stored type is only a label; downloads are always attachments).
// Nothing is dropped silently: every file the pull cannot take is named in the report.
//
// The store is reached only through the credential the Blob SDK reads itself. The token never
// goes into a log line or an error; a file's name only goes into the report (admins only).

import { createHash, randomUUID } from "node:crypto";

import { del, put } from "@vercel/blob";

import type { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { isPrismaError } from "@/lib/prisma-errors";
import { FILE_PATH_PREFIX, PIPEDRIVE_PULL_FILE_MAX_BYTES } from "@/lib/sales/constants";
import { cleanFileName } from "@/lib/sales/file-rules";
import { fileStorageReady } from "@/lib/sales/files";
import { PipedriveError, type PageToken, type PipedriveClient } from "@/lib/sales/pipedrive/client";
import {
  ALERT_REASONS,
  countAllFiles,
  decideRow,
  listAllFiles,
  SKIP_TEXT,
  storedType,
  type Matched,
  type Placed,
  type PullRow,
  type PullTarget,
  type SkipReason,
} from "@/lib/sales/pipedrive/file-pull-rules";
import type { PullRunView } from "@/lib/sales/pipedrive/file-pull-view";
import { bump, createIssueLog, readCounts, readIssueGroups } from "@/lib/sales/pipedrive/import-state";


const NO_STORAGE = "File storage is not set up, so no more files were pulled.";
const DOWNLOAD_FAILED = "Pipedrive would not give us this file. Try the pull again, or download it from Pipedrive by hand.";
const EMPTY_FILE = "Pipedrive gave an empty file. Try the pull again, or download it from Pipedrive by hand.";
const TOO_BIG_AFTER = "Over the 25 MB limit once downloaded. Download it from Pipedrive by hand.";
const SAVE_FAILED = "Could not save it. Try the pull again.";

// Fixed log lines: no error text, since a database or store error can quote the file's name.
const LOG_PUT_FAILED = "Pipedrive file pull: the file store refused an upload.";
const LOG_SAVE_FAILED = "Pipedrive file pull: saving a pulled file's record failed; removing the stored copy.";
const LOG_CLEANUP_FAILED = "Pipedrive file pull: could not remove a stored copy after a failed save.";

export type PullFileFailure = "no-storage" | "download-failed" | "empty" | "too-big" | "save-failed";
export type PullFileResult = { ok: true } | { ok: false; reason: PullFileFailure };

const refused = (reason: PullFileFailure): PullFileResult => ({ ok: false, reason });

async function removeStoredCopy(pathname: string): Promise<void> {
  try {
    await del(pathname);
  } catch {
    console.error(LOG_CLEANUP_FAILED);
  }
}

/**
 * Downloads one Pipedrive file and stores it on a person and/or an organization. A rate limit (429)
 * is thrown so the run pauses; every other failure comes back as a reason.
 */
export async function pullOneFile(args: {
  client: PipedriveClient;
  file: { id: number; name: string };
  target: PullTarget;
  addedAt: Date;
}): Promise<PullFileResult> {
  const { client, file, target, addedAt } = args;
  if (!fileStorageReady()) return refused("no-storage");

  let download: { bytes: Uint8Array; contentType: string };
  try {
    download = await client.download(`/v1/files/${file.id}/download`);
  } catch (error) {
    if (error instanceof PipedriveError && error.status === 429) throw error;
    return refused("download-failed");
  }
  const { bytes } = download;
  if (bytes.byteLength === 0) return refused("empty");
  // The listed size can be wrong, so the real one decides too.
  if (bytes.byteLength > PIPEDRIVE_PULL_FILE_MAX_BYTES) return refused("too-big");

  const type = storedType(file.name, download.contentType);
  const pathname = `${FILE_PATH_PREFIX}${randomUUID()}.${type.ext}`;
  try {
    await put(pathname, Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), {
      access: "private",
      addRandomSuffix: false,
      allowOverwrite: false,
      contentType: type.contentType,
    });
  } catch {
    console.error(LOG_PUT_FAILED);
    return refused("save-failed");
  }

  try {
    await prisma.salesFile.create({
      data: {
        name: cleanFileName(file.name, type.ext),
        blobPathname: pathname,
        contentType: type.contentType,
        sizeBytes: bytes.byteLength,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        uploadedById: target.ownerId,
        personId: target.personId,
        organizationId: target.organizationId,
        dealId: target.dealId,
        leadId: target.leadId,
        orphan: target.orphan,
        sourceRef: target.sourceRef,
        finalConfirmedAt: addedAt,
        pipedriveId: file.id,
      },
      select: { id: true },
    });
  } catch (error) {
    const alreadyPulled = isPrismaError(error, "P2002");
    if (!alreadyPulled) console.error(LOG_SAVE_FAILED);
    await removeStoredCopy(pathname);
    return alreadyPulled ? { ok: true } : refused("save-failed");
  }
  return { ok: true };
}

// --- The run ---


type Cursor = { start: number; total: number | null };

function readPullCursor(json: unknown): Cursor {
  const raw = json !== null && typeof json === "object" && !Array.isArray(json) ? (json as Record<string, unknown>) : {};
  const start = typeof raw.start === "number" && Number.isInteger(raw.start) && raw.start >= 0 ? raw.start : 0;
  const total = typeof raw.total === "number" && Number.isInteger(raw.total) && raw.total >= 0 ? raw.total : null;
  return { start, total };
}

function statusOf(value: string): PullRunView["status"] {
  return value === "DONE" || value === "FAILED" ? value : "RUNNING";
}

export function toPullRunView(run: {
  id: string;
  status: string;
  cursor: unknown;
  counts: unknown;
  issues: unknown;
  startedAt: Date;
  finishedAt: Date | null;
}): PullRunView {
  const counts = readCounts(run.counts);
  return {
    id: run.id,
    status: statusOf(run.status),
    startedAt: run.startedAt.toISOString(),
    finishedAt: run.finishedAt ? run.finishedAt.toISOString() : null,
    total: readPullCursor(run.cursor).total,
    seen: counts["files.seen"] ?? 0,
    pulled: counts["files.pulled"] ?? 0,
    orphans: counts["files.orphans"] ?? 0,
    skipped: counts["files.skipped"] ?? 0,
    errors: counts["files.errors"] ?? 0,
    counts,
    issues: readIssueGroups(run.issues),
  };
}

/** The latest pull run, or null if there has never been one. Reads the database only. */
export async function loadLatestPullRun(): Promise<PullRunView | null> {
  const run = await prisma.salesFilePullRun.findFirst({ orderBy: { startedAt: "desc" } });
  return run ? toPullRunView(run) : null;
}

/** Starts a pull, or hands back the one already running so pressing Start twice never makes two. */
export async function startFilePull(startedById: string): Promise<{ runId: string; resumed: boolean }> {
  const running = await prisma.salesFilePullRun.findFirst({ where: { status: "RUNNING" }, orderBy: { startedAt: "desc" }, select: { id: true } });
  if (running) return { runId: running.id, resumed: true };
  const run = await prisma.salesFilePullRun.create({
    data: { status: "RUNNING", cursor: { start: 0, total: null }, counts: {}, issues: [], startedById },
    select: { id: true },
  });
  return { runId: run.id, resumed: false };
}

export type ContinueResult = { done: boolean; paused: boolean; run: PullRunView };

function lookup<T extends { pipedriveId: number | null; id: string; ownerId: string; mergedIntoId: string | null }>(
  rows: T[],
): Map<number, Matched> {
  const found = new Map<number, Matched>();
  for (const row of rows) if (row.pipedriveId !== null) found.set(row.pipedriveId, { id: row.mergedIntoId ?? row.id, ownerId: row.ownerId });
  return found;
}

/** One page's lookups: which files are already pulled, and which app people and organizations the rest point at. */
async function pageContext(page: PullRow[], fallbackOwnerId: string) {
  const fileIds = [...new Set(page.flatMap((row) => (row.id === null ? [] : [row.id])))];
  const personIds = [...new Set(page.flatMap((row) => (row.personId === null ? [] : [row.personId])))];
  const orgIds = [...new Set(page.flatMap((row) => (row.orgId === null ? [] : [row.orgId])))];
  const emailKeys = [...new Set(page.flatMap((row) => (row.emailId === null ? [] : [`email:${row.emailId}`])))];
  const activityIds = [...new Set(page.flatMap((row) => (row.activityId === null ? [] : [row.activityId])))];
  const noteIds = [...new Set(page.flatMap((row) => (row.noteId === null ? [] : [row.noteId])))];
  const placeSelect = { personId: true, organizationId: true, dealId: true, leadId: true } as const;
  const [pulledRows, people, orgs, historyRows, activityRows, noteRows] = await Promise.all([
    fileIds.length ? prisma.salesFile.findMany({ where: { pipedriveId: { in: fileIds } }, select: { pipedriveId: true } }) : [],
    personIds.length
      ? prisma.salesPerson.findMany({ where: { pipedriveId: { in: personIds } }, select: { id: true, pipedriveId: true, ownerId: true, mergedIntoId: true } })
      : [],
    orgIds.length
      ? prisma.salesOrganization.findMany({ where: { pipedriveId: { in: orgIds } }, select: { id: true, pipedriveId: true, ownerId: true, mergedIntoId: true } })
      : [],
    emailKeys.length ? prisma.salesHistoryEntry.findMany({ where: { pipedriveId: { in: emailKeys } }, select: { pipedriveId: true, ...placeSelect } }) : [],
    activityIds.length ? prisma.salesActivity.findMany({ where: { pipedriveId: { in: activityIds } }, select: { pipedriveId: true, personId: true, dealId: true, leadId: true } }) : [],
    noteIds.length ? prisma.salesNote.findMany({ where: { pipedriveId: { in: noteIds } }, select: { pipedriveId: true, ...placeSelect } }) : [],
  ]);
  const placedBy = <K extends string | number>(
    rows: { pipedriveId: K | null; personId: string | null; organizationId?: string | null; dealId: string | null; leadId: string | null }[],
  ) => {
    const found = new Map<K, Placed>();
    for (const r of rows) {
      if (r.pipedriveId === null) continue;
      found.set(r.pipedriveId, { personId: r.personId, organizationId: r.organizationId ?? null, dealId: r.dealId, leadId: r.leadId });
    }
    return found;
  };
  return {
    fallbackOwnerId,
    history: placedBy<string>(historyRows),
    activities: placedBy<number>(activityRows),
    notes: placedBy<number>(noteRows),
    pulled: new Set(pulledRows.flatMap((row) => (row.pipedriveId === null ? [] : [row.pipedriveId]))),
    persons: lookup(people),
    orgs: lookup(orgs),
  };
}

/**
 * Carries a RUNNING pull forward until `deadline`, saving after every file. Pipedrive's rate limit
 * pauses the run (`paused: true`); a refusal from Pipedrive while listing fails it with a plain-words
 * issue; any other error is thrown and the run stays RUNNING at its last saved place.
 */
export async function continueFilePull(args: {
  runId: string;
  client: PipedriveClient;
  deadline: Date;
  now?: () => Date;
}): Promise<ContinueResult> {
  const { runId, client, deadline } = args;
  const now = args.now ?? (() => new Date());
  const run = await prisma.salesFilePullRun.findUnique({ where: { id: runId } });
  if (!run) throw new Error("That file pull was not found.");
  if (run.status !== "RUNNING") throw new Error("This file pull is not running, so it cannot continue.");

  const cursor = readPullCursor(run.cursor);
  const counts = readCounts(run.counts);
  const issues = createIssueLog(readIssueGroups(run.issues), counts.issuesDropped ?? 0);
  let version = run.updatedAt;
  let lost = false;
  let status: PullRunView["status"] = "RUNNING";
  let finishedAt: Date | null = null;

  const view = (): PullRunView =>
    toPullRunView({ id: runId, status, cursor, counts, issues: issues.groups, startedAt: run.startedAt, finishedAt });

  /** Saves the run, but only if nobody else has since; false means another request took over, so stop. */
  async function save(finish?: { status: "DONE" | "FAILED" }): Promise<boolean> {
    if (lost) return false;
    if (issues.dropped > 0) counts.issuesDropped = issues.dropped;
    const at = new Date(Math.max(now().getTime(), version.getTime() + 1));
    const saved = await prisma.salesFilePullRun.updateMany({
      where: { id: runId, status: "RUNNING", updatedAt: version },
      data: {
        cursor: cursor as unknown as Prisma.InputJsonValue,
        counts,
        issues: issues.groups as unknown as Prisma.InputJsonValue,
        updatedAt: at,
        ...(finish ? { status: finish.status, finishedAt: at } : {}),
      },
    });
    if (saved.count === 0) {
      lost = true;
      return false;
    }
    version = at;
    if (finish) {
      status = finish.status;
      finishedAt = at;
    }
    return true;
  }

  const outOfTime = () => now().getTime() >= deadline.getTime();
  const result = (paused: boolean): ContinueResult => ({ done: status !== "RUNNING", paused, run: view() });

  // Claims the run: if another request saved it since it was read, that one carries on and this one stops.
  if (!(await save())) return result(false);

  try {
    // The size of the whole list, once, so the screen can say "X of N".
    if (cursor.total === null) {
      cursor.total = await countAllFiles(client);
      if (!(await save())) return result(false);
    }

    const resumeAt: PageToken | null = cursor.start > 0 ? { start: cursor.start } : null;
    for await (const { page, pageStart, nextPage } of listAllFiles(client, resumeAt)) {
      if (outOfTime()) return result(false);
      const context = await pageContext(page, run.startedById);

      let noStorage = false;
      for (let index = 0; index < page.length; index++) {
        const row = page[index];
        const nextStart = pageStart + index + 1;
        const place = (): void => {
          cursor.start = nextStart;
        };

        const tally = (kind: "pulled" | "skipped" | "errors", reason?: string, issue?: { message: string; exact: boolean }) => {
          bump(counts, "files.seen");
          bump(counts, `files.${kind}`);
          if (reason) bump(counts, `skip.${reason}`);
          if (issue) issues.add({ phase: "files", pipedriveId: row.id, message: issue.message }, { exact: issue.exact });
          place();
        };
        const named = (message: string) => ({
          message: `File "${shown(row.name) || "unnamed file"}": ${message}`,
          exact: true,
        });

        const decision = decideRow(row, context);
        if (decision.kind === "skip") {
          const reason: SkipReason = decision.reason;
          tally("skipped", reason, ALERT_REASONS.has(reason) ? named(SKIP_TEXT[reason]) : undefined);
          continue;
        }

        // Each pull can take seconds, so the time is checked before each one; this file's place stays saved.
        if (outOfTime()) {
          await save();
          return result(false);
        }

        const outcome = await pullOneFile({
          client,
          file: { id: row.id as number, name: row.name },
          target: decision.target,
          addedAt: row.addedAt ?? run.startedAt,
        });
        if (outcome.ok) {
          if (decision.target.orphan) bump(counts, "files.orphans");
          tally("pulled");
        } else if (outcome.reason === "no-storage") {
          // Nothing can be stored, so one issue and no more tries (not one issue per file).
          issues.add({ phase: "files", pipedriveId: null, message: NO_STORAGE }, { exact: true });
          noStorage = true;
          break;
        } else if (outcome.reason === "too-big") {
          tally("skipped", "too-big", named(TOO_BIG_AFTER));
        } else {
          const message = outcome.reason === "empty" ? EMPTY_FILE : outcome.reason === "save-failed" ? SAVE_FAILED : DOWNLOAD_FAILED;
          tally("errors", outcome.reason, named(message));
        }
        // Saved after every file: a chunk that dies loses no pulled file's count or place.
        if (!(await save())) return result(false);
      }

      if (noStorage) {
        await save({ status: "FAILED" });
        return result(false);
      }
      cursor.start = nextPage && "start" in nextPage ? nextPage.start : pageStart + page.length;
      if (!(await save())) return result(false);
    }
  } catch (error) {
    if (!(error instanceof PipedriveError)) throw error;
    if (error.status === 429) {
      await save();
      return result(true);
    }
    // The client's messages never carry the token, a URL or a query string.
    issues.add({ phase: "files", pipedriveId: null, message: `The pull stopped: ${error.message}` }, { exact: true });
    await save({ status: "FAILED" });
    return result(false);
  }

  await save({ status: "DONE" });
  return result(false);
}

/** Text for a sentence: no double quotes (they mark the quoted part), short enough not to flood the report. */
function shown(text: string): string {
  const flat = text.replace(/"/g, "'");
  const chars = [...flat];
  return chars.length > 80 ? `${chars.slice(0, 80).join("").trimEnd()}...` : flat;
}
