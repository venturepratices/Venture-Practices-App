import {
  BLOBS_FOLDER,
  DAILY_FOLDER,
  MANIFEST_FILE,
  MONTHLY_FOLDER,
  POOL_REFS_FILE,
  isMonthId,
  isRunId,
  monthKey,
  runIdToDate,
} from "./format";
import { isFutureRunId, listRuns, manifestBelongsToRun, readManifestOrNull, readManifestState } from "./runs";
import type { DriveStore, Manifest } from "./types";

/**
 * Which backups to keep and which to throw away. Retention is where a bug or a
 * thief can destroy backups, so the plan is a pure function, the one pass that
 * acts on it is capped (the mass-deletion guard), and "deleting" only ever
 * means Drive's trash, which is recoverable.
 *
 * Normally the app's Drive role cannot trash at all (`capabilities().canTrash`
 * is false) and the guardian script in the owner's Google account runs this
 * same plan instead. The app only trashes when its role allows it.
 */

/** Complete daily runs kept. */
export const KEEP_DAILY = 30;
/** Monthly copies kept. */
export const KEEP_MONTHLY = 12;
/** The newest this many complete daily runs are never trashed, whatever the settings say. */
export const NEWEST_DAILY_FLOOR = 7;
/** An unfinished run is left alone while it is this many days old or younger (it may still be running or be resumed). */
export const UNFINISHED_GRACE_DAYS = 3;
/** One pass never trashes more than this many daily runs, monthly copies or pool files. */
export const MAX_TRASH_DAILY = 2;
export const MAX_TRASH_MONTHLY = 1;
export const MAX_TRASH_POOL = 200;
/** A pool file younger than this is never trashed: a run that is still being written has not listed it yet. */
export const POOL_GRACE_DAYS = 3;

const MS_PER_DAY = 24 * 60 * 60 * 1000;
/** How many Drive calls one step makes at the same time (a tick has about 40 seconds). */
const CALLS_AT_ONCE = 6;

export type RetentionPlanInput = {
  daily: { id: string; complete: boolean; ageDays: number }[];
  monthly: string[];
  /** The current time in milliseconds. Needed to tell a folder dated in the future from a real one, and to age the monthly copies. */
  nowMs: number;
  keepDaily?: number;
  keepMonthly?: number;
};

export type RetentionPlan = {
  deleteDaily: string[];
  deleteMonthly: string[];
  /** Run ids and month ids, newest first, dated in the future (see isFutureRunId). Ignored by the plan: never kept, counted or deleted. */
  futureRuns: string[];
};

/**
 * What to delete, newest first. Pure: no store, no clock.
 *
 * - Names that are not a real YYYY-MM-DD (daily) or YYYY-MM (monthly) are
 *   ignored: they are never listed and never counted.
 * - An unfinished daily run is deleted only once it is older than
 *   UNFINISHED_GRACE_DAYS, and never counts toward the number kept.
 * - Of the complete daily runs the newest `keepDaily` (30) are kept, and never
 *   fewer than NEWEST_DAILY_FLOOR, so the newest complete run can never be
 *   planned for deletion.
 * - The newest `keepMonthly` (12) monthly copies are kept.
 * - A run id listed twice (two same-name folders in Drive) is one run, complete
 *   if either copy is.
 * - A run or month dated in the future (isFutureRunId) is ignored: someone who
 *   can only add folders could plant fake "newest" runs to push the real ones
 *   out of the keep window. It is never kept, counted, or deleted, and is
 *   returned in `futureRuns` so the caller can report it.
 * - Defense in depth: a complete daily run is deleted only when it is past the
 *   keep count AND at least that many days old, and a monthly copy only when it
 *   is past the keep count AND its month is at least that many months before the
 *   current one. A fake that fills a gap in the dates can therefore only make
 *   real runs live longer, never shorter.
 */
export function planRetention(input: RetentionPlanInput): RetentionPlan {
  if (typeof input.nowMs !== "number" || !Number.isFinite(input.nowMs)) throw new RangeError("planRetention needs the current time (nowMs)");
  const now = new Date(input.nowMs);
  const keepDaily = Math.max(wholeCount(input.keepDaily, KEEP_DAILY), NEWEST_DAILY_FLOOR);
  const keepMonthly = wholeCount(input.keepMonthly, KEEP_MONTHLY);

  const futureRuns = new Set<string>();
  const dailyById = new Map<string, { complete: boolean; ageDays: number }>();
  for (const run of input.daily) {
    if (!isRunId(run.id)) continue;
    if (isFutureRunId(run.id, now)) {
      futureRuns.add(run.id);
      continue;
    }
    const seen = dailyById.get(run.id);
    dailyById.set(run.id, {
      complete: (seen?.complete ?? false) || run.complete,
      ageDays: seen ? Math.min(seen.ageDays, run.ageDays) : run.ageDays,
    });
  }

  const deleteDaily: string[] = [];
  const completeIds: string[] = [];
  for (const [id, run] of dailyById) {
    if (run.complete) completeIds.push(id);
    else if (run.ageDays > UNFINISHED_GRACE_DAYS) deleteDaily.push(id);
  }
  deleteDaily.push(
    ...completeIds
      .sort(newestFirst)
      .slice(keepDaily)
      .filter((id) => (dailyById.get(id)?.ageDays ?? 0) >= keepDaily)
  );

  const months: string[] = [];
  for (const id of new Set(input.monthly.filter(isMonthId))) {
    if (isFutureRunId(id, now)) futureRuns.add(id);
    else months.push(id);
  }
  const deleteMonthly = months
    .sort(newestFirst)
    .slice(keepMonthly)
    .filter((id) => monthsBefore(id, now) >= keepMonthly);

  return { deleteDaily: deleteDaily.sort(newestFirst), deleteMonthly, futureRuns: [...futureRuns].sort(newestFirst) };
}

/** Whole months from the month id to the current UTC month (0 for this month). */
function monthsBefore(monthId: string, now: Date): number {
  return now.getUTCFullYear() * 12 + now.getUTCMonth() - (Number(monthId.slice(0, 4)) * 12 + Number(monthId.slice(5, 7)) - 1);
}

export type RetentionResult = {
  /** Run ids (not folder ids) of the daily runs moved to Drive's trash. */
  trashedDaily: string[];
  /** Month ids of the monthly copies moved to Drive's trash. */
  trashedMonthly: string[];
  /** How many pool files were moved to Drive's trash. */
  trashedPool: number;
  /**
   * Run ids and month ids, newest first, of folders left alone because they
   * look unfinished or old but hold a manifest.json that could not be read (a
   * newer format version, a damaged file). Their data is there, so they are
   * kept and reported, never trashed as "unfinished". Empty when there are none.
   */
  keptUnreadable: string[];
  /**
   * Run ids and month ids, newest first, of folders dated in the future (isFutureRunId): a real backup never is,
   * so someone may be tampering with the vault. They are ignored (never kept as a backup, never trashed). Empty
   * when there are none, and when the role cannot trash (that pass does not look at the folders).
   */
  futureRuns: string[];
  /**
   * Why part of the pass did not happen, or null when nothing was held back.
   * `no-permission`: the app's Drive role cannot trash (the guardian script does it).
   * `guard-tripped`: the plan was larger than one pass may do, so that part was refused.
   * `pool-unreadable`: a retained run's pool-refs.json is missing or unreadable, so no pool file was trashed.
   */
  skipped: "no-permission" | "pool-unreadable" | "guard-tripped" | null;
};

/**
 * One retention pass: trashes the daily and monthly folders the plan names,
 * then the pool files no retained run lists. Refuses (trashing NOTHING) when
 * the plan is bigger than one pass may do. Store failures are not caught.
 *
 * Monthly copies without a valid manifest (a promotion still being finished)
 * neither count toward the 12 nor are trashed, so an unfinished copy can never
 * push a good month out.
 *
 * "Not complete" is not the same as "unfinished". listRuns calls a run not
 * complete when manifest.json is absent AND when it is present but fails to
 * parse (a newer app version wrote it, the validator was tightened, one file is
 * damaged) AND when it names another run (copied in from elsewhere, see
 * manifestBelongsToRun). Only the first is unfinished work. THE RULE (the guardian script
 * mirrors it): an unfinished daily run is trashed only when its folder has NO
 * manifest.json file at all; a present-but-unreadable one is kept and reported
 * in `keptUnreadable`, and its pool files stay protected. The check runs
 * BEFORE the guard count, so such a run can neither be trashed nor use up the
 * guard, and a failed folder listing fails the whole pass before anything is
 * trashed (fail closed).
 */
export async function applyRetention(store: DriveStore, now: Date): Promise<RetentionResult> {
  const { canTrash } = await store.capabilities();
  if (!canTrash) return { trashedDaily: [], trashedMonthly: [], trashedPool: 0, skipped: "no-permission", keptUnreadable: [], futureRuns: [] };

  const listed = await listRuns(store, now);
  // Folders dated in the future are set aside first: nothing below ever keeps, counts, reads or trashes them.
  const futureRuns = [...new Set(listed.filter((r) => isFutureRunId(r.runId, now)).map((r) => r.runId))].sort(newestFirst);
  const runs = listed.filter((r) => !isFutureRunId(r.runId, now));
  const plan = planRetention({
    nowMs: now.getTime(),
    daily: runs.filter((r) => r.kind === "daily").map((r) => ({ id: r.runId, complete: r.complete, ageDays: r.ageDays })),
    monthly: runs.filter((r) => r.kind === "monthly" && r.complete).map((r) => r.runId),
  });

  // Folders that are not complete: those the plan wants to delete as unfinished, and every
  // incomplete monthly copy. One folder listing each says which hold an unreadable manifest.json.
  const plannedDaily = new Set(plan.deleteDaily);
  const suspects = runs.filter((r) => !r.complete && (r.kind === "monthly" || plannedDaily.has(r.runId)));
  const unreadable = (await mapInBatches(suspects, async (run) => ((await hasManifestFile(store, run.folderId)) ? run : null))).filter(
    (run) => run !== null
  );
  const unreadableFolders = new Set(unreadable.map((r) => r.folderId));
  const unreadableDaily = new Set(unreadable.filter((r) => r.kind === "daily").map((r) => r.runId));
  const keptUnreadable = [...new Set(unreadable.map((r) => r.runId))].sort(newestFirst);

  // Only what will really be trashed counts against the guard.
  const deleteDaily = plan.deleteDaily.filter((id) => !unreadableDaily.has(id));
  const deleteMonthly = plan.deleteMonthly;

  if (deleteDaily.length > MAX_TRASH_DAILY || deleteMonthly.length > MAX_TRASH_MONTHLY) {
    return { trashedDaily: [], trashedMonthly: [], trashedPool: 0, skipped: "guard-tripped", keptUnreadable, futureRuns };
  }

  const dailyDoomed = new Set(deleteDaily);
  const monthlyDoomed = new Set(deleteMonthly);
  const isDoomed = (r: { kind: "daily" | "monthly"; runId: string; complete: boolean }) =>
    r.kind === "daily" ? dailyDoomed.has(r.runId) : r.complete && monthlyDoomed.has(r.runId);

  for (const run of runs) {
    if (isDoomed(run)) await store.trash(run.folderId);
  }
  const done = { trashedDaily: deleteDaily, trashedMonthly: deleteMonthly, keptUnreadable, futureRuns };

  // A run that is still being written has uploaded pool files that no complete
  // run lists yet. Leave the whole pool alone until it finishes or is given up on.
  if (runs.some((r) => r.kind === "daily" && !r.complete && r.ageDays <= UNFINISHED_GRACE_DAYS)) {
    return { ...done, trashedPool: 0, skipped: null };
  }

  // Every run that stays: the complete ones, and the kept unreadable ones (their files must stay restorable).
  const retained = runs.filter((r) => unreadableFolders.has(r.folderId) || (r.complete && !isDoomed(r)));
  // With nothing retained there is nothing saying which pool files are in use.
  if (retained.length === 0) return { ...done, trashedPool: 0, skipped: null };

  const referenced = new Set<string>();
  const lists = await mapInBatches(retained, (run) => readPoolRefs(store, run.folderId));
  for (const refs of lists) {
    if (refs === null) return { ...done, trashedPool: 0, skipped: "pool-unreadable" };
    for (const ref of refs) referenced.add(ref);
  }

  const trashable = await findUnreferencedPoolFiles(store, referenced, now);
  if (trashable.length > MAX_TRASH_POOL) return { ...done, trashedPool: 0, skipped: "guard-tripped" };

  await mapInBatches(trashable, (id) => store.trash(id));
  return { ...done, trashedPool: trashable.length, skipped: null };
}

/** True when the folder holds a FILE named manifest.json (a folder of that name does not count), readable or not. A failed listing is not caught. */
async function hasManifestFile(store: DriveStore, folderId: string): Promise<boolean> {
  return (await store.list(folderId)).some((e) => !e.isFolder && e.name === MANIFEST_FILE);
}

/**
 * Copies the daily run `runId` into `monthly/<its month>/`, every file
 * including the ones in tables/, with manifest.json copied LAST so a failure
 * part-way leaves the month incomplete (no manifest) and never half-complete.
 * Returns false, copying nothing, when that month is already there (with a valid
 * manifest, partial or not: an existing copy is never replaced). Run again after
 * a failure it finishes the copy: a monthly folder with NO manifest.json, or with
 * one that downloaded fine but is not a valid manifest for that month, is rebuilt.
 * A manifest.json that cannot be downloaded (a transient failure, a 403) says
 * nothing about the file, so that month is left alone this pass (false, no error,
 * nothing copied or replaced) and tried again at the next one; a time-out or abort
 * is thrown.
 *
 * A PARTIAL run (status "partial": the database is whole but some files are
 * missing, because the first big copy of them is not finished) is never copied:
 * a monthly copy is kept for a year and never replaced, so a partial one would
 * stay the month's only backup. When `runId` is partial the newest COMPLETE
 * daily run of the same month AT OR BEFORE `runId` is copied instead (never a
 * later day, and never a folder dated in the future by `now`: someone who can add
 * folders could plant one, and would choose what the month's copy holds), and
 * when there is none nothing is copied and false is returned, no error: the call
 * of the next day tries again. A month that ends with only partial runs gets no
 * monthly copy, which is accepted.
 * A run that is not finished at all (no readable manifest) is still an error.
 *
 * KNOWN LIMIT (manifests are not signed, so nothing can tell a real one from a planted one): someone who can
 * add folders can plant `monthly/<this month>` with a valid looking manifest.json. This then returns false, and
 * that month gets no real monthly copy. Retention keeps such a folder like any other monthly copy.
 */
export async function promoteMonthly(store: DriveStore, runId: string, now: Date = new Date()): Promise<boolean> {
  if (!isRunId(runId)) throw new Error(`"${runId}" is not a run id (YYYY-MM-DD), so it cannot be copied into monthly/`);
  const month = monthKey(runIdToDate(runId));

  const root = await store.list(store.rootId);
  const monthlyFolders = root.filter((e) => e.isFolder && e.name === MONTHLY_FOLDER);
  for (const monthlyFolder of monthlyFolders) {
    for (const child of await store.list(monthlyFolder.id)) {
      if (!child.isFolder || child.name !== month) continue;
      const read = await readManifestState(store, child.id);
      // A manifest Drive would not hand over says nothing about the copy: leave the month alone this pass.
      if (read.state === "unreadable") return false;
      if (read.state === "ok" && manifestBelongsToRun("monthly", month, read.manifest.runId)) return false;
    }
  }

  // The daily folders of this month by run id (two same-name folders can exist: two ticks racing).
  const folders = new Map<string, string[]>();
  for (const dailyFolder of root.filter((e) => e.isFolder && e.name === DAILY_FOLDER)) {
    for (const entry of await store.list(dailyFolder.id)) {
      if (entry.isFolder && isRunId(entry.name) && entry.name.startsWith(`${month}-`)) folders.set(entry.name, [...(folders.get(entry.name) ?? []), entry.id]);
    }
  }
  const own = folders.get(runId) ?? [];
  if (own.length === 0) throw new Error(`There is no daily backup ${runId} to copy into monthly/${month}.`);

  // The run asked for, when it is finished and complete (of two same-name folders, the complete one, not simply the first).
  let source: string | undefined;
  let sourceRunId = runId;
  let finished = false;
  for (const candidate of own) {
    const manifest = await validManifest(store, candidate, "daily", runId);
    if (manifest === null) continue;
    finished = true;
    if (manifest.status === "complete") {
      source = candidate;
      break;
    }
  }
  if (source === undefined && !finished) {
    throw new Error(`The daily backup ${runId} is not complete (it has no readable manifest.json), so it cannot be copied into monthly/${month}.`);
  }
  // It is partial: never copied. The newest complete run of the month at or before it instead (and not from the future), or nothing yet.
  if (source === undefined) {
    search: for (const name of [...folders.keys()].filter((n) => n < runId && !isFutureRunId(n, now)).sort(newestFirst)) {
      for (const candidate of folders.get(name) ?? []) {
        const manifest = await validManifest(store, candidate, "daily", name);
        if (manifest !== null && manifest.status === "complete") {
          source = candidate;
          sourceRunId = name;
          break search;
        }
      }
    }
  }
  if (source === undefined) return false;

  const target = await store.ensureFolder(await store.ensureFolder(store.rootId, MONTHLY_FOLDER), month);
  const manifest = (await store.list(source)).find((e) => !e.isFolder && e.name === MANIFEST_FILE);
  if (!manifest) throw new Error(`The daily backup ${sourceRunId} lost its manifest.json while it was being copied.`);

  await copyContents(store, source, target, true);
  await store.copy(manifest.id, target, MANIFEST_FILE);
  return true;
}

/** Copies every file in `sourceId` into `targetId` and recreates its subfolders, leaving out the top-level manifest.json (copied last by the caller). */
async function copyContents(store: DriveStore, sourceId: string, targetId: string, isTop: boolean): Promise<void> {
  const entries = await store.list(sourceId);
  const files = entries.filter((e) => !e.isFolder && !(isTop && e.name === MANIFEST_FILE));
  await mapInBatches(files, (file) => store.copy(file.id, targetId, file.name));
  for (const folder of entries.filter((e) => e.isFolder)) {
    await copyContents(store, folder.id, await store.ensureFolder(targetId, folder.name), false);
  }
}

/**
 * The manifest of the folder when it is a valid manifest.json that names this very run, else null. A foreign manifest
 * does not count, and neither does one Drive will not hand over (see readManifestOrNull). A failed listing and a
 * time-out still throw.
 */
async function validManifest(store: DriveStore, folderId: string, kind: "daily" | "monthly", name: string): Promise<Manifest | null> {
  const manifest = await readManifestOrNull(store, folderId);
  return manifest !== null && manifestBelongsToRun(kind, name, manifest.runId) ? manifest : null;
}

/**
 * The pool files a run lists, as "<store>/<driveFileName>", or null when the
 * run has no pool-refs.json or it is not a JSON list of strings. Plain JSON on
 * purpose: reading it needs no key.
 */
async function readPoolRefs(store: DriveStore, runFolderId: string): Promise<string[] | null> {
  const entry = (await store.list(runFolderId)).find((e) => !e.isFolder && e.name === POOL_REFS_FILE);
  if (!entry) return null;
  const text = (await store.download(entry.id)).toString("utf8");
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  return Array.isArray(value) && value.every((v) => typeof v === "string") ? (value as string[]) : null;
}

/** Ids of the files in blobs/main and blobs/assets that no run lists and that are older than POOL_GRACE_DAYS. Folders and files with an unreadable date are never returned. */
async function findUnreferencedPoolFiles(store: DriveStore, referenced: Set<string>, now: Date): Promise<string[]> {
  const trashable: string[] = [];
  const root = await store.list(store.rootId);
  for (const blobs of root.filter((e) => e.isFolder && e.name === BLOBS_FOLDER)) {
    const poolFolders = await store.list(blobs.id);
    for (const poolStore of ["main", "assets"] as const) {
      for (const folder of poolFolders.filter((e) => e.isFolder && e.name === poolStore)) {
        for (const entry of await store.list(folder.id)) {
          if (entry.isFolder || referenced.has(`${poolStore}/${entry.name}`)) continue;
          const modified = Date.parse(entry.modifiedTime);
          if (Number.isFinite(modified) && now.getTime() - modified > POOL_GRACE_DAYS * MS_PER_DAY) trashable.push(entry.id);
        }
      }
    }
  }
  return trashable;
}

/** Runs `work` on every item, CALLS_AT_ONCE at a time, and returns the results in order. A failure rejects (items of that batch already started still finish). */
async function mapInBatches<T, R>(items: T[], work: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  for (let i = 0; i < items.length; i += CALLS_AT_ONCE) {
    results.push(...(await Promise.all(items.slice(i, i + CALLS_AT_ONCE).map(work))));
  }
  return results;
}

/** A setting that is a whole number of at least 0; anything else (undefined, NaN) falls back so a bad setting can never mean "keep none". */
function wholeCount(value: number | undefined, fallback: number): number {
  if (value === undefined || Number.isNaN(value)) return fallback;
  return Math.max(0, Math.floor(value));
}

/** Run ids and month ids sort by date as plain text. */
function newestFirst(a: string, b: string): number {
  return a < b ? 1 : a > b ? -1 : 0;
}
