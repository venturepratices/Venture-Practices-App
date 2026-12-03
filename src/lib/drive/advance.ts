import { randomUUID } from "node:crypto";

import { createDatabaseSnapshot, type DatabaseSnapshot } from "../backup";
import { alertAdmins } from "./alerts";
import { EncryptionKeyMissingError, VaultKeyMissingError, runBackupTick, type TickResult } from "./backup-run";
import { createBlobSource } from "./blob-source";
import { DriveConfigError, getDriveConfig } from "./config";
import { CryptoConfigError, WrongKeyError, parseMasterKey } from "./crypto";
import { DriveAccessError } from "./errors";
import { DAILY_FOLDER, dateKey, isRunId } from "./format";
import { createGoogleDriveStore } from "./google-store";
import { assessHealth, type HealthExtra } from "./health";
import { mirrorTick, type MirrorResult } from "./mirror";
import { verifyRun } from "./restore";
import { applyRetention, promoteMonthly, type RetentionResult } from "./retention";
import { listRuns } from "./runs";
import type { BlobSource, DriveStore, RunSummary } from "./types";

/**
 * One step of the Google Drive backup, shared by the cron route and the admin
 * "Back up now" action. It uses nothing from a request, so it can run anywhere.
 *
 * Order, and why:
 *  1. Take the tick lease (a small file in the run folder). Two ticks of one
 *     vault must never overlap: two first keyed ticks could make different vault
 *     keys, and two snapshots would write the same part names.
 *  2. One backup slice (runBackupTick).
 *  3. Only once the run is finished, still inside the lease and never before the
 *     slice (retention can trash a pool file that a starting backup would reuse):
 *     monthly copy and cleanup of the main vault, the read-back check (09:30 pass),
 *     the second vault, then the health check.
 *  4. Release the lease, always.
 */

const LOCK_FILE = "_tick-lock.json";
const VERIFIED_FILE = "verified.json";
/** A lease younger than this is held. A crashed tick frees its lease by simply getting old. */
const LEASE_MS = 90_000;
/** A function may run 60 seconds; everything after the slice has to end well inside that. */
const CALL_DEADLINE_MS = 50_000;
const MIRROR_BUDGET_MS = 40_000;
/** Less time than this left: the mirror waits for the next link rather than starting. */
const MIRROR_MIN_MS = 5_000;
const VERIFY_SAMPLE_BLOBS = 5;
const MAX_PROBLEMS_KEPT = 50;
/** How many of the newest complete runs are searched for a verified.json. */
const VERIFIED_LOOKBACK_RUNS = 8;
const MIRROR_PREFIX = "GOOGLE_DRIVE_MIRROR";

type Env = Record<string, string | undefined>;
type AlertFn = (message: { title: string; lines: string[] }) => Promise<void>;

export type AdvanceOptions = {
  /** 0 for a fresh start (cron or button); the number of the link for a chained call. */
  chain: number;
  /** Also read the newest backup back and write verified.json (the 09:30 pass). */
  verify: boolean;
  /** Pins the run, so a chain that crosses midnight UTC keeps going in the same folder. */
  runId?: string;
};

export type AdvanceDeps = {
  /** The main vault. `null` means Drive is not configured. Left out: built from the environment. */
  primary?: DriveStore | null;
  /** The second vault. `null` means none. Left out: built from the environment. */
  mirror?: DriveStore | null;
  snapshot?: () => Promise<DatabaseSnapshot>;
  blobs?: BlobSource;
  now?: () => Date;
  alert?: AlertFn;
  /** Names this call in the lease file. */
  holder?: string;
  /** Left out: process.env. */
  env?: Env;
};

export type RetentionSummary = {
  trashedDaily: number;
  trashedMonthly: number;
  trashedPool: number;
  skipped: RetentionResult["skipped"];
  keptUnreadable: number;
};

export type MirrorSummary = { status: MirrorResult["status"] | "failed"; copied: number; remaining: number };

/** Counts and states only: never an error message, a file name, a key or a URL. */
export type AdvanceResult = {
  runId: string;
  status: "in-progress" | "complete" | "partial";
  encrypted: boolean;
  uploaded: number;
  remaining: number;
  /** How many files were left out of the backup. */
  skippedFiles: number;
  /** Null when no cleanup ran (run not finished, a later link of the chain, or the cleanup failed). */
  retention: RetentionSummary | null;
  /** Null when the second vault is off or the run is not finished. */
  mirror: MirrorSummary | null;
  /** Null when no health check ran. */
  health: { status: "ok" | "warning" | "failing"; reasons: string[] } | null;
};

export type AdvanceSkipped = { skipped: "drive-not-configured" | "tick-in-progress" };

type Run = {
  primary: DriveStore;
  masterKey: Buffer | null;
  runId: string;
  options: AdvanceOptions;
  now: () => Date;
  startedAt: number;
  alert: AlertFn;
  resolveMirror: () => DriveStore | null;
};

/**
 * Runs one step. Alerts the admins and rethrows when something throws (the caller
 * decides what to tell its own caller); a throw never leaves the lease held.
 */
export async function advanceBackup(options: AdvanceOptions, deps: AdvanceDeps = {}): Promise<AdvanceResult | AdvanceSkipped> {
  if (options.runId !== undefined && !isRunId(options.runId)) {
    throw new RangeError(`runId must be a real date written like 2026-12-03, not "${options.runId}"`);
  }
  const alert = safeAlert(deps.alert ?? alertAdmins);
  try {
    return await advance(options, deps, alert);
  } catch (error) {
    await alert({ title: "The Google Drive backup failed", lines: failureLines(error) });
    throw error;
  }
}

async function advance(options: AdvanceOptions, deps: AdvanceDeps, alert: AlertFn): Promise<AdvanceResult | AdvanceSkipped> {
  const env = deps.env ?? process.env;
  const now = deps.now ?? (() => new Date());
  const startedAt = now().getTime();
  const runId = options.runId ?? dateKey(now());

  const primary = deps.primary === undefined ? vaultFromEnv(env) : deps.primary;
  if (!primary) return { skipped: "drive-not-configured" };
  const masterKey = parseMasterKey(env.BACKUP_ENCRYPTION_KEY);

  const lease = await takeLease(primary, runId, deps.holder ?? randomUUID(), now);
  if (!lease) return { skipped: "tick-in-progress" };
  try {
    await primary.checkWritable();
    const tick = await runBackupTick(
      {
        store: primary,
        snapshot: deps.snapshot ?? (() => createDatabaseSnapshot(now())),
        blobs: deps.blobs ?? createBlobSource(env),
        commitSha: env.VERCEL_GIT_COMMIT_SHA?.trim() || null,
        now,
        masterKey,
      },
      { runId }
    );
    const run: Run = {
      primary,
      masterKey,
      runId: tick.runId,
      options,
      now,
      startedAt,
      alert,
      resolveMirror: () => (deps.mirror !== undefined ? deps.mirror : mirrorFromEnv(env)),
    };
    return await afterTick(run, tick);
  } finally {
    await lease.release();
  }
}

// ---------------------------------------------------------------------------
// After the slice
// ---------------------------------------------------------------------------

async function afterTick(run: Run, tick: TickResult): Promise<AdvanceResult> {
  const base = {
    runId: tick.runId,
    status: tick.status,
    encrypted: tick.encrypted,
    uploaded: tick.uploaded,
    remaining: tick.remaining,
    skippedFiles: tick.skipped.length,
  };
  if (tick.status === "in-progress") return { ...base, retention: null, mirror: null, health: null };

  // The full tidy-up runs once per chain: on a fresh start, or on the link that finished the
  // run. A later link that only finds the run done just carries the second vault on.
  const full = run.options.chain === 0 || tick.uploaded > 0;

  let retention: RetentionSummary | null = null;
  let runs: RunSummary[] = [];
  if (full) {
    retention = await tidy(run, run.primary, "main");
    runs = await listRuns(run.primary, run.now());
    if (run.options.verify) await readBack(run, runs);
  }
  const { summary: mirror, secondary } = await mirrorStep(run);
  const health = full ? await healthStep(run, runs, secondary) : null;
  return { ...base, retention, mirror, health };
}

/** Monthly copy, then cleanup. Neither may fail the backup that is already safe in Drive. */
async function tidy(run: Run, store: DriveStore, which: "main" | "second"): Promise<RetentionSummary | null> {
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

/** The 09:30 pass: read the newest backup back, record the result in verified.json, alert on a bad one. */
async function readBack(run: Run, runs: RunSummary[]): Promise<void> {
  try {
    const report = await verifyRun(run.primary, "latest", { masterKey: run.masterKey, sampleBlobs: VERIFY_SAMPLE_BLOBS });
    const newest = runs.find((r) => r.kind === "daily" && r.complete);
    if (newest) {
      const record = { verifiedAt: run.now().toISOString(), ok: report.ok, keyChecked: report.keyChecked, problems: report.problems.slice(0, MAX_PROBLEMS_KEPT) };
      await run.primary.upload(newest.folderId, VERIFIED_FILE, Buffer.from(`${JSON.stringify(record, null, 2)}\n`, "utf8"), { mimeType: "application/json" });
    }
    if (!report.ok) {
      const n = report.problems.length;
      await run.alert({
        title: "The backup check found a problem",
        lines: [`The newest backup failed its read-back check: ${n} file${n === 1 ? "" : "s"} did not check out. The file verified.json in that backup's folder lists them.`],
      });
    }
    if (run.masterKey && !report.keyChecked) {
      await run.alert({
        title: "The backup check was only partial",
        lines: ["The newest backup was checked by file size and checksum only, not opened with BACKUP_ENCRYPTION_KEY, so its contents were not tested."],
      });
    }
  } catch {
    await run.alert({
      title: "The backup check could not run",
      lines: ["The newest backup could not be read back and tested. The Vercel function logs for /api/cron/backup-to-drive may say why."],
    });
  }
}

async function mirrorStep(run: Run): Promise<{ summary: MirrorSummary | null; secondary: DriveStore | null }> {
  let secondary: DriveStore | null = null;
  try {
    secondary = run.resolveMirror();
    if (!secondary) return { summary: null, secondary: null };
    const budgetMs = Math.min(MIRROR_BUDGET_MS, CALL_DEADLINE_MS - (run.now().getTime() - run.startedAt));
    if (budgetMs < MIRROR_MIN_MS) return { summary: { status: "in-progress", copied: 0, remaining: 0 }, secondary };
    const result = await mirrorTick({ primary: run.primary, secondary, now: run.now }, { budgetMs });
    if (result.status !== "in-progress") await tidy(run, secondary, "second");
    return { summary: { status: result.status, copied: result.copied, remaining: result.remaining }, secondary };
  } catch (error) {
    await run.alert({
      title: "The second copy of the backups failed",
      lines:
        error instanceof DriveConfigError
          ? ["A setting for the second vault is missing or wrong, or it points at the same folder as the main vault. Check the GOOGLE_DRIVE_MIRROR_ variables in Vercel."]
          : ["The second copy of the backups could not be updated. The main copy is fine. Check the second vault in Google Drive; the Vercel function logs may say more."],
    });
    return { summary: { status: "failed", copied: 0, remaining: 0 }, secondary };
  }
}

async function healthStep(run: Run, runs: RunSummary[], secondary: DriveStore | null): Promise<AdvanceResult["health"]> {
  const extra: HealthExtra = { lastVerifiedAt: await newestVerifiedAt(run.primary, runs) };
  if (secondary) extra.mirror = { configured: true, latestCompleteRunId: await newestCompleteRunId(secondary, run.now()) };

  const health = assessHealth(runs, run.now(), extra);
  if (health.status !== "ok") {
    await run.alert({
      title: health.status === "failing" ? "The Google Drive backup is failing" : "The Google Drive backup needs attention",
      lines: health.reasons,
    });
  }
  return { status: health.status, reasons: health.reasons };
}

/**
 * When a backup was last read back and tested: the newest verifiedAt among the newest complete
 * runs' verified.json files, or null when there is none. The newest run alone would say "never
 * checked" at every 03:30 pass, because that day's check only happens at 09:30.
 */
async function newestVerifiedAt(store: DriveStore, runs: RunSummary[]): Promise<string | null> {
  const newest = runs.filter((r) => r.kind === "daily" && r.complete).slice(0, VERIFIED_LOOKBACK_RUNS);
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
    return (await listRuns(store, now)).find((r) => r.kind === "daily" && r.complete)?.runId ?? null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// The lease
// ---------------------------------------------------------------------------

type Lock = { startedAt: number; holder: string; releasedAt?: number };

/** The lease, or null when another tick holds it (nothing is written then). */
async function takeLease(store: DriveStore, runId: string, holder: string, now: () => Date): Promise<{ release(): Promise<void> } | null> {
  const dailyFolder = await store.ensureFolder(store.rootId, DAILY_FOLDER);
  const runFolder = await store.ensureFolder(dailyFolder, runId);
  const existing = (await store.list(runFolder)).find((e) => !e.isFolder && e.name === LOCK_FILE);
  if (existing && isHeld(parseStartedAt(await store.download(existing.id)), now().getTime())) return null;

  const write = (lock: Lock) => store.upload(runFolder, LOCK_FILE, Buffer.from(JSON.stringify(lock), "utf8"), { mimeType: "application/json" });
  await write({ startedAt: now().getTime(), holder });
  return {
    async release() {
      try {
        // startedAt goes back to the epoch, so the next tick finds the lease long expired.
        await write({ startedAt: 0, holder, releasedAt: now().getTime() });
      } catch {
        console.warn("Drive backup: could not release the tick lease; it expires by itself within 90 seconds");
      }
    },
  };
}

/** The start time in a lock file, or null when the file is not a usable lock (then it counts as expired). */
function parseStartedAt(file: Buffer): number | null {
  try {
    const startedAt = (JSON.parse(file.toString("utf8")) as { startedAt?: unknown }).startedAt;
    return typeof startedAt === "number" && Number.isFinite(startedAt) ? startedAt : null;
  } catch {
    return null;
  }
}

/** Held means younger than the lease. A start time far in the future (clock trouble, a damaged file) is not trusted. */
function isHeld(startedAt: number | null, now: number): boolean {
  if (startedAt === null) return false;
  const age = now - startedAt;
  return age > -LEASE_MS && age < LEASE_MS;
}

// ---------------------------------------------------------------------------
// Environment and alert text
// ---------------------------------------------------------------------------

function vaultFromEnv(env: Env): DriveStore | null {
  const config = getDriveConfig(env);
  return config ? createGoogleDriveStore(config) : null;
}

function mirrorFromEnv(env: Env): DriveStore | null {
  const config = getDriveConfig(env, MIRROR_PREFIX);
  if (!config) return null;
  if (config.folderId === getDriveConfig(env)?.folderId) {
    throw new DriveConfigError("The second vault is set to the same folder as the main vault, so it would not be a second copy.");
  }
  return createGoogleDriveStore(config);
}

/** An alert that fails must never break the backup it reports on. */
function safeAlert(send: AlertFn): AlertFn {
  return async (message) => {
    try {
      await send(message);
    } catch {
      console.warn("Drive backup: an alert could not be sent");
    }
  };
}

/** Fixed, plain-English lines for an alert. Never the error's own message: it can quote a key or a file name. */
function failureLines(error: unknown): string[] {
  if (error instanceof DriveAccessError) return ["Google Drive refused the backup.", error.hint];
  if (error instanceof WrongKeyError) {
    return ["BACKUP_ENCRYPTION_KEY does not open the backup vault, so nothing was backed up. Use the key that locked it (saved in the password manager)."];
  }
  if (error instanceof EncryptionKeyMissingError) {
    return ["The backup vault is locked but BACKUP_ENCRYPTION_KEY is not set in Vercel, so nothing was backed up."];
  }
  if (error instanceof VaultKeyMissingError) {
    return ["The backup vault holds locked files but its vault-key.json is gone, so nothing was backed up. The backup runbook says how to bring it back."];
  }
  if (error instanceof CryptoConfigError) {
    return ["BACKUP_ENCRYPTION_KEY is set but is not a usable key (it must be 32 random bytes written as base64), so nothing was backed up."];
  }
  if (error instanceof DriveConfigError) {
    return ["A Google Drive backup setting in Vercel is missing or wrong, so nothing was backed up. Check the GOOGLE_DRIVE_ variables."];
  }
  return ["The backup stopped because of an unexpected problem. The Vercel function logs for /api/cron/backup-to-drive have the details."];
}
