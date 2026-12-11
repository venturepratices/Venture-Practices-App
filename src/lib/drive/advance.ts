import { randomUUID } from "node:crypto";

import { createDatabaseSnapshot, type DatabaseSnapshot } from "../backup";
import {
  elapsedMs,
  healthStep,
  isTimeShort,
  mirrorStep,
  readBack,
  readRuns,
  staleCheck,
  tidy,
  type AlertFn,
  type HealthSummary,
  type MirrorSummary,
  type RetentionSummary,
  type Run,
} from "./advance-steps";
import { alertAdmins } from "./alerts";
import { DatabaseHalfTooSlowError, DuplicateVaultKeyError, EncryptionKeyMissingError, StaleTablePartError, VaultKeyMissingError, runBackupTick, type TickResult } from "./backup-run";
import { createBlobSource } from "./blob-source";
import { DriveConfigError, getDriveConfig } from "./config";
import { CryptoConfigError, VaultKeyFileError, WrongKeyError, parseMasterKey } from "./crypto";
import { DriveAccessError, DriveIntegrityError } from "./errors";
import { dateKey, isRunId } from "./format";
import { createGoogleDriveStore } from "./google-store";
import { takeLease } from "./tick-lease";
import type { BlobSource, DriveStore, RunSummary } from "./types";

export type { MirrorSummary, RetentionSummary } from "./advance-steps";

/**
 * One step of the Google Drive backup, shared by the cron route and the admin
 * "Back up now" action. It uses nothing from a request, so it can run anywhere.
 *
 * Order, and why:
 *  1. Take the tick lease (tick-lease.ts). Two ticks of one vault must never overlap.
 *  2. One backup slice (runBackupTick).
 *  3. Only once the run is finished, still inside the lease and never before the
 *     slice (retention can trash a pool file that a starting backup would reuse), and
 *     only while there is time left (see below): monthly copy and cleanup of the main
 *     vault, the read-back check (09:30 pass), the second vault, then the health check.
 *  4. Release the lease, always.
 *
 * Time: a function may run 60 seconds and the slice alone can use about 45. When the run
 * finishes after more than 20 seconds, the whole of step 3 is put off (`tidyDeferred`) and
 * the caller starts one more link with `tidy: true`, which finds the run finished and does
 * step 3 with a fresh minute. Later steps check the clock too, and put themselves off the
 * same way. A killed function is safe for the data but silent, so the steps never start
 * what they cannot finish.
 */

/** The run finished after this long: the tidy-up is put off to a link of its own. */
const DEFER_TIDY_AFTER_MS = 20_000;
const MIRROR_PREFIX = "GOOGLE_DRIVE_MIRROR";

type Env = Record<string, string | undefined>;

export type AdvanceOptions = {
  /** 0 for a fresh start (cron or button); the number of the link for a chained call. */
  chain: number;
  /**
   * Also read the newest backup back and write verified.json (the 09:30 pass). Chained links
   * do not: a day that only ran as a chain has no verified.json of its own, which the
   * 8-run look-back in advance-steps.ts absorbs.
   */
  verify: boolean;
  /** Pins the run, so a chain that crosses midnight UTC keeps going in the same folder. */
  runId?: string;
  /** This link exists to do the tidy-up a slow link put off: it runs the whole of step 3. */
  tidy?: boolean;
  /**
   * The chain will not start another link that copies after this one (it reached its cap). The tick then
   * finishes the run as partial instead of leaving it for the 09:30 pass, and the tidy-up runs
   * on this link whatever it copied, when this link has the time (under 20 seconds in). A last link that
   * copied for its whole budget cannot: it answers `tidyDeferred`, and the chain adds exactly one more
   * link, a tidy-only link (chain.ts TIDY_LINK_CHAIN), which also has lastLink set and does the tidy-up
   * with a fresh minute. Nothing follows that one.
   */
  lastLink?: boolean;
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
  /** Waits `ms` (the lease's settle delay). Left out: a real timer. */
  sleep?: (ms: number) => Promise<void>;
  /** Left out: process.env. */
  env?: Env;
};

/** Counts and states only: never an error message, a file name, a key or a URL. */
export type AdvanceResult = {
  runId: string;
  status: "in-progress" | "complete" | "partial";
  encrypted: boolean;
  uploaded: number;
  remaining: number;
  /** How many files were left out of the backup. */
  skippedFiles: number;
  /** Null when no cleanup ran (run not finished, a later link of the chain, put off, or the cleanup failed). */
  retention: RetentionSummary | null;
  /** Null when the second vault is off or the run is not finished. */
  mirror: MirrorSummary | null;
  /** Null when no health check ran. */
  health: HealthSummary | null;
  /** True when part of the tidy-up was put off for lack of time: the caller starts a link with `tidy: true`. */
  tidyDeferred: boolean;
};

export type AdvanceSkipped = { skipped: "drive-not-configured" | "tick-in-progress" };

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
  // The tick counts its own limits on the real clock (Date.now), which `deps.now` may not be.
  const tickStartedAt = Date.now();
  const runId = options.runId ?? dateKey(now());

  const primary = deps.primary === undefined ? vaultFromEnv(env) : deps.primary;
  if (!primary) {
    // The route's own warning is easy to miss: in production a missing Drive setup is worth an alert (once per call).
    if (env.VERCEL_ENV === "production") {
      await alert({
        title: "The Google Drive backup is not set up",
        lines: ["This deployment has no Google Drive backup settings, so nothing is being backed up to Drive. Check the GOOGLE_DRIVE_ variables in Vercel."],
      });
    }
    return { skipped: "drive-not-configured" };
  }
  const masterKey = parseMasterKey(env.BACKUP_ENCRYPTION_KEY);

  const lease = await takeLease(primary, runId, deps.holder ?? randomUUID(), now, { sleep: deps.sleep });
  if (!lease) return { skipped: "tick-in-progress" };
  try {
    await primary.checkWritable();
    // The 09:xx pass first looks at how old the newest complete backup is (the in-app alert for a backup that has stopped).
    if (options.chain === 0 && options.verify) await staleCheck(primary, runId, now, alert);
    const tick = await runBackupTick(
      {
        store: primary,
        snapshot: deps.snapshot ?? (() => createDatabaseSnapshot(now())),
        blobs: deps.blobs ?? createBlobSource(env),
        commitSha: env.VERCEL_GIT_COMMIT_SHA?.trim() || null,
        now,
        masterKey,
      },
      // The tick's limits count from the start of THIS call, so the lease's settle delay and the writable
      // check are already spent when it decides how much it can still do.
      { runId, startedAt: tickStartedAt, finish: options.lastLink === true }
    );
    const run: Run = {
      primary,
      masterKey,
      runId: tick.runId,
      now,
      startedAt,
      alert,
      resolveMirror: () => (deps.mirror !== undefined ? deps.mirror : mirrorFromEnv(env)),
    };
    return await afterTick(run, options, tick);
  } finally {
    await lease.release();
  }
}

async function afterTick(run: Run, options: AdvanceOptions, tick: TickResult): Promise<AdvanceResult> {
  const base = {
    runId: tick.runId,
    status: tick.status,
    encrypted: tick.encrypted,
    uploaded: tick.uploaded,
    remaining: tick.remaining,
    skippedFiles: tick.skipped.length,
  };
  const nothing = { retention: null, mirror: null, health: null, tidyDeferred: false };
  if (tick.status === "in-progress") return { ...base, ...nothing };
  // Too little of the minute is left to tidy up safely: a link of its own does it.
  if (elapsedMs(run) > DEFER_TIDY_AFTER_MS) return { ...base, ...nothing, tidyDeferred: true };

  // The full tidy-up runs once per chain: on a fresh start, on the link that finished the run, or
  // on the link a slow one asked for. A later link that only finds the run done just carries
  // the second vault on.
  const full = options.chain === 0 || tick.uploaded > 0 || options.tidy === true || options.lastLink === true;

  let retention: RetentionSummary | null = null;
  let runs: RunSummary[] | null = null;
  let readBackDeferred = false;
  if (full) {
    retention = await tidy(run, run.primary, "main");
    runs = await readRuns(run);
    // The read-back can take most of a minute on its own (it opens sampled files), so it only starts
    // with time to spare. Otherwise the tidy link that is asked for runs it with a fresh minute.
    if (runs && options.verify) {
      if (isTimeShort(run)) readBackDeferred = true;
      else await readBack(run, runs);
    }
  }
  const mirror = await mirrorStep(run);
  let tidyDeferred = mirror.tidyDeferred || readBackDeferred;

  // A link that only carried the second vault on does the health check once that copy has just
  // finished: the first moment the check can judge it, and the last link of such a chain.
  const mirrorFinished = mirror.summary?.status === "complete" || mirror.summary?.status === "nothing-to-do";
  if (!full && mirrorFinished) {
    if (isTimeShort(run)) tidyDeferred = true;
    else runs = await readRuns(run);
  }

  let health: HealthSummary | null = null;
  if (runs) {
    const checked = await healthStep(run, runs, mirror.secondary);
    health = checked.health;
    // While the second vault is still being filled a plain link follows anyway, so a health check put
    // off for lack of time waits for it. Asking for a tidy link as well would make every later link
    // redo the main vault's tidy-up (and send its alerts again).
    if (checked.deferred && mirror.summary?.status !== "in-progress") tidyDeferred = true;
  }
  return { ...base, retention, mirror: mirror.summary, health, tidyDeferred };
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

/** Google Drive did not answer, or answered with an error. The store's own class (private to google-store.ts) is matched by its name. */
const isDriveHttpError = (error: unknown): boolean => error instanceof Error && error.name === "DriveHttpError";

/**
 * Fixed, plain-English lines for an alert. Never the error's own message: it can quote a key or a file name.
 * Every error an operator can act on has its own lines. Not mapped on purpose, because they cannot leave the backup
 * (they are caught where they happen) and would only be bugs: TamperedError, ManifestError, BlobListError; they get the
 * generic line, and the function logs have the rest.
 */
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
  if (error instanceof StaleTablePartError) {
    // One fixed text for every reason the class is thrown (a stale table file, a progress record that cannot
    // be locked, a second same-name copy that cannot be checked, a store with no checksums): the cause is
    // described in general words. No Content manager advice: the stale-part code only updates tiny files in
    // place, which a Contributor can do, and trashes nothing.
    return [
      "An older file in today's backup could not be checked or replaced, so the backup stopped.",
      "Move or trash today's backup folder in the vault by hand, then press Back up now (or wait for the next run).",
    ];
  }
  if (error instanceof DuplicateVaultKeyError) {
    // Only two DIFFERENT key files reach here (byte-identical copies are tolerated by the backup).
    return [
      "The vault holds more than one different key file, so it is not clear which key locks it. Nothing was backed up.",
      // Same rule as the thrown error (backup-run.ts): the right file is the one that matches the newest manifest, which is
      // not always the first one that was made (a retry after a lost answer, or a recreated key, can leave the older one wrong).
      "Open the vault folder in Google Drive and look for extra files named vault-key.json. Do not delete anything until you are sure. Ask your tech helper to open the newest daily folder's manifest.json and keep the vault-key.json whose key id matches its encryption block (the one you made first may be the wrong one). Then move the other out of the vault by hand and press Back up now.",
    ];
  }
  if (error instanceof VaultKeyFileError) {
    return [
      "The vault key file (vault-key.json) is damaged or is not a valid key file, so nothing was backed up.",
      "Do not make a new key. Put back a good copy of vault-key.json from another copy of the vault, or ask your tech helper to rebuild it from any manifest.json in the vault. The backup runbook says how.",
    ];
  }
  if (error instanceof DriveIntegrityError) {
    return [
      "Google Drive stored a file differently from what was sent, or two backups wrote at the same moment, so this run stopped. Nothing was marked finished.",
      "The next run tries again. If it keeps happening, tell your tech helper.",
    ];
  }
  if (isDriveHttpError(error)) {
    return [
      "Google Drive did not answer, or answered with an error, so the backup stopped.",
      "This is usually temporary and the next run tries again. If it keeps happening, check that the backup folder is still shared with the service account.",
    ];
  }
  if (error instanceof DatabaseHalfTooSlowError) {
    return [
      "The database copy did not finish inside its time limit, so the backup stopped on purpose before the function would have been cut off. Nothing was marked finished.",
      "The next backup run starts the database copy again. If this keeps happening it needs a look: Google Drive may be slow, or the database may have outgrown one run.",
    ];
  }
  if (error instanceof CryptoConfigError) {
    return ["BACKUP_ENCRYPTION_KEY is set but is not a usable key (it must be 32 random bytes written as base64), so nothing was backed up."];
  }
  if (error instanceof DriveConfigError) {
    return ["A Google Drive backup setting in Vercel is missing or wrong, so nothing was backed up. Check the GOOGLE_DRIVE_ variables."];
  }
  return ["The backup stopped because of an unexpected problem. The Vercel function logs for /api/cron/backup-to-drive have the details."];
}
