import {
  DAILY_FOLDER,
  MANIFEST_FILE,
  MONTHLY_FOLDER,
  ManifestError,
  isMonthId,
  isRunId,
  monthKey,
  parseManifest,
  runIdToDate,
} from "./format";
import type { DriveStore, Manifest, RunSummary } from "./types";

/** How many manifests listRuns reads from the store at the same time. */
const MANIFEST_READS_AT_ONCE = 6;

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * The manifest of the run in `folderId`: null when the folder has no
 * manifest.json (the run is not finished), and a ManifestError when the file
 * is there but is not a valid manifest. Store failures are not caught.
 */
export async function readManifest(store: DriveStore, folderId: string): Promise<Manifest | null> {
  const entry = (await store.list(folderId)).find((e) => !e.isFolder && e.name === MANIFEST_FILE);
  if (!entry) return null;
  const text = (await store.download(entry.id)).toString("utf8");
  return parseManifest(text);
}

/**
 * True when a manifest belongs in the run folder it was found in: a daily
 * folder's manifest names that same day, a monthly copy's manifest names a day
 * of that month (it is the copy of one of the month's daily runs). Someone who
 * can only add files could otherwise copy a good manifest.json into any folder
 * and make it look like a finished backup.
 */
export function manifestBelongsToRun(kind: "daily" | "monthly", folderName: string, manifestRunId: string): boolean {
  return kind === "daily" ? manifestRunId === folderName : isRunId(manifestRunId) && manifestRunId.slice(0, 7) === folderName;
}

/**
 * Every run folder in the vault: the children of `daily/` named like a date
 * and the children of `monthly/` named like a month, nothing else. Newest
 * first by date (a monthly copy counts as the first of its month; a daily run
 * comes before a monthly one of the same date). A run is `complete` only when
 * it has a valid manifest.json that names this very run (manifestBelongsToRun);
 * one with a missing, unreadable or foreign manifest is listed as incomplete,
 * never hidden. Folders dated in the future are listed like any other (see
 * isFutureRunId): the caller decides what to do with them. A manifest that cannot
 * be read at all counts as unreadable (see readManifestOrNull); a failed listing
 * and a time-out or abort are not caught.
 */
export async function listRuns(store: DriveStore, now: Date): Promise<RunSummary[]> {
  const root = await store.list(store.rootId);
  const candidates: { runId: string; folderId: string; kind: "daily" | "monthly" }[] = [];

  for (const [folderName, kind, matches] of [
    [DAILY_FOLDER, "daily", isRunId],
    [MONTHLY_FOLDER, "monthly", isMonthId],
  ] as const) {
    for (const kindFolder of root.filter((e) => e.isFolder && e.name === folderName)) {
      for (const child of await store.list(kindFolder.id)) {
        if (child.isFolder && matches(child.name)) candidates.push({ runId: child.name, folderId: child.id, kind });
      }
    }
  }

  const today = startOfUtcDay(now);
  const runs: RunSummary[] = [];
  for (let i = 0; i < candidates.length; i += MANIFEST_READS_AT_ONCE) {
    const batch = candidates.slice(i, i + MANIFEST_READS_AT_ONCE);
    runs.push(
      ...(await Promise.all(
        batch.map(async (candidate): Promise<RunSummary> => {
          const read = await readManifestOrNull(store, candidate.folderId);
          const manifest = read !== null && manifestBelongsToRun(candidate.kind, candidate.runId, read.runId) ? read : null;
          return {
            ...candidate,
            complete: manifest !== null,
            manifest,
            ageDays: Math.max(0, Math.floor((today - runIdToDate(candidate.runId).getTime()) / MS_PER_DAY)),
          };
        })
      ))
    );
  }

  return runs.sort(newestFirst);
}

/**
 * The manifest of the run in `folderId`, or null when there is none OR it cannot be read: the file is not a valid
 * manifest, or Drive will not hand its bytes over (a Google-native file, which anyone who can add files can plant,
 * answers 403 to a download). Such a run is "unreadable": listed, not complete, never trashed as unfinished (see
 * applyRetention). The guardian script treats a manifest it cannot read the same way.
 *
 * Two kinds of failure are NOT turned into "unreadable" and still throw, so the caller fails closed: a failed listing
 * of the folder (the vault cannot be trusted at all then), and a call that ran out of time or was aborted (the
 * budget is over; it says nothing about the file).
 */
export async function readManifestOrNull(store: DriveStore, folderId: string): Promise<Manifest | null> {
  const read = await readManifestState(store, folderId);
  return read.state === "ok" ? read.manifest : null;
}

/** Why a folder has no usable manifest: none at all, a file that is not a valid manifest, or a file Drive would not hand over. */
export type ManifestState = { state: "ok"; manifest: Manifest } | { state: "none" } | { state: "invalid" } | { state: "unreadable" };

/**
 * readManifestOrNull with the reason kept. `none`: the folder holds no manifest.json file. `invalid`: the file was
 * downloaded and is not a valid manifest. `unreadable`: Drive would not hand the bytes over (a 403, a transient
 * failure, anything but a time-out or abort). A failed listing and a time-out or abort throw, as in readManifestOrNull.
 * Someone deciding whether to REPLACE a folder's contents needs the difference: only `none` and `invalid` say the
 * manifest is really absent or wrong; `unreadable` says nothing about the file.
 */
export async function readManifestState(store: DriveStore, folderId: string): Promise<ManifestState> {
  const entry = (await store.list(folderId)).find((e) => !e.isFolder && e.name === MANIFEST_FILE);
  if (!entry) return { state: "none" };
  let text: string;
  try {
    text = (await store.download(entry.id)).toString("utf8");
  } catch (error) {
    if (ranOutOfTime(error)) throw error;
    return { state: "unreadable" };
  }
  try {
    return { state: "ok", manifest: parseManifest(text) };
  } catch (error) {
    if (error instanceof ManifestError) return { state: "invalid" };
    throw error;
  }
}

/**
 * Whether a failed Drive call ran out of time or was cancelled. The same shapes the Google store itself treats as a
 * timeout (google-store.ts isTimeout): the codes "TimeoutError" and "ETIMEDOUT", and an "AbortError" or
 * "TimeoutError" name, or an aborted request, on the error or on its cause.
 */
function ranOutOfTime(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const shape = error as { code?: unknown; name?: unknown; type?: unknown; cause?: { name?: unknown; type?: unknown } | null };
  if (shape.code === "TimeoutError" || shape.code === "ETIMEDOUT") return true;
  const named = (name: unknown): boolean => name === "AbortError" || name === "TimeoutError";
  return named(shape.name) || named(shape.cause?.name) || shape.type === "aborted" || shape.cause?.type === "aborted";
}

/**
 * True when a run folder's name is dated in the future, which a real backup
 * never is: someone who can only create folders (a Contributor, or a stolen
 * key) could plant a fake "newest" run named 2099-01-01 to hide the real ones.
 *
 * THE TOLERANCE (the guardian script mirrors it):
 * - a daily id YYYY-MM-DD is in the future when its date is more than ONE UTC
 *   day after today's UTC date (tomorrow's date is tolerated, for clock skew);
 * - a monthly id YYYY-MM is in the future when it is after the current UTC month;
 * - a name that is neither (not a real date, "latest", ...) is not "future":
 *   such names are ignored everywhere already.
 *
 * Future-dated runs are never kept, counted, trusted as the newest backup,
 * mirrored, restored from, or trashed: they are ignored and reported.
 */
export function isFutureRunId(runId: string, now: Date): boolean {
  if (isRunId(runId)) return runIdToDate(runId).getTime() > startOfUtcDay(now) + MS_PER_DAY;
  if (isMonthId(runId)) return runId > monthKey(now);
  return false;
}

function startOfUtcDay(d: Date): number {
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

function newestFirst(a: RunSummary, b: RunSummary): number {
  const byDate = runIdToDate(b.runId).getTime() - runIdToDate(a.runId).getTime();
  if (byDate !== 0) return byDate;
  if (a.kind !== b.kind) return a.kind === "daily" ? -1 : 1;
  return 0;
}
