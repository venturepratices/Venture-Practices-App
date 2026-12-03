import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

import type { DatabaseSnapshot } from "../backup";
import {
  VAULT_KEY_FILE,
  aadBlobIndex,
  aadPart,
  aadPoolFile,
  createEncryptStream,
  createVaultKey,
  encryptBuffer,
  openVaultKey,
  parseVaultKeyFile,
} from "./crypto";
import {
  BLOBS_FOLDER,
  BLOBS_INDEX_FILE,
  DAILY_FOLDER,
  FORMAT_VERSION,
  MANIFEST_FILE,
  ManifestError,
  OMITTED_TABLES,
  POOL_REFS_FILE,
  TABLES_FOLDER,
  dateKey,
  gzipJson,
  parseManifest,
  partFileName,
  poolFileName,
  sha256Hex,
  splitParts,
} from "./format";
import { readManifest } from "./runs";
import type { BlobIndexEntry, BlobItem, BlobSource, DbIndex, DriveEntry, DriveStore, EncryptionInfo, Manifest, PartEntry, TableEntry, VaultKeyFile } from "./types";

export { WrongKeyError } from "./crypto";

/** Blob files bigger than this are listed as skipped instead of copied (a 60 second function cannot move them). */
export const MAX_BLOB_BYTES = 500 * 1024 * 1024;
/** Internal resume marker: the database half of a run is finished. Plain JSON, written last of the database files. */
export const DB_INDEX_FILE = "db-index.json";
export const README_FILE = "README-HOW-TO-READ-THIS-BACKUP.txt";

const DEFAULT_BUDGET_MS = 40_000;
/** How long past the budget one file may keep copying before it is given up on (maxDuration is 60 seconds). */
const DEFAULT_GRACE_MS = 12_000;
const TEMP_PREFIX = "drive-backup-";
const MB = 1024 * 1024;

export type BackupTickDeps = {
  store: DriveStore;
  snapshot: () => Promise<DatabaseSnapshot>;
  blobs: BlobSource;
  commitSha: string | null;
  now: () => Date;
  /** `BACKUP_ENCRYPTION_KEY` parsed by `parseMasterKey`, or null when it is not set. */
  masterKey: Buffer | null;
};

export type Skipped = { pathname: string; reason: string };

export type TickResult = {
  runId: string;
  status: "in-progress" | "complete" | "partial";
  /** Files uploaded by THIS tick (parts, indexes, pool files, and the small housekeeping files). */
  uploaded: number;
  /** Pool files still missing from Drive after this tick. */
  remaining: number;
  skipped: Skipped[];
  encrypted: boolean;
};

/** The vault has a vault-key.json but no BACKUP_ENCRYPTION_KEY was given: the run stops rather than write plaintext. */
export class EncryptionKeyMissingError extends Error {
  constructor() {
    super(
      "This backup vault is locked (it has a vault-key.json) but BACKUP_ENCRYPTION_KEY is not set, so nothing was backed up. " +
        "Set BACKUP_ENCRYPTION_KEY to the key that locked the vault (it is saved in the password manager). The app never writes an unlocked backup into a locked vault."
    );
    this.name = "EncryptionKeyMissingError";
  }
}

/** Google Drive refused to save a file for lack of space or permission (usually a service account outside a Shared Drive). */
export class DriveAccessError extends Error {
  constructor(options?: ErrorOptions) {
    super(
      "Google Drive refused to save the backup (it reported no storage space or no permission). A service account has no storage of its own: " +
        "make the vault a Shared Drive and add the app's Google account to it as Contributor or higher. See docs/backup-restore-runbook.md.",
      options
    );
    this.name = "DriveAccessError";
  }
}

type Ctx = {
  store: DriveStore;
  runId: string;
  runFolder: string;
  dataKey: Buffer | null;
  uploaded: number;
  /** Uploads a small file, checks Drive kept it intact and counts it. */
  put(folderId: string, name: string, data: Buffer): Promise<DriveEntry>;
};

/**
 * One time-boxed slice of the daily backup. The folder contents are the state: a tick
 * finds out what is already in `daily/<runId>/` and in the blob pool and does the rest,
 * so a killed or out-of-time tick is simply followed by another. `manifest.json` goes in
 * LAST, so a run without one is incomplete by definition.
 *
 * Throws (and writes no manifest) when the vault key is missing or wrong, when Drive
 * fails while a table part or the manifest is written, or when the blob listing fails.
 * One unreadable or oversize blob never throws: it is listed under `skipped`.
 */
export async function runBackupTick(deps: BackupTickDeps, opts: { budgetMs?: number; graceMs?: number } = {}): Promise<TickResult> {
  const timing = { start: Date.now(), budgetMs: opts.budgetMs ?? DEFAULT_BUDGET_MS, graceMs: opts.graceMs ?? DEFAULT_GRACE_MS };
  const { store } = deps;
  const runId = dateKey(deps.now());

  // (0) The vault key, decided before anything is written.
  const root = await store.list(store.rootId);
  const vault = await resolveVault(store, root, deps.masterKey);
  const dataKey = vault?.dataKey ?? null;
  const encrypted = dataKey !== null;

  // (1) The run folder; a finished run is left alone.
  const dailyFolder = await store.ensureFolder(store.rootId, DAILY_FOLDER);
  const runFolder = await store.ensureFolder(dailyFolder, runId);
  const finished = await readManifest(store, runFolder).catch((error: unknown) => {
    if (error instanceof ManifestError) return null; // damaged: it gets rewritten at the end
    throw error;
  });
  if (finished) {
    return { runId, status: finished.status, uploaded: 0, remaining: 0, skipped: finished.blobs.skipped, encrypted: finished.encryption !== "none" };
  }

  const ctx: Ctx = {
    store,
    runId,
    runFolder,
    dataKey,
    uploaded: 0,
    async put(folderId, name, data) {
      let entry: DriveEntry;
      try {
        entry = await store.upload(folderId, name, data, { mimeType: mimeFor(name) });
      } catch (error) {
        throw explainDriveError(error);
      }
      if (!storedIntact(entry, data.length, md5Hex(data))) {
        throw new Error(`Google Drive stored "${name}" incorrectly (its size or checksum does not match what was sent), so the backup stopped.`);
      }
      ctx.uploaded += 1;
      return entry;
    },
  };

  if (vault?.isNew) await ctx.put(store.rootId, VAULT_KEY_FILE, json({ formatVersion: 1, encryption: vault.encryption } satisfies VaultKeyFile));
  if (!root.some((e) => !e.isFolder && e.name === README_FILE)) await ctx.put(store.rootId, README_FILE, Buffer.from(README_TEXT, "utf8"));

  // (2) The database, unless an earlier tick already finished it.
  const dbIndex = (await readDbIndex(store, runFolder)) ?? (await writeDatabase(ctx, deps));

  // (3) The files, until the time budget is spent.
  const files = await copyBlobFiles(ctx, deps.blobs, timing);
  if (!files.finished) {
    return { runId, status: "in-progress", uploaded: ctx.uploaded, remaining: files.remaining, skipped: files.skipped, encrypted };
  }

  // (4) The run's indexes, then the manifest LAST.
  const status = await writeManifest(ctx, deps, dbIndex, vault?.encryption ?? "none", files.entries, files.skipped);
  return { runId, status, uploaded: ctx.uploaded, remaining: files.remaining, skipped: files.skipped, encrypted };
}

type Vault = { dataKey: Buffer; encryption: EncryptionInfo; isNew: boolean } | null;

/** Reads (or, for the first keyed run, makes) the vault key. Writes nothing; a new key is uploaded by the caller. */
async function resolveVault(store: DriveStore, root: DriveEntry[], masterKey: Buffer | null): Promise<Vault> {
  const file = root.find((e) => !e.isFolder && e.name === VAULT_KEY_FILE);
  if (!file) return masterKey ? { ...createVaultKey(masterKey), isNew: true } : null;
  if (!masterKey) throw new EncryptionKeyMissingError();
  const { encryption } = parseVaultKeyFile((await store.download(file.id)).toString("utf8"));
  return { dataKey: openVaultKey(masterKey, encryption), encryption, isNew: false };
}

async function readDbIndex(store: DriveStore, runFolder: string): Promise<DbIndex | null> {
  const file = (await store.list(runFolder)).find((e) => !e.isFolder && e.name === DB_INDEX_FILE);
  if (!file) return null;
  const text = (await store.download(file.id)).toString("utf8");
  try {
    const parsed = JSON.parse(text) as Partial<DbIndex>;
    if (typeof parsed.snapshotVersion === "number" && typeof parsed.createdAt === "string" && parsed.tables && typeof parsed.tables === "object") {
      return parsed as DbIndex;
    }
  } catch {
    // Damaged marker: the database is written again, replacing the same file names.
  }
  return null;
}

/** Snapshot once, then write every table as gzip (and encrypted) parts; db-index.json goes up last. */
async function writeDatabase(ctx: Ctx, deps: BackupTickDeps): Promise<DbIndex> {
  const snapshot = await deps.snapshot();
  const tablesFolder = await ctx.store.ensureFolder(ctx.runFolder, TABLES_FOLDER);
  const tables: Record<string, TableEntry> = {};

  for (const [table, tableRows] of Object.entries(snapshot.tables)) {
    if (OMITTED_TABLES.includes(table)) continue;
    const parts: PartEntry[] = [];
    for (const [i, chunk] of splitParts(tableRows).entries()) {
      const file = partFileName(table, i + 1);
      const gzipped = gzipJson(chunk);
      const sealed = ctx.dataKey ? encryptBuffer(ctx.dataKey, gzipped, aadPart(ctx.runId, file)) : { data: gzipped, crypt: undefined };
      await ctx.put(tablesFolder, file, sealed.data);
      parts.push({ file, rows: chunk.length, bytes: sealed.data.length, sha256: sha256Hex(sealed.data), ...(sealed.crypt && { crypt: sealed.crypt }) });
    }
    tables[table] = { rows: tableRows.length, parts };
  }

  const dbIndex: DbIndex = { snapshotVersion: snapshot.version, createdAt: deps.now().toISOString(), tables };
  await ctx.put(ctx.runFolder, DB_INDEX_FILE, json(dbIndex));
  return dbIndex;
}

type Candidate = { item: BlobItem; name: string };
type Pool = { folders: Record<BlobItem["store"], string>; files: Map<string, DriveEntry> };
type Timing = { start: number; budgetMs: number; graceMs: number };

/** Lists the pool once, copies what is missing until the budget is spent, and says whether every file is now settled. */
async function copyBlobFiles(ctx: Ctx, blobs: BlobSource, timing: Timing) {
  const [items, pool] = await Promise.all([blobs.list(), listPool(ctx.store)]);
  const entries: BlobIndexEntry[] = [];
  const skipped: Skipped[] = [];
  const missing: Candidate[] = [];

  for (const item of items) {
    let name: string;
    try {
      name = poolFileName(item);
    } catch {
      skipped.push({ pathname: item.pathname, reason: "no usable etag, so it cannot be copied safely" });
      continue;
    }
    if (item.size > MAX_BLOB_BYTES) {
      skipped.push({ pathname: item.pathname, reason: `larger than the ${MAX_BLOB_BYTES / MB} MB limit (${Math.ceil(item.size / MB)} MB), not copied` });
      continue;
    }
    const found = pool.files.get(`${item.store}/${name}`);
    if (found && isCurrent(found, item)) entries.push(indexEntry(item, name, found.id, found.appProperties));
    else missing.push({ item, name });
  }

  // Smallest first: a file too big to finish in time then comes last and cannot starve the rest.
  missing.sort((a, b) => a.item.size - b.item.size);
  let next = 0;
  let copied = 0;
  for (; next < missing.length && Date.now() - timing.start < timing.budgetMs; next++) {
    const result = await copyWithRetry(ctx, blobs, pool, missing[next], timing);
    if ("entry" in result) {
      entries.push(result.entry);
      copied += 1;
    } else {
      skipped.push({ pathname: missing[next].item.pathname, reason: result.reason });
    }
  }

  // Everything tried failed and time ran out: finish as partial now, or a chain of ticks would never end.
  const gaveUp = next > 0 && copied === 0;
  if (gaveUp) {
    for (const { item } of missing.slice(next)) skipped.push({ pathname: item.pathname, reason: "not copied: every file tried before it failed, so the backup stopped" });
  }
  return { entries, skipped, remaining: missing.length - copied, finished: next >= missing.length || gaveUp };
}

async function listPool(store: DriveStore): Promise<Pool> {
  const blobsFolder = await store.ensureFolder(store.rootId, BLOBS_FOLDER);
  const folders = { main: await store.ensureFolder(blobsFolder, "main"), assets: await store.ensureFolder(blobsFolder, "assets") };
  const files = new Map<string, DriveEntry>();
  for (const which of ["main", "assets"] as const) {
    for (const entry of await store.list(folders[which])) if (!entry.isFolder) files.set(`${which}/${entry.name}`, entry);
  }
  return { folders, files };
}

/** A pooled file counts as present when its etag (or the etag's hash, for a long one), size and plaintext hash are on record. */
function isCurrent(found: DriveEntry, item: BlobItem): boolean {
  return found.size === item.size && found.appProperties.etag === etagProperty(item.etag) && /^[0-9a-f]{64}$/.test(found.appProperties.sha256 ?? "");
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

/** One attempt failed. `retry` is false when trying again is pointless (out of time). */
class CopyFailure extends Error {
  readonly retry: boolean;
  constructor(message: string, retry: boolean) {
    super(message);
    this.retry = retry;
  }
}

/** Two tries per file. A permission or quota error from Drive is not about this file and is thrown instead. */
async function copyWithRetry(ctx: Ctx, blobs: BlobSource, pool: Pool, candidate: Candidate, timing: Timing): Promise<{ entry: BlobIndexEntry } | { reason: string }> {
  let reason = "";
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      return { entry: await copyOnce(ctx, blobs, pool, candidate, timing.start + timing.budgetMs + timing.graceMs - Date.now()) };
    } catch (error) {
      if (!(error instanceof CopyFailure)) throw error;
      reason = error.retry ? `${error.message} (after 2 tries)` : error.message;
      if (!error.retry) break;
    }
  }
  return { reason };
}

/**
 * Copies one blob into the pool. The bytes go through a temporary file first because
 * Drive wants the plaintext hash, the nonce and the authentication tag up front, and
 * those exist only after the last byte: the file is read once from Blob, hashed and
 * encrypted on the way to disk, then uploaded from disk. Only ciphertext is written
 * when the vault is keyed. The temporary folder is always removed.
 */
async function copyOnce(ctx: Ctx, blobs: BlobSource, pool: Pool, { item, name }: Candidate, msLeft: number): Promise<BlobIndexEntry> {
  const dir = await mkdtemp(join(tmpdir(), TEMP_PREFIX));
  const signal = AbortSignal.timeout(Math.max(1, msLeft));
  const tooSlow = () => new CopyFailure("took too long to copy", false);
  try {
    const file = join(dir, "blob");
    const plain = tap("sha256");
    const stored = tap("md5");
    const encrypt = ctx.dataKey ? createEncryptStream(ctx.dataKey, aadPoolFile(item.store, name)) : null;

    try {
      const source = await blobs.open(item);
      await pipeline([source, plain.stream, ...(encrypt ? [encrypt.stream] : []), stored.stream, createWriteStream(file)], { signal });
    } catch {
      throw signal.aborted ? tooSlow() : new CopyFailure("could not be read from Vercel Blob", true);
    }
    if (plain.bytes() !== item.size) throw new CopyFailure("changed while it was being copied", true);

    const crypt = encrypt?.crypt();
    const sha256 = plain.digest();
    const appProperties = { sha256, etag: etagProperty(item.etag), ...(crypt && { nonce: crypt.nonce, tag: crypt.tag }) };
    const body = createReadStream(file);
    signal.addEventListener("abort", () => body.destroy(new Error("The copy took too long")), { once: true });
    let entry: DriveEntry;
    try {
      entry = await ctx.store.upload(pool.folders[item.store], name, body, { appProperties });
    } catch (error) {
      if (signal.aborted) throw tooSlow();
      const explained = explainDriveError(error);
      if (explained instanceof DriveAccessError) throw explained;
      throw new CopyFailure("could not be saved to Google Drive", true);
    } finally {
      body.destroy();
    }
    if (!storedIntact(entry, item.size, stored.digest())) throw new CopyFailure("was not stored correctly in Google Drive", true);

    ctx.uploaded += 1;
    return indexEntry(item, name, entry.id, appProperties);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}

/** Writes pool-refs.json (plain), the blob index (locked when keyed), then manifest.json LAST. */
async function writeManifest(
  ctx: Ctx,
  deps: BackupTickDeps,
  dbIndex: DbIndex,
  encryptionInfo: Manifest["encryption"],
  unsorted: BlobIndexEntry[],
  skipped: Skipped[]
): Promise<"complete" | "partial"> {
  const entries = [...unsorted].sort((a, b) => (a.store + a.pathname < b.store + b.pathname ? -1 : 1));
  await ctx.put(ctx.runFolder, POOL_REFS_FILE, json([...new Set(entries.map((e) => `${e.store}/${e.driveFileName}`))].sort()));

  const gzipped = gzipJson(entries);
  const sealed = ctx.dataKey ? encryptBuffer(ctx.dataKey, gzipped, aadBlobIndex(ctx.runId)) : { data: gzipped, crypt: undefined };
  await ctx.put(ctx.runFolder, BLOBS_INDEX_FILE, sealed.data);
  const index = { file: BLOBS_INDEX_FILE, bytes: sealed.data.length, sha256: sha256Hex(sealed.data), ...(sealed.crypt && { crypt: sealed.crypt }) };

  const blobBytes = entries.reduce((sum, e) => sum + e.size, 0);
  const partBytes = Object.values(dbIndex.tables).reduce((sum, t) => sum + t.parts.reduce((s, p) => s + p.bytes, 0), 0);
  const status = skipped.length > 0 ? "partial" : "complete";
  const manifest: Manifest = {
    formatVersion: FORMAT_VERSION,
    snapshotVersion: dbIndex.snapshotVersion,
    runId: ctx.runId,
    startedAt: dbIndex.createdAt,
    completedAt: deps.now().toISOString(),
    status,
    commitSha: deps.commitSha,
    encryption: encryptionInfo,
    omittedTables: [...OMITTED_TABLES],
    tables: dbIndex.tables,
    blobs: { index, count: entries.length, totalBytes: blobBytes, skipped },
    totalBytes: partBytes + index.bytes + blobBytes,
  };
  parseManifest(JSON.stringify(manifest)); // never write a manifest the reader would refuse
  await ctx.put(ctx.runFolder, MANIFEST_FILE, json(manifest));
  return status;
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

function json(value: unknown): Buffer {
  return Buffer.from(`${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function md5Hex(data: Buffer): string {
  return createHash("md5").update(data).digest("hex");
}

function mimeFor(name: string): string {
  return name.endsWith(".json") ? "application/json" : name.endsWith(".gz") ? "application/gzip" : "text/plain";
}

/** Drive answered with the size and checksum we sent (a store that does not report a checksum is judged by size alone). */
function storedIntact(entry: DriveEntry, size: number, md5: string): boolean {
  return (entry.size === null || entry.size === size) && (entry.md5 === null || entry.md5 === md5);
}

const ACCESS_REASONS = /storageQuotaExceeded|insufficientFilePermissions|forbidden|appNotAuthorizedToFile|DriveFileLimitExceeded/i;

/** A Drive error about space or permission becomes a DriveAccessError; anything else is returned as it came. */
function explainDriveError(error: unknown): unknown {
  if (typeof error !== "object" || error === null) return error;
  const { code, status, message, errors } = error as { code?: unknown; status?: unknown; message?: unknown; errors?: unknown };
  const reasons = Array.isArray(errors) ? errors.map((e) => String((e as { reason?: unknown })?.reason)) : [];
  if (reasons.some((r) => /rateLimit/i.test(r))) return error;
  const refused =
    Number(code ?? status) === 403 || reasons.some((r) => ACCESS_REASONS.test(r)) || /storage quota|insufficient (file )?permission/i.test(String(message ?? ""));
  return refused ? new DriveAccessError({ cause: error }) : error;
}

const README_TEXT = `HOW TO READ THIS BACKUP

This Drive holds a safety copy of the Venture Practices project management app.
Every night the app copies its whole database and every file people uploaded into
here. If the app is ever lost, this is enough to build it again.

WHAT IS IN HERE

  daily/          One folder per night, named by date (2026-12-03): the database
                  tables, a list of the uploaded files, and manifest.json, which
                  is always written LAST. A night with no manifest.json did not
                  finish, so do not rely on it.
  monthly/        A longer-lasting copy of the first finished night of each month.
  blobs/          The uploaded files (pictures, videos, PDFs), each kept once and
                  shared by every night that uses it.
  vault-key.json  The lock on this backup. Safe to keep here: it is useless
                  without the secret key below.

THE FILES ARE LOCKED

Before anything leaves the app it is locked with a secret key called
BACKUP_ENCRYPTION_KEY. The key is kept OUTSIDE Drive (in the app's settings on
Vercel and in the password manager), so nobody who gets into this Drive can read
the backup. If vault-key.json is here, everything in this vault is locked, and it
can only be opened with that key. Keep a safe copy of it.

HOW TO OPEN A .json.gz FILE

It is a text file squeezed to save room. Once unlocked, unzip it (7-Zip on
Windows, double-click on a Mac) and open the .json file inside in any text editor.
The restore script does the unlocking and unzipping for you.

Please do not rename, move or delete anything in here: the app and the restore
script find files by their exact names.

IF THE APP IS GONE

Follow docs/backup-restore-runbook.md in the app's code repository. It explains,
step by step, how to rebuild the app and its database from this backup.
`;
