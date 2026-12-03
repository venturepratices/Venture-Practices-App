import {
  DAILY_FOLDER,
  MANIFEST_FILE,
  MONTHLY_FOLDER,
  ManifestError,
  isMonthId,
  isRunId,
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
 * Every run folder in the vault: the children of `daily/` named like a date
 * and the children of `monthly/` named like a month, nothing else. Newest
 * first by date (a monthly copy counts as the first of its month; a daily run
 * comes before a monthly one of the same date). A run is `complete` only when
 * it has a valid manifest.json; one with a missing or unreadable manifest is
 * listed as incomplete, never hidden. Store failures are not caught.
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
          const manifest = await readManifestOrNull(store, candidate.folderId);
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

/** The manifest, or null when there is none or it is invalid. Any other failure still throws. */
async function readManifestOrNull(store: DriveStore, folderId: string): Promise<Manifest | null> {
  try {
    return await readManifest(store, folderId);
  } catch (error) {
    if (error instanceof ManifestError) return null;
    throw error;
  }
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
