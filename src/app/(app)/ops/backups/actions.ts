"use server";

import { after } from "next/server";

import { MESSAGES, driveSetup, scratchRestore, verifyBackup } from "@/lib/drive/backup-admin";
import { requireAdmin } from "@/lib/permissions";

/**
 * The admin actions of the Backups page. Each one starts with requireAdmin(), which throws a
 * PermissionError for a non-admin (the caller's promise rejects) before anything else happens.
 * The work is in src/lib/drive/backup-admin.ts; nothing that comes back holds an error's text,
 * a key, a URL or a database address.
 *
 * Time: a "use server" action runs inside the page's `maxDuration` (the page sets 60 seconds), and
 * so does the work scheduled through after(). A practice restore has to finish inside that.
 */

/** Starts one backup step in the background (the same step the cron runs) and answers at once. */
export async function runBackupNowAction(): Promise<{ ok: boolean; message: string }> {
  await requireAdmin();
  const setup = driveSetup();
  if (setup !== "ready") return { ok: false, message: setup === "not-configured" ? MESSAGES.notSetUp : MESSAGES.badSettings };

  after(async () => {
    try {
      // Loaded here, not at the top: it pulls in the database code, which the check path must never load.
      const { advanceBackup } = await import("@/lib/drive/advance");
      // The tick lease inside advanceBackup stops two of these (or one and the cron) from overlapping.
      await advanceBackup({ chain: 0, verify: false });
    } catch (error) {
      // advanceBackup has already alerted the admins. Only the kind of error is logged, never its text.
      console.warn(`The backup started from the Backups page failed (${error instanceof Error ? error.name : "unknown error"})`);
    }
  });
  return { ok: true, message: MESSAGES.started };
}

/** Checks one backup (a daily run "2026-12-03" or a monthly copy "2026-12"). Reads Drive only. */
export async function verifyBackupAction(runId: string): Promise<{ ok: boolean; keyChecked: boolean; problems: string[] }> {
  await requireAdmin();
  return verifyBackup(runId);
}

/**
 * Refills the practice database from a backup and compares every table. Refuses unless
 * BACKUP_SCRATCH_DATABASE_URL is set and is not the live database. `message` says what happened.
 */
export async function scratchRestoreAction(runId: string): Promise<{ ok: boolean; mismatches: [string, number, number][]; message: string }> {
  await requireAdmin();
  return scratchRestore(runId);
}
