import { DriveConfigError } from "./config";
import { MANIFEST_FILE, TABLES_FOLDER } from "./format";
import { assessHealth, type HealthExtra } from "./health";
import { mirrorTick, type MirrorResult } from "./mirror";
import { verifyRun } from "./restore";
import { applyRetention, promoteMonthly, type RetentionResult } from "./retention";
import { isFutureRunId, listRuns } from "./runs";
import type { DriveStore, Manifest, RunSummary } from "./types";

/**
 * The steps advanceBackup runs once a backup run is finished (see advance.ts for the order and
 * the reasons). Each step catches its own store failures: the backup is already safe in Drive,
 * so a step that fails alerts the admins and lets the rest go on. Every alert line is fixed
 * text: never an error's own message, a URL or a file name that is not a known part of the run.
 */

export type AlertFn = (message: { title: string; lines: string[] }) => Promise<void>;

/** What the steps work with. */
export type Run = {
  primary: DriveStore;
  masterKey: Buffer | null;
  runId: string;
  now: () => Date;
  /** When this function invocation started. */
  startedAt: number;
  alert: AlertFn;
  resolveMirror: () => DriveStore | null;
};

export type RetentionSummary = {
  trashedDaily: number;
  trashedMonthly: number;
  trashedPool: number;
  skipped: RetentionResult["skipped"];
  keptUnreadable: number;
};

/** `remaining` is -1 when the second vault has not been started yet (its slice was put off). */
export type MirrorSummary = { status: MirrorResult["status"] | "failed"; copied: number; remaining: number };

export type HealthSummary = { status: "ok" | "warning" | "failing"; reasons: string[] };

/** A function may run 60 seconds; this much of it is planned for. */
const FUNCTION_BUDGET_MS = 55_000;
/** The mirror slice ends by here, leaving room for the second vault's tidy-up and the health check. */
const MIRROR_DEADLINE_MS = 50_000;
const MIRROR_BUDGET_MS = 40_000;
/** Less time than this left: the mirror waits for the next link rather than starting. */
const MIRROR_MIN_MS = 5_000;
/** Less time than this left: a step is put off to a later link (tidy=1) instead of risking the kill. */
const MIN_STEP_MS = 8_000;
const VERIFIED_FILE = "verified.json";
const VERIFY_SAMPLE_BLOBS = 5;
/** A pool file bigger than this is left out of the sample: reading it back could use up the minute on its own. */
const VERIFY_SAMPLE_MAX_BYTES = 20 * 1024 * 1024;
const MAX_FILES_LISTED = 20;
const MAX_FILES_IN_ALERT = 5;
/**
 * How many of the newest complete runs are searched for a verified.json. Matches
 * VERIFY_EVERY_DAYS (8) in health.ts, which is not exported, so keep the two in step. Chained
 * links never read back, so a day that only ran as a chain has no verified.json of its own;
 * looking back over several runs absorbs that.
 */
const VERIFIED_LOOKBACK_RUNS = 8;

/** The stale check is given this long; a slow Drive must not delay the backup. */
const STALE_CHECK_MAX_MS = 2_500;
/** The newest complete backup this many days old (whole UTC days) or more is worth an alert before the backup starts. */
const STALE_CHECK_DAYS = 2;
/** The health check calls the vault failing for a stale backup from this many days (STALE_AT_DAYS in health.ts, which is not exported: keep the two in step). */
const HEALTH_FAILING_AFTER_DAYS = 3;

/**
 * The app's own "the backups have stopped" alert. The health check after a finished run can never fire
 * for a run that never finishes (or a database half killed every tick, or Drive missing), so on the 09:xx
 * fresh start, BEFORE the slice, the vault is looked at once: when the newest complete backup is 2 or more
 * days old (or there is none although the vault has earlier run folders) the admins are told. Reuses the health
 * check's own reasons when it calls the vault failing; otherwise a fixed sentence with a count and a date.
 * A run folder dated in the future (isFutureRunId) is never the newest backup: someone with write access to the vault
 * could plant one to make a dead backup look fresh. It is reported here as well, with the health check's own sentence.
 * Never throws and never takes more than STALE_CHECK_MAX_MS: whatever goes wrong is ignored, the backup goes on.
 */
export async function staleCheck(primary: DriveStore, runId: string, now: () => Date, alert: AlertFn): Promise<void> {
  const work = (async () => {
    try {
      const at = now();
      const runs = await listRuns(primary, at);
      const future = runs.some((r) => isFutureRunId(r.runId, at));
      // Today's own run folder (the lease has just made it) is not history: with nothing else the vault was just set up.
      if (!future && runs.every((r) => r.runId === runId)) return;
      const newest = runs.find((r) => r.kind === "daily" && r.complete && !isFutureRunId(r.runId, at));
      const stale = !newest || newest.ageDays >= STALE_CHECK_DAYS;
      if (!future && !stale) return;
      // The health check gets every run, the planted ones too: it is the one that names them.
      const health = assessHealth(runs, at);
      const failing = health.status === "failing" && health.reasons.length > 0;
      const sentence = `The newest complete backup is ${newest?.ageDays ?? "more than a few"} days old (from ${newest?.runId ?? "an unknown day"}), and today's has not finished yet. The backup is being tried again now.`;
      const lines = failing ? [...health.reasons] : [sentence];
      // Between 2 and 3 days the health check does not call a stale backup failing, so a planted folder alone made it fail: say the age too.
      if (future && failing && newest && newest.ageDays >= STALE_CHECK_DAYS && newest.ageDays < HEALTH_FAILING_AFTER_DAYS) lines.push(sentence);
      if (!failing && !stale) return;
      await alert({ title: future ? "The Google Drive backup is failing" : "The Google Drive backup is falling behind", lines });
    } catch {
      // Never fails the backup.
    }
  })();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, STALE_CHECK_MAX_MS);
  });
  try {
    await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export function elapsedMs(run: Pick<Run, "now" | "startedAt">): number {
  return run.now().getTime() - run.startedAt;
}

/** Under 8 seconds of the minute are left: a step that needs time is put off to a later link. */
export const isTimeShort = (run: Run): boolean => FUNCTION_BUDGET_MS - elapsedMs(run) < MIN_STEP_MS;

/** Monthly copy, then cleanup. Neither may fail the backup that is already safe in Drive. */
export async function tidy(run: Run, store: DriveStore, which: "main" | "second"): Promise<RetentionSummary | null> {
  const vault = which === "main" ? "main backup vault" : "second vault";
  try {
    await promoteMonthly(store, run.runId);
  } catch {
    await run.alert({
      title: "Monthly backup copy failed",
      lines: [`The first backup of the month could not be copied into the monthly folder of the ${vault}. It is tried again at the next backup.`],
    });
  }
  try {
    const result = await applyRetention(store, run.now());
    const lines = retentionLines(result, vault);
    // The health check sees only the main vault's folders, so a planted folder in the second vault is reported here.
    if (which === "second" && result.futureRuns.length > 0) {
      lines.push(`A backup folder in the ${vault} is dated in the future. It was left alone and never counted as a backup. Someone may be tampering with the vault; look at it in Drive.`);
    }
    if (lines.length > 0) await run.alert({ title: "Backup cleanup needs attention", lines });
    return {
      trashedDaily: result.trashedDaily.length,
      trashedMonthly: result.trashedMonthly.length,
      trashedPool: result.trashedPool,
      skipped: result.skipped,
      keptUnreadable: result.keptUnreadable.length,
    };
  } catch {
    await run.alert({
      title: "Backup cleanup could not run",
      lines: [`Old backups in the ${vault} could not be cleaned up because Google Drive failed during the cleanup. It is tried again at the next backup.`],
    });
    return null;
  }
}

function retentionLines(result: RetentionResult, vault: string): string[] {
  const lines: string[] = [];
  if (result.skipped === "guard-tripped") {
    lines.push(`Cleanup of old backups in the ${vault} was refused: it would have removed more than one cleanup pass may. Nothing was deleted. Look at the Backups page.`);
  }
  if (result.skipped === "pool-unreadable") {
    lines.push(`Cleanup of old backup files in the ${vault} was skipped because the file list of a backup that is kept could not be read. Nothing was deleted.`);
  }
  const unreadable = result.keptUnreadable.length;
  if (unreadable > 0) {
    lines.push(`${unreadable} backup folder${unreadable === 1 ? "" : "s"} in the ${vault} could not be read, so ${unreadable === 1 ? "it was" : "they were"} kept and not cleaned up.`);
  }
  return lines;
}

/** Every run in the vault, or null (after an alert) when the vault cannot be listed. */
export async function readRuns(run: Run): Promise<RunSummary[] | null> {
  try {
    return await listRuns(run.primary, run.now());
  } catch {
    await run.alert({
      title: "The backup vault could not be read",
      lines: ["The backup finished, but the vault could not be listed afterwards, so the read-back check and the health check were skipped. They run again at the next backup."],
    });
    return null;
  }
}

/**
 * The 09:30 pass: reads the newest complete run back and records the outcome in that run's
 * verified.json. The record holds counts and KNOWN file names only (see problemFiles); the
 * problem sentences of the report are never copied, because they can quote Drive's error text.
 */
export async function readBack(run: Run, runs: RunSummary[]): Promise<void> {
  // A run dated in the future is never the newest backup (isFutureRunId): reading it back would vouch for a planted folder.
  const newest = runs.find((r) => r.kind === "daily" && r.complete && r.manifest !== null && !isFutureRunId(r.runId, run.now()));
  if (!newest?.manifest) return;
  let report: Awaited<ReturnType<typeof verifyRun>>;
  try {
    // By its id, not "latest", so verified.json always describes the run that was actually checked.
    report = await verifyRun(run.primary, newest.runId, { masterKey: run.masterKey, sampleBlobs: VERIFY_SAMPLE_BLOBS, sampleMaxBytes: VERIFY_SAMPLE_MAX_BYTES });
  } catch {
    await run.alert({
      title: "The backup check could not run",
      lines: ["The newest backup could not be read back and tested. The Vercel function logs for /api/cron/backup-to-drive may say why."],
    });
    return;
  }
  const files = problemFiles(newest.manifest, report.problems);

  // The findings go out BEFORE the record is written: a failing upload must never swallow them.
  if (!report.ok) {
    const n = report.problems.length;
    const lines = [`${n} problem${n === 1 ? "" : "s"} in the latest backup.`];
    if (files.length > 0) lines.push(`Files affected: ${files.slice(0, MAX_FILES_IN_ALERT).join(", ")}.`);
    lines.push("Run the check from the Backups page or the command line for details.");
    await run.alert({ title: "The backup check found a problem", lines });
  }
  if (run.masterKey && !report.keyChecked) {
    await run.alert({
      title: "The backup check was only partial",
      lines: ["The newest backup was checked by file size and checksum only, not opened with BACKUP_ENCRYPTION_KEY, so its contents were not tested."],
    });
  }

  const record = {
    verifiedAt: run.now().toISOString(),
    ok: report.ok,
    keyChecked: report.keyChecked,
    checked: report.checked,
    problemCount: report.problems.length,
    files,
  };
  try {
    await run.primary.upload(newest.folderId, VERIFIED_FILE, Buffer.from(`${JSON.stringify(record, null, 2)}\n`, "utf8"), { mimeType: "application/json" });
  } catch {
    // The check ran; only its record is missing. Say so honestly, not "could not run".
    await run.alert({
      title: "The backup check result could not be saved",
      lines: ["The newest backup was checked, but the result could not be written into its folder, so the Backups page will not show it."],
    });
  }
}

/**
 * The names, as they appear in the run's folder, of the files of this run that a problem
 * sentence mentions: the manifest, the blob index and the table parts the manifest lists. A name
 * counts only when a problem contains it exactly. Nothing else from a problem is kept.
 */
function problemFiles(manifest: Manifest, problems: string[]): string[] {
  const known: { match: string; shown: string }[] = [{ match: MANIFEST_FILE, shown: MANIFEST_FILE }];
  if (manifest.blobs.index) known.push({ match: manifest.blobs.index.file, shown: manifest.blobs.index.file });
  for (const table of Object.values(manifest.tables)) {
    for (const part of table.parts) known.push({ match: part.file, shown: `${TABLES_FOLDER}/${part.file}` });
  }
  const found = new Set<string>();
  for (const file of known) if (problems.some((problem) => problem.includes(file.match))) found.add(file.shown);
  return [...found].slice(0, MAX_FILES_LISTED);
}

/**
 * The second vault: one slice of the mirror, then (once it is not mid-way) its monthly copy and
 * cleanup. `tidyDeferred` is true when the minute ran out before that tidy-up.
 */
export async function mirrorStep(run: Run): Promise<{ summary: MirrorSummary | null; secondary: DriveStore | null; tidyDeferred: boolean }> {
  let secondary: DriveStore | null = null;
  try {
    secondary = run.resolveMirror();
    if (!secondary) return { summary: null, secondary: null, tidyDeferred: false };
    const budgetMs = Math.min(MIRROR_BUDGET_MS, MIRROR_DEADLINE_MS - elapsedMs(run));
    if (budgetMs < MIRROR_MIN_MS) return { summary: { status: "in-progress", copied: 0, remaining: -1 }, secondary, tidyDeferred: false };

    const result = await mirrorTick({ primary: run.primary, secondary, now: run.now }, { budgetMs });
    let tidyDeferred = false;
    if (result.status !== "in-progress") {
      if (isTimeShort(run)) tidyDeferred = true;
      else await tidy(run, secondary, "second");
    }
    return { summary: { status: result.status, copied: result.copied, remaining: result.remaining }, secondary, tidyDeferred };
  } catch (error) {
    await run.alert({
      title: "The second copy of the backups failed",
      lines:
        error instanceof DriveConfigError
          ? ["A setting for the second vault is missing or wrong, or it points at the same folder as the main vault. Check the GOOGLE_DRIVE_MIRROR_ variables in Vercel."]
          : ["The second copy of the backups could not be updated. The main copy is fine. Check the second vault in Google Drive; the Vercel function logs may say more."],
    });
    return { summary: { status: "failed", copied: 0, remaining: 0 }, secondary, tidyDeferred: false };
  }
}

/** The health check and its alert. `deferred` is true when the minute ran out before it. */
export async function healthStep(run: Run, runs: RunSummary[], secondary: DriveStore | null): Promise<{ health: HealthSummary | null; deferred: boolean }> {
  if (isTimeShort(run)) return { health: null, deferred: true };
  const extra: HealthExtra = { lastVerifiedAt: await newestVerifiedAt(run.primary, runs, run.now()) };
  if (secondary) extra.mirror = { configured: true, latestCompleteRunId: await newestCompleteRunId(secondary, run.now()) };

  const health = assessHealth(runs, run.now(), extra);
  if (health.status !== "ok") {
    await run.alert({
      title: health.status === "failing" ? "The Google Drive backup is failing" : "The Google Drive backup needs attention",
      lines: health.reasons,
    });
  }
  return { health: { status: health.status, reasons: health.reasons }, deferred: false };
}

/**
 * When a backup was last read back and tested: the newest verifiedAt among the newest complete
 * runs' verified.json files, or null when there is none. The newest run alone would say "never
 * checked" at every 03:30 pass, because that day's check only happens at 09:30.
 */
async function newestVerifiedAt(store: DriveStore, runs: RunSummary[], now: Date): Promise<string | null> {
  // Never a run dated in the future: its verified.json could say any time, and it would push real runs out of the look-back.
  const newest = runs.filter((r) => r.kind === "daily" && r.complete && !isFutureRunId(r.runId, now)).slice(0, VERIFIED_LOOKBACK_RUNS);
  const found = await Promise.all(
    newest.map(async (run): Promise<number | null> => {
      try {
        const file = (await store.list(run.folderId)).find((e) => !e.isFolder && e.name === VERIFIED_FILE);
        if (!file) return null;
        const verifiedAt = (JSON.parse((await store.download(file.id)).toString("utf8")) as { verifiedAt?: unknown }).verifiedAt;
        const time = typeof verifiedAt === "string" ? Date.parse(verifiedAt) : Number.NaN;
        return Number.isFinite(time) ? time : null;
      } catch {
        return null; // a damaged or unreadable file counts as "not checked"
      }
    })
  );
  const times = found.filter((t): t is number => t !== null);
  return times.length > 0 ? new Date(Math.max(...times)).toISOString() : null;
}

async function newestCompleteRunId(store: DriveStore, now: Date): Promise<string | null> {
  try {
    return (await listRuns(store, now)).find((r) => r.kind === "daily" && r.complete && !isFutureRunId(r.runId, now))?.runId ?? null;
  } catch {
    return null;
  }
}
