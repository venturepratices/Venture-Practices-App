import { createHash, createHmac } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

import { BlobListError } from "./blob-source";
import { aadPoolFile, createEncryptStream } from "./crypto";
import { DriveAccessError, HINT_CONTRIBUTOR, HINT_SHARED_DRIVE } from "./errors";
import { BLOBS_FOLDER, poolFileName, sha256Hex } from "./format";
import type { BlobIndexEntry, BlobItem, BlobSource, DriveEntry, DriveStore } from "./types";

/**
 * Copying Vercel Blob files into the shared pool (`blobs/main/`, `blobs/assets/`):
 * which pool file a blob gets, whether it is already there, and one time-boxed,
 * retried, never-hanging copy of the bytes.
 */

/** Blob files bigger than this are listed as skipped instead of copied (each one passes through a temp file, and Vercel's /tmp is small). */
export const MAX_BLOB_BYTES = 200 * 1024 * 1024;
export const TEMP_PREFIX = "drive-backup-";

/**
 * A tick's function limit is 60 seconds, counted from when the function started (the lease
 * and the writable check come first). No copy may keep going past 42 seconds of that, so the
 * finalize (pool-refs, blob index, manifest: a few seconds on a slow day) always fits.
 */
export const HARD_LIMIT_MS = 42_000;
const STALE_TEMP_MS = 10 * 60 * 1000;
const MB = 1024 * 1024;

export type Skipped = { pathname: string; reason: string };
/** What copying needs from a run. */
export type PoolCtx = { store: DriveStore; dataKey: Buffer | null; uploaded: number };
export type Timing = { start: number; budgetMs: number; graceMs: number };

type Candidate = { item: BlobItem; name: string };
type Pool = { folders: Record<BlobItem["store"], string>; files: Map<string, DriveEntry> };

/** Names the data key in a pool file name (8 hex characters of its sha256), so files locked with different keys never share a name. */
export function dataKeyId(dataKey: Buffer): string {
  return sha256Hex(dataKey).slice(0, 8);
}

/**
 * The key for opaque names, derived from the data key so the same key is never used both
 * to encrypt and to name (a guesser without it cannot test "does this vault hold file X").
 */
function nameKey(dataKey: Buffer): Buffer {
  return createHmac("sha256", dataKey).update("pool-name-key:v1").digest();
}

/** 32 hex characters of a keyed hash: the same for the same input and key, meaningless without the key. */
function keyedHex(dataKey: Buffer, message: string): string {
  return createHmac("sha256", nameKey(dataKey)).update(message, "utf8").digest("hex").slice(0, 32);
}

/**
 * The name a blob gets in the pool: `poolFileName(item)` (readable) for a plaintext run.
 * For a keyed run the readable part is replaced by an opaque keyed hash of the pathname and
 * full etag, then `.<dataKeyId>.enc`: Drive shows no uploaded file name, the name is stable
 * for the same file and key (tomorrow finds it), and a keyed run never reuses a plaintext
 * file or one locked with another key. The locked blob index maps pathnames to these names.
 */
export function poolStoredName(item: Pick<BlobItem, "pathname" | "etag">, dataKey: Buffer | null): string {
  const base = poolFileName(item); // also refuses a blob with no usable etag
  return dataKey ? `${keyedHex(dataKey, `pool-name:v1\n${item.pathname}\n${item.etag}`)}.${dataKeyId(dataKey)}.enc` : base;
}

/**
 * How a skipped file is named in the plain manifest.json: its pathname for a plaintext run,
 * `hidden:<16 hex keyed hash>` for a keyed one (the same file gets the same label every
 * night, and only someone with the key can tell which file it is). Whole-store entries
 * (`store:main`, `store:assets`) name no file and stay as they are.
 */
export function skippedLabel(pathname: string, dataKey: Buffer | null): string {
  if (!dataKey || /^store:(main|assets)$/.test(pathname)) return pathname;
  return `hidden:${keyedHex(dataKey, `skipped:v1\n${pathname}`).slice(0, 16)}`;
}

/** How many pool names one blob may try before it is skipped (the chosen one, then the `.e<hex>` ones). */
const NAME_TRIES = 4;

/**
 * Where a blob goes in the pool. A pool file is never overwritten in place, because an
 * older run may reference it: a name that holds a file for another etag (a prefix clash,
 * a blob that changed), or one that fails the currency check (damaged, short, or not
 * locked the way this run is), is passed over for the next name. The first next name is
 * made from the full etag (`<chosen>.e<16 hex of sha256(etag)>`), later ones from the
 * etag and a counter, in the same `.e<16 hex>` shape. Returns the current file to reuse,
 * a free name to copy to, or null when every name is taken.
 */
function placeInPool(item: BlobItem, chosen: string, pool: Pool, keyed: boolean): { name: string; found?: DriveEntry } | null {
  for (let n = 1; n <= NAME_TRIES; n++) {
    const name = n === 1 ? chosen : `${chosen}.e${sha256Hex(n === 2 ? item.etag : `${item.etag}#${n}`).slice(0, 16)}`;
    const found = pool.files.get(`${item.store}/${name}`);
    if (!found) return { name };
    if (isCurrent(found, item, keyed)) return { name, found };
  }
  return null;
}

/**
 * Present: same size, same etag (or its hash), a plaintext hash on record, locked exactly
 * when this run is, and holding the bytes that were sent: the md5 recorded at copy time
 * equals the md5 Drive reports now (a store that reports none is judged by size alone).
 * A copy that failed its checksum check therefore never counts as present.
 */
function isCurrent(found: DriveEntry, item: BlobItem, keyed: boolean): boolean {
  const props = found.appProperties;
  const locked = Boolean(props.nonce && props.tag);
  const intact = /^[0-9a-f]{32}$/.test(props.md5 ?? "") && (found.md5 === null || found.md5 === props.md5);
  return found.size === item.size && props.etag === etagProperty(item.etag) && /^[0-9a-f]{64}$/.test(props.sha256 ?? "") && locked === keyed && intact;
}

/** Drive limits an appProperty to 124 bytes with its key, so a long etag is stored as its sha256. */
function etagProperty(etag: string): string {
  return Buffer.byteLength(etag) > 100 ? sha256Hex(etag) : etag;
}

function indexEntry(item: BlobItem, driveFileName: string, driveFileId: string, props: Record<string, string>): BlobIndexEntry {
  return {
    store: item.store,
    pathname: item.pathname,
    size: item.size,
    etag: item.etag,
    uploadedAt: item.uploadedAt,
    sha256: props.sha256,
    driveFileId,
    driveFileName,
    ...(props.nonce && props.tag && { crypt: { nonce: props.nonce, tag: props.tag } }),
  };
}

/** The latest moment (epoch ms) a single file may still be copying. */
export function fileDeadline(timing: Timing): number {
  return Math.min(timing.start + timing.budgetMs + timing.graceMs, timing.start + HARD_LIMIT_MS);
}

/** Drive answered with the size and checksum we sent (a store that does not report a checksum is judged by size alone). */
export function storedIntact(entry: DriveEntry, size: number, md5: string): boolean {
  return (entry.size === null || entry.size === size) && (entry.md5 === null || entry.md5 === md5);
}

/**
 * A raw Google 403 about space or permission becomes the shared DriveAccessError
 * with the matching fix. Every rate or limit reason stays an ordinary retryable
 * error, and so does anything else. A DriveAccessError (what the real store
 * throws) passes through as it is.
 */
export function explainDriveError(error: unknown): unknown {
  if (error instanceof DriveAccessError || typeof error !== "object" || error === null) return error;
  const { code, status, errors } = error as { code?: unknown; status?: unknown; errors?: unknown };
  if (Number(code ?? status) !== 403) return error;
  const reasons = Array.isArray(errors) ? errors.map((e) => String((e as { reason?: unknown } | null)?.reason ?? "")) : [];
  if (reasons.some((r) => /RateLimit|LimitExceeded/i.test(r))) return error;
  if (reasons.includes("storageQuotaExceeded")) return new DriveAccessError("Google Drive would not store the file.", HINT_SHARED_DRIVE);
  if (reasons.some((r) => r === "forbidden" || r === "insufficientFilePermissions")) {
    return new DriveAccessError("Google Drive says this account is not allowed to do that.", HINT_CONTRIBUTOR);
  }
  return error;
}

/** Removes `drive-backup-*` temp folders older than 10 minutes (left by a killed function). Best effort: never throws. */
export async function sweepStaleTempDirs(now: number = Date.now()): Promise<void> {
  try {
    for (const name of await readdir(tmpdir())) {
      if (!name.startsWith(TEMP_PREFIX)) continue;
      const path = join(tmpdir(), name);
      try {
        if (now - (await stat(path)).mtimeMs > STALE_TEMP_MS) await rm(path, { recursive: true, force: true });
      } catch {
        // Gone already, or in use: leave it for the next sweep.
      }
    }
  } catch {
    // No readable temp folder: nothing to sweep.
  }
}

/**
 * The one test for "this pool file is locked": a name made by `poolStoredName` for a keyed
 * run (`.<8 hex>.enc`), with or without the `.e<16 hex>` suffix `placeInPool` adds.
 */
export function isEncryptedPoolName(name: string): boolean {
  return /\.[0-9a-f]{8}\.enc(\.e[0-9a-f]{16})?$/.test(name);
}

/** True when the vault already holds locked pool files (see isEncryptedPoolName), which means its vault key must exist. */
export async function hasLockedPoolFiles(store: DriveStore, root: DriveEntry[]): Promise<boolean> {
  for (const blobs of root.filter((e) => e.isFolder && e.name === BLOBS_FOLDER)) {
    for (const poolStore of (await store.list(blobs.id)).filter((e) => e.isFolder && (e.name === "main" || e.name === "assets"))) {
      if ((await store.list(poolStore.id)).some((e) => !e.isFolder && isEncryptedPoolName(e.name))) return true;
    }
  }
  return false;
}

/**
 * Lists the pool once, copies what is missing until the budget is spent, and says whether
 * every file is now settled. `earlier` is what earlier ticks of this same run already
 * settled: for a Blob store that cannot be listed this tick, those entries are kept (when
 * their pool file is still there and current), so a late listing failure never drops files
 * the run already copied from its index and refs. The store is still skipped (partial run).
 * `finish` (the day's last tick): files not tried are skipped as "not copied yet" and the run is settled.
 */
export async function copyBlobFiles(ctx: PoolCtx, blobs: BlobSource, timing: Timing, earlier: BlobIndexEntry[] = [], finish = false) {
  const [listed, pool] = await Promise.all([listBlobs(blobs), listPool(ctx.store)]);
  const entries: BlobIndexEntry[] = [];
  const skipped: Skipped[] = [...listed.skipped];
  const missing: Candidate[] = [];
  const keyed = ctx.dataKey !== null;

  for (const entry of earlier.filter((e) => listed.failedStores.includes(e.store))) {
    const found = pool.files.get(`${entry.store}/${entry.driveFileName}`);
    if (found && isCurrent(found, entry, keyed)) entries.push(indexEntry(entry, entry.driveFileName, found.id, found.appProperties));
  }

  for (const item of listed.items) {
    let chosen: string;
    try {
      chosen = poolStoredName(item, ctx.dataKey);
    } catch {
      skipped.push({ pathname: item.pathname, reason: "no usable etag, so it cannot be copied safely" });
      continue;
    }
    if (item.size > MAX_BLOB_BYTES) {
      skipped.push({ pathname: item.pathname, reason: `larger than the ${MAX_BLOB_BYTES / MB} MB limit (${Math.ceil(item.size / MB)} MB), not copied` });
      continue;
    }
    const place = placeInPool(item, chosen, pool, keyed);
    if (!place) skipped.push({ pathname: item.pathname, reason: "every pool name it could use holds another or a damaged copy, which is never overwritten" });
    else if (place.found) entries.push(indexEntry(item, place.name, place.found.id, place.found.appProperties));
    else {
      missing.push({ item, name: place.name });
      // Reserve the name: another blob of this tick whose name collides (a/b and a__b with the same etag start) must pick another.
      pool.files.set(`${item.store}/${place.name}`, RESERVED);
    }
  }

  // Smallest first: a file too big to finish in time then comes last and cannot starve the rest.
  missing.sort((a, b) => a.item.size - b.item.size);
  const copyFrom = Date.now();
  const { tried, results } = await copyMissing(ctx, blobs, pool, missing, timing);
  let copied = 0;
  results.forEach((result, i) => {
    if ("entry" in result) {
      entries.push(result.entry);
      copied += 1;
    } else {
      skipped.push({ pathname: missing[i].item.pathname, reason: result.reason });
    }
  });

  // The day's last tick: what was not tried is listed, and the run finalizes so its database is restorable.
  if (finish) {
    for (const { item } of missing.slice(tried)) skipped.push({ pathname: item.pathname, reason: "not copied yet" });
    return { entries, skipped, remaining: missing.length - copied, finished: true };
  }
  // Everything tried failed and time ran out: finish as partial now, or a chain of ticks would never end. Not when the
  // copy phase only began late in the tick: then a first failure says little, and the next tick tries again.
  const gaveUp = tried > 0 && copied === 0 && copyFrom - timing.start < timing.budgetMs / 2;
  if (gaveUp) {
    for (const { item } of missing.slice(tried)) skipped.push({ pathname: item.pathname, reason: "not copied: every file tried before it failed, so the backup stopped" });
  }
  return { entries, skipped, remaining: missing.length - copied, finished: tried >= missing.length || gaveUp };
}

/** Stands in the pool listing for a name this tick will copy to: never current, so nothing else reuses or takes it. */
const RESERVED: DriveEntry = { id: "", name: "", isFolder: false, size: null, md5: null, modifiedTime: "", appProperties: {} };

/** Files copied at once. Each goes through /tmp, so the total held there is also capped (TEMP_BYTES_LIMIT). */
const COPY_WORKERS = 2;
/** Vercel's /tmp is 512 MB: two copies at once never hold more than this between them (one file alone may, up to MAX_BLOB_BYTES). */
export const TEMP_BYTES_LIMIT = 300 * MB;

/**
 * Copies `missing` in order, up to COPY_WORKERS at a time, starting a new file only while
 * the budget lasts and only when it fits beside the ones in flight. `results[i]` belongs to
 * `missing[i]`; `tried` is how many were started (always a prefix). A Drive access error
 * stops new starts, waits for the ones in flight, then is thrown.
 */
async function copyMissing(ctx: PoolCtx, blobs: BlobSource, pool: Pool, missing: Candidate[], timing: Timing) {
  const results: ({ entry: BlobIndexEntry } | { reason: string })[] = [];
  const running = new Set<Promise<void>>();
  let inFlightBytes = 0;
  let failure: unknown = null;
  let tried = 0;
  while (tried < missing.length && failure === null && Date.now() - timing.start < timing.budgetMs) {
    const candidate = missing[tried];
    if (running.size >= COPY_WORKERS || (running.size > 0 && inFlightBytes + candidate.item.size > TEMP_BYTES_LIMIT)) {
      await Promise.race(running);
      continue;
    }
    const index = tried++;
    inFlightBytes += candidate.item.size;
    const job: Promise<void> = copyWithRetry(ctx, blobs, pool, candidate, timing)
      .then((result) => {
        results[index] = result;
      })
      .catch((error: unknown) => {
        failure ??= error;
      })
      .finally(() => {
        inFlightBytes -= candidate.item.size;
        running.delete(job);
      });
    running.add(job);
  }
  await Promise.all(running);
  if (failure !== null) throw failure;
  return { tried, results };
}

/** The Blob files. A store that cannot be listed becomes a skipped entry for that whole store instead of stopping the run. */
async function listBlobs(blobs: BlobSource): Promise<{ items: BlobItem[]; skipped: Skipped[]; failedStores: readonly BlobItem["store"][] }> {
  try {
    return { items: await blobs.list(), skipped: [], failedStores: [] };
  } catch (error) {
    const known = error instanceof BlobListError;
    const stores = known ? error.failedStores : (["main", "assets"] as const);
    return {
      items: known ? error.items : [],
      skipped: stores.map((store) => ({ pathname: `store:${store}`, reason: "could not list this store" })),
      failedStores: stores,
    };
  }
}

/** The Drive pool. A failure here throws: without it nothing can be copied or referenced. */
async function listPool(store: DriveStore): Promise<Pool> {
  const blobsFolder = await store.ensureFolder(store.rootId, BLOBS_FOLDER);
  const folders = { main: await store.ensureFolder(blobsFolder, "main"), assets: await store.ensureFolder(blobsFolder, "assets") };
  const files = new Map<string, DriveEntry>();
  for (const which of ["main", "assets"] as const) {
    for (const entry of await store.list(folders[which])) if (!entry.isFolder) files.set(`${which}/${entry.name}`, entry);
  }
  return { folders, files };
}

/** One attempt failed. `retry` is false when trying again is pointless (out of time). */
class CopyFailure extends Error {
  readonly retry: boolean;
  constructor(message: string, retry: boolean) {
    super(message);
    this.retry = retry;
  }
}

const tooSlow = () => new CopyFailure("took too long to copy", false);

/**
 * Two tries per file. A permission or quota error from Drive is not about this
 * file: it is thrown (stopping the tick) instead of being retried and skipped.
 */
async function copyWithRetry(ctx: PoolCtx, blobs: BlobSource, pool: Pool, candidate: Candidate, timing: Timing): Promise<{ entry: BlobIndexEntry } | { reason: string }> {
  let reason = "";
  for (let attempt = 1; attempt <= 2; attempt++) {
    const msLeft = fileDeadline(timing) - Date.now();
    if (msLeft <= 0) return { reason: reason || tooSlow().message };
    try {
      return { entry: await copyOnce(ctx, blobs, pool, candidate, msLeft) };
    } catch (error) {
      if (!(error instanceof CopyFailure)) throw error;
      reason = error.retry ? `${error.message} (after 2 tries)` : error.message;
      if (!error.retry) break;
    }
  }
  return { reason };
}

/** Rejects with a "too slow" failure when `signal` aborts before `work` settles. A value that arrives after that goes to `late` (to be closed). */
function withDeadline<T>(work: Promise<T>, signal: AbortSignal, late?: (value: T) => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(tooSlow());
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    work.then(
      (value) => (signal.aborted ? late?.(value) : resolve(value)),
      (error: unknown) => reject(error)
    );
  });
}

/**
 * Copies one blob into the pool. The bytes go through a temporary file first because
 * Drive wants the plaintext hash, the nonce and the authentication tag up front, and
 * those exist only after the last byte: the file is read once from Blob, hashed and
 * encrypted on the way to disk, then uploaded from disk. Only ciphertext is written
 * when the vault is keyed. Both the Blob read and the Drive upload race the deadline,
 * so a call that never answers becomes a skipped file instead of a stuck function.
 * The temporary folder is always removed.
 */
async function copyOnce(ctx: PoolCtx, blobs: BlobSource, pool: Pool, { item, name }: Candidate, msLeft: number): Promise<BlobIndexEntry> {
  const dir = await mkdtemp(join(tmpdir(), TEMP_PREFIX));
  const signal = AbortSignal.timeout(Math.max(1, msLeft));
  try {
    const file = join(dir, "blob");
    const plain = tap("sha256");
    const stored = tap("md5");
    const encrypt = ctx.dataKey ? createEncryptStream(ctx.dataKey, aadPoolFile(item.store, name)) : null;

    try {
      const source = await withDeadline(blobs.open(item), signal, (late) => late.destroy());
      await pipeline([source, plain.stream, ...(encrypt ? [encrypt.stream] : []), stored.stream, createWriteStream(file)], { signal });
    } catch {
      throw signal.aborted ? tooSlow() : new CopyFailure("could not be read from Vercel Blob", true);
    }
    if (plain.bytes() !== item.size) throw new CopyFailure("changed while it was being copied", true);

    const crypt = encrypt?.crypt();
    const md5 = stored.digest();
    // md5 is of the stored bytes (ciphertext when locked), so a later tick can tell a good copy from a damaged one.
    const appProperties = { sha256: plain.digest(), etag: etagProperty(item.etag), md5, ...(crypt && { nonce: crypt.nonce, tag: crypt.tag }) };
    const body = createReadStream(file);
    body.on("error", () => undefined); // a stream nobody reads (a hung upload) must not crash on the destroy below; real readers still get the error
    signal.addEventListener("abort", () => body.destroy(new Error("The copy took too long")), { once: true });
    let entry: DriveEntry;
    try {
      entry = await withDeadline(ctx.store.upload(pool.folders[item.store], name, body, { appProperties }), signal);
    } catch (error) {
      if (signal.aborted) throw tooSlow();
      const explained = explainDriveError(error);
      if (explained instanceof DriveAccessError) throw explained;
      throw new CopyFailure("could not be saved to Google Drive", true);
    } finally {
      body.destroy();
    }
    if (!storedIntact(entry, item.size, md5)) throw new CopyFailure("was not stored correctly in Google Drive", true);

    ctx.uploaded += 1;
    return indexEntry(item, name, entry.id, appProperties);
  } finally {
    // Best effort: a folder that will not go (Windows holding a handle) is swept by the next tick.
    await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
  }
}

/** Passes bytes through unchanged while hashing and counting them. `digest()` may be called once. */
function tap(algorithm: "sha256" | "md5") {
  const hash = createHash(algorithm);
  let count = 0;
  const stream = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      hash.update(chunk);
      count += chunk.length;
      callback(null, chunk);
    },
  });
  return { stream, bytes: () => count, digest: () => hash.digest("hex") };
}
