import { aadBlobProgress, decryptBuffer, encryptBuffer } from "./crypto";
import { replaceFailure, StaleTablePartError } from "./db-half";
import { gunzipJson, gzipJson } from "./format";
import { dataKeyId } from "./pool-copy";
import { json, type Ctx } from "./run-ctx";
import type { BlobIndexEntry, CryptInfo, DriveEntry, DriveStore } from "./types";

/** The progress record of an unfinished run: which pool files earlier ticks already settled. */

/** Internal resume record: the pool files an unfinished run has settled so far (locked when keyed). Readers ignore it. */
export const BLOBS_PROGRESS_FILE = "blobs-progress.json";

type ProgressFile = { formatVersion: 1; dataKeyId: string | null; entries: string; crypt?: CryptInfo };

/** The progress record's bytes: the entries gzipped, and locked with the data key when keyed (they hold pathnames). */
function progressBody(ctx: Ctx, entries: BlobIndexEntry[]): Buffer {
  const gzipped = gzipJson(entries);
  const sealed = ctx.dataKey ? encryptBuffer(ctx.dataKey, gzipped, aadBlobProgress(ctx.runId)) : { data: gzipped, crypt: undefined };
  const file: ProgressFile = {
    formatVersion: 1,
    dataKeyId: ctx.dataKey ? dataKeyId(ctx.dataKey) : null,
    entries: sealed.data.toString("base64"),
    ...(sealed.crypt && { crypt: sealed.crypt }),
  };
  return json(file);
}

/** The label a progress record carries in its properties: which data key locked it ("none" when unkeyed). */
function progressLabel(dataKey: Buffer | null): Record<string, string> {
  return { dataKeyId: dataKey ? dataKeyId(dataKey) : "none" };
}

/**
 * Saves the pool files an unfinished run has settled so far (copied or found present),
 * so a later tick whose Blob listing fails can still put them in the index and refs.
 * Best effort: a failed save only means a later tick may keep fewer files after a listing
 * failure, so it never fails the tick (only the error's name is logged). It cannot leave
 * plaintext behind when keyed: any record not locked with this key was already replaced
 * by lockForeignProgress.
 */
export async function writeProgress(ctx: Ctx, entries: BlobIndexEntry[]): Promise<void> {
  try {
    await ctx.put(ctx.runFolder, BLOBS_PROGRESS_FILE, progressBody(ctx, entries), progressLabel(ctx.dataKey));
  } catch (error) {
    console.warn(`Drive backup: the progress record could not be saved (${error instanceof Error ? error.name : "unknown error"}), carrying on.`);
  }
}

/**
 * A keyed tick must not leave a progress record it cannot open (written unkeyed before the
 * key was set, under another data key, or damaged) beside its locked files, even when it
 * finishes without writing a new one: it is replaced by a locked empty record. Every copy
 * of that name must then be one this key opens (or one labelled as locked with it whose
 * download failed); anything else stops the tick. Drive's access and integrity errors pass
 * through unchanged.
 */
export async function lockForeignProgress(ctx: Ctx, dataKey: Buffer): Promise<void> {
  try {
    await ctx.put(ctx.runFolder, BLOBS_PROGRESS_FILE, progressBody(ctx, []), progressLabel(dataKey));
  } catch (error) {
    throw replaceFailure(error);
  }
  const copies = await progressCopies(ctx.store, ctx.runFolder, ctx.runId, dataKey);
  if (copies.some((copy) => copy.kind === "foreign")) throw new StaleTablePartError();
}

/**
 * One copy of the progress record: `ours` (opens under this tick's key, or is a plaintext
 * record in an unkeyed tick), `foreign` (anything a keyed tick must lock), or `unread` (its
 * download failed: says nothing about its bytes, so it is left alone when its label says
 * this key locked it, or when the tick is unkeyed).
 */
type ProgressCopy = { entry: DriveEntry; kind: "ours" | "foreign" | "unread"; entries: BlobIndexEntry[] };

async function progressCopies(store: DriveStore, runFolder: string, runId: string, dataKey: Buffer | null): Promise<ProgressCopy[]> {
  const found = (await store.list(runFolder)).filter((e) => !e.isFolder && e.name === BLOBS_PROGRESS_FILE);
  const id = dataKey ? dataKeyId(dataKey) : null;
  const copies: ProgressCopy[] = [];
  for (const entry of found) {
    const foreign: ProgressCopy = { entry, kind: "foreign", entries: [] };
    let raw: Buffer;
    try {
      raw = await store.download(entry.id);
    } catch {
      copies.push(!dataKey || entry.appProperties.dataKeyId === id ? { entry, kind: "unread", entries: [] } : foreign);
      continue;
    }
    try {
      const file = JSON.parse(raw.toString("utf8")) as ProgressFile;
      if (file.dataKeyId !== id) {
        copies.push(foreign);
        continue;
      }
      const data = Buffer.from(file.entries, "base64");
      const plain = dataKey ? decryptBuffer(dataKey, data, file.crypt as CryptInfo, aadBlobProgress(runId)) : data;
      const entries = gunzipJson<BlobIndexEntry[]>(plain);
      copies.push(Array.isArray(entries) ? { entry, kind: "ours", entries } : foreign);
    } catch {
      copies.push(foreign);
    }
  }
  return copies;
}

/**
 * What earlier ticks of this run settled, and whether a keyed tick must lock the record
 * (some copy is one this key cannot open). Copies that all open under the current key are
 * harmless duplicates: the newest one's entries are used. When nothing can be trusted (an
 * unkeyed run with several copies, a record that must be locked) the entries are empty,
 * which only means fewer files are kept after a listing failure.
 */
export async function readProgress(store: DriveStore, runFolder: string, runId: string, dataKey: Buffer | null): Promise<{ entries: BlobIndexEntry[]; mustLock: boolean }> {
  const copies = await progressCopies(store, runFolder, runId, dataKey);
  if (dataKey && copies.some((copy) => copy.kind === "foreign")) return { entries: [], mustLock: true };
  if (!dataKey && copies.length > 1) return { entries: [], mustLock: false };
  const newest = copies.filter((copy) => copy.kind === "ours").sort((a, b) => b.entry.modifiedTime.localeCompare(a.entry.modifiedTime))[0];
  return { entries: newest?.entries ?? [], mustLock: false };
}
