import { runBackupNowAction, scratchRestoreAction, verifyBackupAction } from "@/app/(app)/ops/backups/actions";

/**
 * The only way the Backups page calls its three server actions. Each call is wrapped so that nothing an action
 * throws is ever shown: a person who is not an admin makes an action reject, a practice restore can run out of
 * time on a big database, and the network can drop. All of those become one calm fixed sentence. An answer that
 * is not the shape the page expects is treated the same way, and a message is only shown when it is a short string
 * (the actions only ever return fixed sentences).
 */

export const FAILED = {
  start: "The backup could not be started. Try again in a minute. If it keeps failing, ask your tech helper.",
  check: "The check could not be run just now. Nothing was changed. Try again in a minute.",
  practice:
    "The practice restore did not finish. A big database can run out of time here. Nothing in the live app was changed. You can try again, or run it from the command line.",
};

export const STARTED =
  "The backup has started. It keeps going in the background and can take a minute or two. Refresh this page to see how it went.";

export type Outcome =
  | { kind: "check"; ok: boolean; keyChecked: boolean; problems: string[] }
  | { kind: "practice"; ok: boolean; mismatches: [string, number, number][]; message: string }
  | { kind: "failed"; what: "check" | "practice" };

const MAX_MESSAGE = 300;

function shortText(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "" && value.length <= MAX_MESSAGE;
}

/** Starts the backup. Never throws. `ok` means it started, not that it finished. */
export async function startBackupSafely(): Promise<{ ok: boolean; message: string }> {
  try {
    const result: unknown = await runBackupNowAction();
    const r = result as { ok?: unknown; message?: unknown } | null;
    if (r === null || typeof r !== "object" || typeof r.ok !== "boolean") return { ok: false, message: FAILED.start };
    if (r.ok) return { ok: true, message: shortText(r.message) ? r.message : STARTED };
    return { ok: false, message: shortText(r.message) ? r.message : FAILED.start };
  } catch {
    return { ok: false, message: FAILED.start };
  }
}

/** Checks one backup (a day "2026-12-03" or a month "2026-11"). Never throws and never shows an error's text. */
export async function checkBackupSafely(runId: string): Promise<Outcome> {
  try {
    const r = (await verifyBackupAction(runId)) as { ok?: unknown; keyChecked?: unknown; problems?: unknown } | null;
    if (r && typeof r.ok === "boolean" && typeof r.keyChecked === "boolean" && Array.isArray(r.problems) && r.problems.every(shortText)) {
      return { kind: "check", ok: r.ok, keyChecked: r.keyChecked, problems: r.problems };
    }
  } catch {
    // Fall through to the one calm answer.
  }
  return { kind: "failed", what: "check" };
}

function isMismatch(value: unknown): value is [string, number, number] {
  return Array.isArray(value) && value.length === 3 && typeof value[0] === "string" && typeof value[1] === "number" && typeof value[2] === "number";
}

/** Refills the practice database from one backup. Never throws; a timeout shows the calm failure. */
export async function practiceRestoreSafely(runId: string): Promise<Outcome> {
  try {
    const r = (await scratchRestoreAction(runId)) as { ok?: unknown; mismatches?: unknown; message?: unknown } | null;
    if (r && typeof r.ok === "boolean" && Array.isArray(r.mismatches) && r.mismatches.every(isMismatch) && shortText(r.message)) {
      return { kind: "practice", ok: r.ok, mismatches: r.mismatches, message: r.message };
    }
  } catch {
    // Fall through to the one calm answer.
  }
  return { kind: "failed", what: "practice" };
}
