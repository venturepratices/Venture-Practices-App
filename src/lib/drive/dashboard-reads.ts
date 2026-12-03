import type { MirrorFact } from "./dashboard-layers";
import { MANIFEST_FILE, runIdToDate } from "./format";
import { isFutureRunId, listRuns } from "./runs";
import type { DriveStore, RunSummary } from "./types";

/**
 * The Drive reads behind the Backups page (dashboard.ts). Each one catches its own Drive failure
 * and answers with "not known" instead of the error, so a lookup that fails never fails the
 * page and an error's text never travels any further.
 */

const VERIFIED_FILE = "verified.json";

/** One run's read-back check, from its verified.json. */
export type Check = { at: string; ok: boolean | null; checked: number; keyChecked: boolean };

/** The second vault: what it holds (`complete` holds "kind:runId" keys), or why that is not known. */
export type Mirror = { fact: MirrorFact; complete: Set<string> };

/** A run and its kind as one key: a daily "2026-12-03" and a monthly "2026-12" never collide. */
export const key = (run: Pick<RunSummary, "kind" | "runId">): string => `${run.kind}:${run.runId}`;

export const newestFirst = (a: RunSummary, b: RunSummary): number => runIdToDate(b.runId).getTime() - runIdToDate(a.runId).getTime();

/** One run per id and kind, a complete one winning over an unfinished same-name folder. Keeps the newest-first order. */
export function distinct(runs: RunSummary[], kind: RunSummary["kind"]): RunSummary[] {
  const byId = new Map<string, RunSummary>();
  for (const run of runs) {
    if (run.kind !== kind) continue;
    const seen = byId.get(run.runId);
    if (!seen || (run.complete && !seen.complete)) byId.set(run.runId, run);
  }
  return [...byId.values()];
}

/** `null` is no second vault, "bad" a second vault whose settings are wrong. */
export async function probeMirror(source: DriveStore | null | "bad", now: Date): Promise<Mirror> {
  if (source === null) return { fact: { kind: "none" }, complete: new Set() };
  if (source === "bad") return { fact: { kind: "bad" }, complete: new Set() };
  try {
    // A run dated in the future is never a backup, so a planted one cannot make the second vault look current.
    const runs = (await listRuns(source, now)).filter((r) => !isFutureRunId(r.runId, now));
    return {
      fact: { kind: "ok", latestCompleteRunId: runs.find((r) => r.kind === "daily" && r.complete)?.runId ?? null },
      complete: new Set(runs.filter((r) => r.complete).map(key)),
    };
  } catch {
    return { fact: { kind: "unreadable" }, complete: new Set() };
  }
}

/** Whether the app's role may trash files (false is add-only), or null when Drive could not be asked. */
export async function readCanTrash(store: DriveStore): Promise<boolean | null> {
  try {
    return (await store.capabilities()).canTrash;
  } catch {
    return null;
  }
}

/** True when the folder holds a FILE named manifest.json (the run's manifest, valid or not). A failed listing counts as no. */
export async function hasManifestFile(store: DriveStore, folderId: string): Promise<boolean> {
  try {
    return (await store.list(folderId)).some((e) => !e.isFolder && e.name === MANIFEST_FILE);
  } catch {
    return false;
  }
}

/** The run's verified.json, or null when there is none or it cannot be read. */
export async function readCheck(store: DriveStore, folderId: string): Promise<Check | null> {
  try {
    const file = (await store.list(folderId)).find((e) => !e.isFolder && e.name === VERIFIED_FILE);
    if (!file) return null;
    const record: unknown = JSON.parse((await store.download(file.id)).toString("utf8"));
    if (typeof record !== "object" || record === null) return null;
    const r = record as Record<string, unknown>;
    const at = typeof r.verifiedAt === "string" ? Date.parse(r.verifiedAt) : Number.NaN;
    if (!Number.isFinite(at)) return null;
    return {
      at: new Date(at).toISOString(),
      ok: typeof r.ok === "boolean" ? r.ok : null,
      checked: typeof r.checked === "number" && Number.isFinite(r.checked) ? r.checked : 0,
      // Fail safe: a record that does not say the contents were opened with the key is not taken to have been.
      keyChecked: r.keyChecked === true,
    };
  } catch {
    return null;
  }
}

/** Runs `work` on every item with at most `limit` in flight, results in order. */
export async function mapLimit<T, R>(items: T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await work(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}
