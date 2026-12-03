import { isRunId, runIdToDate } from "./format";
import { KEEP_DAILY } from "./retention";
import type { RunSummary } from "./types";

/**
 * Is the backup vault in good shape? Pure: give it the runs (from listRuns)
 * and a few facts only the caller knows, and it answers with a status and the
 * reasons. Every reason is a full plain-English sentence because the admin page
 * and the Slack alert show them to a person as they are.
 */

export type BackupHealth = {
  status: "ok" | "warning" | "failing";
  /** The newest complete daily run, or null when there is none. */
  lastCompleteRunId: string | null;
  reasons: string[];
};

export type HealthExtra = {
  /**
   * When the newest backup was last read back and tested (verified.json).
   * Null means never; leave it out when the caller cannot know, and the check is skipped.
   */
  lastVerifiedAt?: string | null;
  /** The second copy of the vault. */
  mirror?: { configured: boolean; latestCompleteRunId: string | null };
};

/** The newest complete backup may be at most this many days old before the vault counts as failing. */
const STALE_AT_DAYS = 3;
/** A backup that has not been checked for longer than this many days is a warning. */
const VERIFY_EVERY_DAYS = 8;
/** The second copy may trail the main one by less than this many days. */
const MIRROR_BEHIND_DAYS = 2;
/** More complete daily runs than this means old ones are not being cleaned up (30 are kept). */
const TIDY_ABOVE = 40;

const MS_PER_DAY = 24 * 60 * 60 * 1000;

export function assessHealth(runs: RunSummary[], now: Date, extra: HealthExtra = {}): BackupHealth {
  const complete = runs
    .filter((r) => r.kind === "daily" && r.complete)
    .sort((a, b) => (a.runId < b.runId ? 1 : a.runId > b.runId ? -1 : 0));
  const newest = complete[0];

  if (!newest) {
    return { status: "failing", lastCompleteRunId: null, reasons: ["There is no complete backup yet."] };
  }

  const failing: string[] = [];
  const warnings: string[] = [];

  if (newest.ageDays >= STALE_AT_DAYS) {
    failing.push(
      `No complete backup in the last 2 days. The newest complete backup is from ${newest.runId}, ${newest.ageDays} days ago.`
    );
  }

  if (newest.manifest?.status === "partial") {
    // The page shows only how many were skipped: the names never reach the browser (a locked vault hides them anyway).
    const skipped = newest.manifest.blobs.skipped.length;
    const files = skipped > 0 ? `${skipped} file${skipped === 1 ? "" : "s"}` : "Some files";
    warnings.push(
      `${files} in the newest backup (${newest.runId}) could not be copied, so it is only partly complete. The Backups page shows how many were skipped, not which ones.`
    );
  }

  if (newest.manifest?.encryption === "none") {
    warnings.push(
      `The newest backup (${newest.runId}) is not locked (not encrypted), so anyone who can open the vault in Google Drive can read it. Set BACKUP_ENCRYPTION_KEY in Vercel to turn locking on.`
    );
  }

  if (extra.lastVerifiedAt !== undefined) {
    const checkedAt = extra.lastVerifiedAt === null ? Number.NaN : Date.parse(extra.lastVerifiedAt);
    if (!Number.isFinite(checkedAt)) {
      warnings.push("The backup has not been checked (read back and tested) yet.");
    } else if (now.getTime() - checkedAt > VERIFY_EVERY_DAYS * MS_PER_DAY) {
      warnings.push(
        `The backup has not been checked (read back and tested) in the last ${VERIFY_EVERY_DAYS} days. The last check was on ${new Date(checkedAt).toISOString().slice(0, 10)}.`
      );
    }
  }

  if (extra.mirror?.configured) {
    const mirrorRunId = extra.mirror.latestCompleteRunId;
    if (mirrorRunId === null || !isRunId(mirrorRunId)) {
      warnings.push("The second copy of the backups has no complete backup yet.");
    } else {
      const behindDays = Math.round((runIdToDate(newest.runId).getTime() - runIdToDate(mirrorRunId).getTime()) / MS_PER_DAY);
      if (behindDays >= MIRROR_BEHIND_DAYS) {
        warnings.push(
          `The second copy of the backups is ${behindDays} days behind: it has ${mirrorRunId}, but the main copy has ${newest.runId}.`
        );
      }
    }
  }

  if (complete.length > TIDY_ABOVE) {
    warnings.push(
      `Old backups are not being tidied up. There are ${complete.length} complete daily backups but only ${KEEP_DAILY} should be kept, so the guardian script is not cleaning up (and the app's own cleanup is not either). Check that the guardian script is still running.`
    );
  }

  return {
    status: failing.length > 0 ? "failing" : warnings.length > 0 ? "warning" : "ok",
    lastCompleteRunId: newest.runId,
    reasons: [...failing, ...warnings],
  };
}
