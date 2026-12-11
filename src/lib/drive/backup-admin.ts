import { DriveConfigError, getDriveConfig } from "./config";
import { CryptoConfigError, WrongKeyError, parseMasterKey } from "./crypto";
import { DriveAccessError } from "./errors";
import { isMonthId, isRunId } from "./format";
import { createGoogleDriveStore } from "./google-store";
import { BackupIntegrityError, EncryptionKeyRequiredError, FutureRunError, UnencryptedBackupError, loadSnapshot, resolveRun, verifyRun } from "./restore";
import { proveScratchSeparate, scratchRefusal, scratchUrl, type LiveReader, type ProbeClient, type SeparateVerdict } from "./scratch-guard";
import type { DriveStore } from "./types";
import { RestoreCountError, restoreSnapshot } from "../restore-snapshot";

/**
 * What the Backups page's three admin actions do (src/app/(app)/ops/backups/actions.ts, which
 * adds the admin check and Next's `after`). Kept out of that file because a "use server" file may
 * only export async functions.
 *
 * The rules, for every function here:
 * - The only text that leaves is a fixed sentence below, a list of table counts, or a problem
 *   sentence that went through redactProblems. A thrown error's own message is never passed on:
 *   it can quote a URL, an upload address, a token, a database address or a key.
 * - A night the restore tool refuses to trust unasked is refused here too, with its own fixed sentence: a plaintext
 *   night while a key is set (notLocked), and a night dated in the future (futureDated). This file never tells the
 *   restore tool to accept either, so a forged unlocked night or a planted future folder cannot be restored from
 *   the page. The check (verifyBackup) only reports a future-dated night; it still reads a plaintext one.
 * - The check path never touches the database. The practice restore refuses (before any Drive
 *   read and before any database client exists) unless scratch-guard.ts agrees, and then, before it
 *   wipes anything, proves by a write-then-look probe that the practice database is not the live one
 *   (the only thing it asks of the live database is two SELECTs).
 */

type Env = Record<string, string | undefined>;

export type VerifyOutcome = { ok: boolean; keyChecked: boolean; problems: string[] };
/** A test replaces how the app's own (live) database client is loaded. */
export type ScratchDeps = { loadLive?: () => Promise<LiveReader> };
export type ScratchOutcome = { ok: boolean; mismatches: [string, number, number][]; message: string };

/** Pool files read at random when the page checks a backup (the nightly check reads 5). Kept small: the page has 60 seconds. */
const VERIFY_SAMPLE_BLOBS = 3;
const MAX_PROBLEMS = 20;
const MAX_PROBLEM_LENGTH = 200;

export const MESSAGES = {
  notSetUp: "Google Drive backup is not set up. Set GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON and GOOGLE_DRIVE_BACKUP_FOLDER_ID in Vercel first.",
  badSettings: "A Google Drive backup setting in Vercel is missing or wrong. Check the GOOGLE_DRIVE_ settings.",
  started: "The backup has started. It runs in the background and can take a minute or two. Refresh this page to see how it went.",
  badRunId: "That is not a backup name. Pick one from the list.",
  badKey: "BACKUP_ENCRYPTION_KEY is set but is not a usable key (it must be 32 random bytes written as base64).",
  wrongKey: "BACKUP_ENCRYPTION_KEY does not open this backup. Use the key that locked it, the one saved in the password manager.",
  keyNeeded: "This backup is locked and BACKUP_ENCRYPTION_KEY is not set, so it cannot be opened.",
  noSuchBackup: "That backup could not be found or was never finished, so it cannot be used.",
  notLocked: "This backup was written before the lock key was set, so it is not locked. Pick a newer night for the practice restore.",
  futureDated: "That backup folder is dated in the future. Pick another night.",
  driveRefused: "Google Drive refused the request. Check that the Drive is still shared with the backup account.",
  unexpected: "The backup could not be read because of an unexpected problem. Try again in a minute.",
  damaged: "The backup failed its check, so nothing was restored. Run the check on it to see what is wrong.",
  sameDatabase:
    "The practice database turned out to be the same database as the live one, so nothing was restored. Point BACKUP_SCRATCH_DATABASE_URL at a separate throwaway database.",
  unproven: "The app could not prove that the practice database is separate from the live one, so nothing was restored.",
  databaseRefused: "The practice database refused the data, so nothing was changed there. Make sure it has the app's tables.",
  countFailed: "The data was written to the practice database, but the final row count could not finish. Do not assume the practice database is empty.",
  restoredOk: "The practice database was refilled from this backup and every table has the same number of rows.",
  restoredDiffers: "The practice database was refilled, but some tables do not have the same number of rows as the backup.",
  checkFailedNoDetail: "The backup failed its check. Run the check from the command line for details.",
  moreProblems: (count: number) => `And ${count} more problem${count === 1 ? "" : "s"}.`,
};

/** "ready" when Drive is set up, otherwise why not. */
export function driveSetup(env: Env = process.env): "ready" | "not-configured" | "bad-settings" {
  try {
    return getDriveConfig(env) ? "ready" : "not-configured";
  } catch {
    return "bad-settings";
  }
}

/** A daily run id (2026-12-03) or a monthly copy id (2026-12): the only things the actions will look up. */
export function isBackupRef(value: unknown): value is string {
  return typeof value === "string" && (isRunId(value) || isMonthId(value));
}

/**
 * Cleans problem sentences for the page. Each sentence names a file and may quote Drive's own
 * error, which can hold a URL, an upload address, a token or a key. So: a sentence that mentions
 * a private key is dropped; a problem about a pooled file becomes a fixed sentence (it names the
 * file's pathname); a parenthesised tail is cut off (it is a thrown error's text); URLs are cut
 * out; any run of 24 or more base64, hex or url-safe characters becomes "[removed]"; a sentence is
 * cut at 200 characters and the list at 20 entries.
 */
export function redactProblems(problems: string[]): string[] {
  const kept: string[] = [];
  for (const problem of problems) {
    if (typeof problem !== "string" || /private key/i.test(problem)) continue;
    const text = scrub(problem);
    if (text !== "") kept.push(text);
  }
  if (kept.length <= MAX_PROBLEMS) return kept;
  return [...kept.slice(0, MAX_PROBLEMS - 1), MESSAGES.moreProblems(kept.length - (MAX_PROBLEMS - 1))];
}

/**
 * A problem about a pooled file starts with its label, "blobs/<store>/<pool file name> (<pathname>)",
 * and both the pool file name and the parentheses hold the file's original pathname (a client's
 * file name, which can have dots, spaces and brackets the 24 character rule would never catch). So
 * such a problem is not cleaned, it is replaced: the label and everything else in it are dropped
 * and one fixed sentence says what kind of problem it was. The kind is read from the earliest
 * known phrase in the text (the real one follows the label; Drive's error text comes later).
 */
const POOL_LABEL = /\bblobs\/(?:main|assets)\//i;
const POOL_PROBLEMS: [RegExp, string][] = [
  [/is missing from the pool folder/i, "A stored file is missing from the pool folder."],
  [/is \d+ bytes but the blob index says/i, "A stored file has the wrong size: it was cut short or changed."],
  [/does not match its checksum/i, "A stored file does not match its checksum: it was damaged or changed."],
  [/failed its authentication check/i, "A stored file failed its authentication check."],
  [/has no encryption details/i, "A stored file has no encryption details, so it cannot be opened."],
  [/could not be read to the end/i, "A stored file could not be read to the end."],
  [/could not be read/i, "A stored file could not be read."],
];
const POOL_PROBLEM_UNKNOWN = "A stored file failed its check.";

function poolProblem(problem: string): string {
  let best: { at: number; sentence: string } | null = null;
  for (const [pattern, sentence] of POOL_PROBLEMS) {
    const at = problem.search(pattern);
    if (at >= 0 && (best === null || at < best.at)) best = { at, sentence };
  }
  return best ? best.sentence : POOL_PROBLEM_UNKNOWN;
}

function scrub(problem: string): string {
  if (POOL_LABEL.test(problem)) return poolProblem(problem);
  const text = problem
    // From the first "(" to the end: that tail holds a thrown error's own text (it can name the account or quote Drive).
    .replace(/\s*\([\s\S]*$/, "")
    .replace(/[a-z][a-z0-9+.-]*:\/\/\S*/gi, "")
    .replace(/\bwww\.\S*/gi, "")
    .replace(/\S*upload_id\S*/gi, "")
    .replace(/[A-Za-z0-9+/=_-]{24,}/g, "[removed]")
    .replace(/\s+/g, " ")
    .trim();
  return text.length > MAX_PROBLEM_LENGTH ? `${text.slice(0, MAX_PROBLEM_LENGTH - 3)}...` : text;
}

/** Checks one backup. Never touches the database. Never throws. */
export async function verifyBackup(ref: unknown, env: Env = process.env): Promise<VerifyOutcome> {
  if (!isBackupRef(ref)) return failed(MESSAGES.badRunId);
  try {
    const { store, masterKey } = openVault(env);
    const report = await verifyRun(store, ref, { masterKey, sampleBlobs: VERIFY_SAMPLE_BLOBS });
    const problems = redactProblems(report.problems);
    // A failed check must always say something, even when every sentence was dropped.
    if (!report.ok && problems.length === 0) problems.push(MESSAGES.checkFailedNoDetail);
    return { ok: report.ok, keyChecked: report.keyChecked, problems };
  } catch (error) {
    if (error instanceof BackupIntegrityError) {
      const problems = redactProblems(error.problems);
      return { ok: false, keyChecked: false, problems: problems.length > 0 ? problems : [MESSAGES.checkFailedNoDetail] };
    }
    return failed(explain(error));
  }
}

/**
 * Checks a backup, refills the practice database from it and compares every table. Refuses first
 * (no Drive read, no database client) unless scratch-guard.ts agrees. Never throws.
 */
export async function scratchRestore(ref: unknown, env: Env = process.env, deps: ScratchDeps = {}): Promise<ScratchOutcome> {
  const refusal = scratchRefusal(env);
  if (refusal !== null) return refuse(refusal);
  if (!isBackupRef(ref)) return refuse(MESSAGES.badRunId);
  const url = scratchUrl(env);
  if (url === null) return refuse(MESSAGES.unexpected);

  try {
    const { store, masterKey } = openVault(env);
    const run = await resolveRun(store, ref);
    const report = await verifyRun(store, run, { masterKey, sampleBlobs: 0 });
    if (!report.ok) return refuse(MESSAGES.damaged);
    const { snapshot } = await loadSnapshot(store, run, { masterKey });

    const { createScratchClient } = await import("./scratch-client");
    const prisma = await createScratchClient(url);
    try {
      // Whatever the addresses say, prove by writing and looking that this is not the live database.
      const verdict = await probeVerdict(prisma, deps.loadLive ?? loadLiveClient);
      if (verdict === "same") return refuse(MESSAGES.sameDatabase);
      if (verdict === "unproven") return refuse(MESSAGES.unproven);
      const result = await restoreSnapshot(prisma, snapshot);
      const ok = result.mismatches.length === 0;
      return { ok, mismatches: result.mismatches, message: ok ? MESSAGES.restoredOk : MESSAGES.restoredDiffers };
    } catch (error) {
      return refuse(error instanceof RestoreCountError ? MESSAGES.countFailed : MESSAGES.databaseRefused);
    } finally {
      await prisma.$disconnect().catch(() => undefined);
    }
  } catch (error) {
    return refuse(explain(error));
  }
}

/** The write-then-look probe (scratch-guard.ts) against the app's own database client, which is loaded only here. Never throws. */
async function probeVerdict(scratch: ProbeClient, loadLive: () => Promise<LiveReader>): Promise<SeparateVerdict> {
  try {
    return await proveScratchSeparate(scratch, await loadLive());
  } catch {
    return "unproven";
  }
}

async function loadLiveClient(): Promise<LiveReader> {
  const { prisma } = await import("@/lib/prisma");
  // Only the read method is handed on, so nothing in the probe can write through this connection.
  return { $queryRaw: (query, ...values) => prisma.$queryRaw(query, ...values) };
}

function failed(problem: string): VerifyOutcome {
  return { ok: false, keyChecked: false, problems: [problem] };
}

function refuse(message: string): ScratchOutcome {
  return { ok: false, mismatches: [], message };
}

/** The Drive store and master key from the environment. Throws when Drive is not set up or the key is unusable. */
function openVault(env: Env): { store: DriveStore; masterKey: Buffer | null } {
  const config = getDriveConfig(env);
  if (!config) throw new NotSetUpError();
  return { store: createGoogleDriveStore(config), masterKey: parseMasterKey(env.BACKUP_ENCRYPTION_KEY) };
}

class NotSetUpError extends Error {}

/** A fixed sentence for an error. Never the error's own message. */
function explain(error: unknown): string {
  if (error instanceof NotSetUpError) return MESSAGES.notSetUp;
  if (error instanceof DriveConfigError) return MESSAGES.badSettings;
  if (error instanceof CryptoConfigError) return MESSAGES.badKey;
  if (error instanceof WrongKeyError) return MESSAGES.wrongKey;
  if (error instanceof EncryptionKeyRequiredError) return MESSAGES.keyNeeded;
  if (error instanceof UnencryptedBackupError) return MESSAGES.notLocked;
  if (error instanceof FutureRunError) return MESSAGES.futureDated;
  if (error instanceof BackupIntegrityError) return MESSAGES.damaged;
  if (error instanceof DriveAccessError) return MESSAGES.driveRefused;
  if (error instanceof Error && /^There is no (daily|monthly) backup |was never finished/.test(error.message)) return MESSAGES.noSuchBackup;
  return MESSAGES.unexpected;
}
