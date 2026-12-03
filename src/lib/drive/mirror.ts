import { VAULT_KEY_FILE } from "./crypto";
import { BLOBS_FOLDER, DAILY_FOLDER, MANIFEST_FILE, isRunId } from "./format";
import { isFutureRunId, listRuns } from "./runs";
import type { DriveEntry, DriveStore, RunSummary } from "./types";

/**
 * The second vault: copies each finished run to a second store, normally a
 * Drive in a different Google account, so that one compromised or closed
 * account cannot take every copy.
 *
 * Files are copied byte for byte. They are already encrypted, so the mirror
 * never decrypts anything and never needs the master key. The first vault is
 * only ever read.
 *
 * A run counts as present in the second vault only once its manifest.json is
 * there, and the manifest is copied last, so a half-copied run is never taken
 * for a backup. Each call is a time-boxed slice: it copies what it can and the
 * next call carries on, skipping everything already in place.
 */

const DEFAULT_BUDGET_MS = 40_000;
const README_FILE = "README-HOW-TO-READ-THIS-BACKUP.txt";
/** The two folders of the shared file pool inside `blobs/`. */
const POOL_FOLDERS: readonly string[] = ["main", "assets"];

export type MirrorResult = {
  /** The run this call worked on, or null when there was nothing to do. */
  runId: string | null;
  status: "nothing-to-do" | "in-progress" | "complete";
  /** Files copied by this call. */
  copied: number;
  /** Files still missing from the second vault after this call, manifest.json included. */
  remaining: number;
};

type Job = { source: DriveEntry; targetFolderId: string };

/**
 * Mirrors the newest finished daily run of `primary` that is not yet complete
 * in `secondary`, stopping between files once `budgetMs` (default 40 seconds)
 * is spent. Older gaps are filled one run per call. Throws when the second
 * vault cannot take new files, holds a different vault key, or returns a copy
 * whose checksum differs from the original.
 */
export async function mirrorTick(
  deps: { primary: DriveStore; secondary: DriveStore; now: () => Date },
  opts: { budgetMs?: number } = {}
): Promise<MirrorResult> {
  const { primary, secondary, now } = deps;
  const budgetMs = opts.budgetMs ?? DEFAULT_BUDGET_MS;
  const startedAt = now().getTime();
  const budgetSpent = () => now().getTime() - startedAt >= budgetMs;

  if (!(await secondary.capabilities()).canAdd) {
    throw new Error("The second vault is read-only for this account, so nothing can be copied there.");
  }

  const run = await pickRun(primary, secondary, now());
  if (!run) return { runId: null, status: "nothing-to-do", copied: 0, remaining: 0 };

  const runEntries = await primary.list(run.folderId);
  const manifest = runEntries.find((e) => !e.isFolder && e.name === MANIFEST_FILE);
  if (!manifest) throw new Error(`Run ${run.runId} lost its ${MANIFEST_FILE} in the first vault while it was being copied.`);

  const rootEntries = await primary.list(primary.rootId);
  const rootFiles = [README_FILE, VAULT_KEY_FILE].flatMap((name) => rootEntries.find((e) => !e.isFolder && e.name === name) ?? []);
  const keyFile = rootFiles.find((e) => e.name === VAULT_KEY_FILE);
  if (keyFile) await requireSameVaultKey(primary, secondary, keyFile);

  const dailyFolder = await secondary.ensureFolder(secondary.rootId, DAILY_FOLDER);
  const runFolder = await secondary.ensureFolder(dailyFolder, run.runId);

  const jobs: Job[] = [
    ...(await planCopy(primary, secondary, rootFiles, secondary.rootId)),
    // Every file of the run but manifest.json (by name: a duplicate of that name must not be written early either).
    ...(await planCopy(
      primary,
      secondary,
      runEntries.filter((e) => e.isFolder || e.name !== MANIFEST_FILE),
      runFolder
    )),
  ];
  const poolFolders = await listPoolFolders(primary, rootEntries);
  if (poolFolders.length > 0) {
    const blobsFolder = await secondary.ensureFolder(secondary.rootId, BLOBS_FOLDER);
    jobs.push(...(await planCopy(primary, secondary, poolFolders, blobsFolder)));
  }

  let copied = 0;
  for (const job of jobs) {
    if (budgetSpent()) break;
    await copyFile(primary, secondary, job);
    copied += 1;
  }

  const remaining = jobs.length - copied;
  if (remaining > 0 || budgetSpent()) {
    return { runId: run.runId, status: "in-progress", copied, remaining: remaining + 1 };
  }

  // Everything else is in place: the manifest goes last, and only now.
  await copyFile(primary, secondary, { source: manifest, targetFolderId: runFolder });
  return { runId: run.runId, status: "complete", copied: copied + 1, remaining: 0 };
}

/**
 * The newest finished daily run of the first vault that the second vault does
 * not hold a copy of the manifest.json of. Looks only; creates nothing in either
 * store. A run dated in the future is never picked (isFutureRunId): it is not a
 * backup, and copying a planted one would spread it. The second vault's
 * manifest.json counts only when it is the same file as the original (name,
 * size and md5), so a damaged or planted one is replaced, not trusted.
 */
async function pickRun(primary: DriveStore, secondary: DriveStore, now: Date): Promise<RunSummary | null> {
  const mirrored = await runFoldersByName(secondary);
  for (const run of await listRuns(primary, now)) {
    if (run.kind !== "daily" || !run.complete || isFutureRunId(run.runId, now)) continue;
    const folderId = mirrored.get(run.runId);
    if (folderId === undefined) return run;
    const original = (await primary.list(run.folderId)).find((e) => !e.isFolder && e.name === MANIFEST_FILE);
    if (!original) continue;
    const entries = await secondary.list(folderId);
    if (!entries.some((e) => isSameFile(original, e))) return run;
  }
  return null;
}

/** The run folders already under `daily/` in a store, by run id. */
async function runFoldersByName(store: DriveStore): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  const daily = (await store.list(store.rootId)).find((e) => e.isFolder && e.name === DAILY_FOLDER);
  if (!daily) return found;
  for (const entry of await store.list(daily.id)) {
    if (entry.isFolder && isRunId(entry.name) && !found.has(entry.name)) found.set(entry.name, entry.id);
  }
  return found;
}

/** The `blobs/main` and `blobs/assets` folders of the first vault (none when it has no pool). */
async function listPoolFolders(primary: DriveStore, rootEntries: DriveEntry[]): Promise<DriveEntry[]> {
  const blobs = rootEntries.find((e) => e.isFolder && e.name === BLOBS_FOLDER);
  if (!blobs) return [];
  return (await primary.list(blobs.id)).filter((e) => e.isFolder && POOL_FOLDERS.includes(e.name));
}

/**
 * A second vault that already holds a different wrapped data key belongs to
 * some other vault: copying our files next to it would leave runs nobody can
 * decrypt. Stops before anything else is copied.
 */
async function requireSameVaultKey(primary: DriveStore, secondary: DriveStore, original: DriveEntry): Promise<void> {
  const existing = (await secondary.list(secondary.rootId)).find((e) => !e.isFolder && e.name === VAULT_KEY_FILE);
  if (!existing) return;
  const [ours, theirs] = await Promise.all([primary.download(original.id), secondary.download(existing.id)]);
  if (!ours.equals(theirs)) throw new Error("The second vault already holds a different vault key.");
}

/**
 * What must be copied into `targetFolderId` so it holds every entry of
 * `sources`: a file that is missing or differs (name, size and, when the
 * original has one, md5), and recursively the contents of each folder, which
 * is created in the second vault on the way.
 */
async function planCopy(primary: DriveStore, secondary: DriveStore, sources: DriveEntry[], targetFolderId: string): Promise<Job[]> {
  const existing = await secondary.list(targetFolderId);
  const jobs: Job[] = [];
  for (const source of sources) {
    if (source.isFolder) {
      const subfolder = await secondary.ensureFolder(targetFolderId, source.name);
      jobs.push(...(await planCopy(primary, secondary, await primary.list(source.id), subfolder)));
    } else if (!existing.some((e) => isSameFile(source, e))) {
      jobs.push({ source, targetFolderId });
    }
  }
  return jobs;
}

/** The same name and size, and the same md5 whenever the original has one: a damaged copy of the right size is not "already there". */
function isSameFile(source: DriveEntry, candidate: DriveEntry): boolean {
  return (
    !candidate.isFolder &&
    candidate.name === source.name &&
    candidate.size === source.size &&
    (source.md5 === null || candidate.md5 === source.md5)
  );
}

/** Streams one file across, keeping its appProperties, and checks the copy against the original's md5. */
async function copyFile(primary: DriveStore, secondary: DriveStore, { source, targetFolderId }: Job): Promise<void> {
  const stream = await primary.openStream(source.id);
  let uploaded: DriveEntry;
  try {
    uploaded = await secondary.upload(targetFolderId, source.name, stream, { appProperties: source.appProperties });
  } finally {
    stream.destroy();
  }
  if (source.md5 !== null && uploaded.md5 !== source.md5) {
    throw new Error(`The copy of "${source.name}" in the second vault does not match the original, so it was not trusted.`);
  }
}
