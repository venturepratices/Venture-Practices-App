import type { DatabaseSnapshot } from "../backup";
import { README_FILE, README_TEXT } from "./backup-readme";
import { lockForeignProgress, readProgress, writeProgress } from "./blob-progress";
import { VAULT_KEY_FILE, aadBlobIndex, createVaultKey, encryptBuffer, openVaultKey, parseVaultKeyFile } from "./crypto";
import { DB_HALF_LIMIT_MS, readDbIndex, writeDatabase } from "./db-half";
import { DriveAccessError, DriveIntegrityError } from "./errors";
import { BLOBS_INDEX_FILE, DAILY_FOLDER, FORMAT_VERSION, MANIFEST_FILE, ManifestError, OMITTED_TABLES, POOL_REFS_FILE, dateKey, gzipJson, isRunId, parseManifest, sha256Hex } from "./format";
import {
  copyBlobFiles,
  explainDriveError,
  HARD_LIMIT_MS,
  hasLockedPoolFiles,
  skippedLabel,
  storedIntact,
  sweepStaleTempDirs,
  type Skipped,
} from "./pool-copy";
import { json, md5Hex, type Ctx } from "./run-ctx";
import { readManifest } from "./runs";
import type { BlobIndexEntry, BlobSource, DbIndex, DriveEntry, DriveStore, EncryptionInfo, Manifest, VaultKeyFile } from "./types";

export { WrongKeyError } from "./crypto";
export { README_FILE } from "./backup-readme";
export { BLOBS_PROGRESS_FILE } from "./blob-progress";
export { DB_INDEX_FILE, DatabaseHalfTooSlowError, StaleTablePartError } from "./db-half";
export { MAX_BLOB_BYTES, dataKeyId, poolStoredName } from "./pool-copy";
export type { Skipped } from "./pool-copy";

const DEFAULT_BUDGET_MS = 40_000;
/** How long past the budget one file may keep copying (the hard cap in pool-copy.ts still applies). */
const DEFAULT_GRACE_MS = 4_000;
/**
 * The latest the finalize may START, in function time (from startedAt). Copies stop by HARD_LIMIT_MS (42 s); slow Blob
 * or Drive listings can still push the finalize later. Its three puts (pool refs, the blob index, the manifest) take
 * about 3 to 6 s, so a start by 45 s ends by about 51 s, leaving room for one retry before the 60 s kill. Past it the
 * tick stays in progress, writing nothing, and the next tick (or the 09:30 cron) finalizes.
 */
export const FINALIZE_START_BY_MS = HARD_LIMIT_MS + 3_000;

export type BackupTickDeps = {
  store: DriveStore;
  snapshot: () => Promise<DatabaseSnapshot>;
  blobs: BlobSource;
  commitSha: string | null;
  now: () => Date;
  /** `BACKUP_ENCRYPTION_KEY` parsed by `parseMasterKey`, or null when it is not set. */
  masterKey: Buffer | null;
};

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

/** The vault holds locked files but its vault-key.json is gone: a new key would strand them, so the run stops. */
export class VaultKeyMissingError extends Error {
  constructor() {
    super(
      "This backup vault already holds locked files, but its vault key file (vault-key.json) is gone, so nothing was backed up. " +
        "Restore vault-key.json from another copy of the vault, or rebuild it from the encryption block of any manifest.json in the vault. " +
        "The app never makes a new key for a vault that already holds locked files."
    );
    this.name = "VaultKeyMissingError";
  }
}

/** The vault root holds more than one vault-key.json, so it is not clear which key locks the vault: the run stops. */
export class DuplicateVaultKeyError extends Error {
  constructor() {
    super(
      "The backup vault holds more than one vault-key.json and they are not the same, so it is not clear which key locks it, and nothing was backed up. " +
        "Keep the one that matches the encryption block of the newest manifest.json, move the other out of the vault by hand, and run the backup again."
    );
    this.name = "DuplicateVaultKeyError";
  }
}

type Vault = { dataKey: Buffer; encryption: EncryptionInfo; isNew: boolean } | null;

/**
 * One time-boxed slice of the daily backup. The folder contents are the state: a tick
 * finds out what is already in `daily/<runId>/` and in the blob pool and does the rest,
 * so a killed or out-of-time tick is simply followed by another. `manifest.json` goes in
 * LAST, so a run without one is incomplete by definition.
 *
 * `opts.runId` pins the run (a chain that crosses midnight UTC keeps going in the same
 * folder). Throws (and writes no manifest) when the vault key is missing or wrong, when
 * Drive fails while a table part or the manifest is written, or when Drive refuses for
 * lack of space or permission. One unreadable, oversize or never-answering blob, or a
 * Blob store that cannot be listed, never throws: it is listed under `skipped`.
 */
export type BackupTickOptions = {
  budgetMs?: number;
  graceMs?: number;
  runId?: string;
  /** Epoch ms the function started (before the lease and the writable check). Every budget and hard limit counts from it. Default: now. */
  startedAt?: number;
  /**
   * The last tick the chain will run today: once the database half is done, files this tick
   * cannot copy are listed as skipped ("not copied yet") and the run is finalized as partial,
   * so the database is restorable even when the Blob store holds more than a day can copy.
   */
  finish?: boolean;
};

export async function runBackupTick(deps: BackupTickDeps, opts: BackupTickOptions = {}): Promise<TickResult> {
  const timing = { start: opts.startedAt ?? Date.now(), budgetMs: opts.budgetMs ?? DEFAULT_BUDGET_MS, graceMs: opts.graceMs ?? DEFAULT_GRACE_MS };
  const { store } = deps;
  const runId = opts.runId ?? dateKey(deps.now());
  if (!isRunId(runId)) throw new RangeError(`runId must be a real date written like 2026-12-03, not "${runId}"`);
  await sweepStaleTempDirs();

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
    async put(folderId, name, data, appProperties, hint) {
      let entry: DriveEntry;
      try {
        entry = await store.upload(folderId, name, data, { mimeType: mimeFor(name), ...(appProperties && { appProperties }), ...(hint?.knownNew && { knownNew: true }) });
      } catch (error) {
        throw explainDriveError(error);
      }
      if (!storedIntact(entry, data.length, md5Hex(data))) {
        throw new DriveIntegrityError(`Google Drive stored "${name}" incorrectly (its size or checksum does not match what was sent), so the backup stopped.`);
      }
      ctx.uploaded += 1;
      return entry;
    },
  };

  if (vault?.isNew) await writeVaultKey(ctx, vault.encryption);
  if (!root.some((e) => !e.isFolder && e.name === README_FILE)) await ctx.put(store.rootId, README_FILE, Buffer.from(README_TEXT, "utf8"));

  // (2) The database, unless an earlier tick already finished it (and, when keyed, finished it locked).
  const dbIndex = (await readDbIndex(store, runFolder, dataKey)) ?? (await writeDatabase(ctx, deps, timing.start + DB_HALF_LIMIT_MS));

  // (3) The files, until the time budget is spent. What earlier ticks settled is kept for a store that cannot be listed now.
  const progress = await readProgress(store, runFolder, runId, dataKey);
  if (progress.mustLock && dataKey) await lockForeignProgress(ctx, dataKey);
  const files = await copyBlobFiles(ctx, deps.blobs, timing, progress.entries, opts.finish === true);
  if (!files.finished) {
    if (files.entries.length > 0) await writeProgress(ctx, files.entries);
    return { runId, status: "in-progress", uploaded: ctx.uploaded, remaining: files.remaining, skipped: files.skipped, encrypted };
  }

  // (4) The run's indexes, then the manifest LAST, but only while there is time for them (also on the last tick).
  if (Date.now() - timing.start > FINALIZE_START_BY_MS) {
    return { runId, status: "in-progress", uploaded: ctx.uploaded, remaining: files.remaining, skipped: files.skipped, encrypted };
  }
  const status = await writeManifest(ctx, deps, dbIndex, vault?.encryption ?? "none", files.entries, files.skipped);
  return { runId, status, uploaded: ctx.uploaded, remaining: files.remaining, skipped: files.skipped, encrypted };
}

/** Reads (or, for the first keyed run, makes) the vault key. Writes nothing; a new key is uploaded by the caller. */
async function resolveVault(store: DriveStore, root: DriveEntry[], masterKey: Buffer | null): Promise<Vault> {
  const files = root.filter((e) => !e.isFolder && e.name === VAULT_KEY_FILE);
  if (files.length === 0) {
    if (await hasLockedPoolFiles(store, root)) throw new VaultKeyMissingError();
    return masterKey ? { ...createVaultKey(masterKey), isNew: true } : null;
  }
  // Copies with the same bytes (a create whose answer was lost, then made again) are one key; any difference fails closed.
  // Every copy must be read: one that cannot be is never skipped (fail closed). The Google store's own errors carry
  // no file names or ids and keep their class (the alert lines depend on it); any other error is replaced by a fixed one.
  const [first, ...others] = await Promise.all(files.map((file) => store.download(file.id))).catch((error: unknown) => {
    const explained = explainDriveError(error);
    if (explained instanceof DriveAccessError || (explained instanceof Error && explained.name === "DriveHttpError")) throw explained;
    throw new Error("A vault-key.json could not be read, so it is not clear which key locks the vault, and nothing was backed up. Run the backup again.");
  });
  if (others.some((bytes) => !bytes.equals(first))) throw new DuplicateVaultKeyError();
  if (!masterKey) throw new EncryptionKeyMissingError();
  const { encryption } = parseVaultKeyFile(first.toString("utf8"));
  return { dataKey: openVaultKey(masterKey, encryption), encryption, isNew: false };
}

/** Uploads a brand new vault key and reads it back: another run writing its own key at the same moment would otherwise strand this run's files. */
async function writeVaultKey(ctx: Ctx, encryption: EncryptionInfo): Promise<void> {
  const body = json({ formatVersion: 1, encryption } satisfies VaultKeyFile);
  // Looked at again just before the write: an upload of an existing name would REPLACE another backup's key.
  if ((await ctx.store.list(ctx.store.rootId)).some((e) => !e.isFolder && e.name === VAULT_KEY_FILE)) {
    throw new DriveIntegrityError("A vault-key.json appeared while this backup was about to write its own (another backup may be writing its key). Nothing was written; run the backup again.");
  }
  const written = await ctx.put(ctx.store.rootId, VAULT_KEY_FILE, body);
  if (!(await ctx.store.download(written.id)).equals(body)) {
    throw new DriveIntegrityError("vault-key.json reads back differently from what was just written (another backup may be writing its own key). Nothing else was written; run the backup again.");
  }
}

/** Writes pool-refs.json (plain), the blob index (locked when keyed), then manifest.json LAST. */
async function writeManifest(
  ctx: Ctx,
  deps: BackupTickDeps,
  dbIndex: DbIndex,
  encryption: Manifest["encryption"],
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
    encryption,
    omittedTables: [...OMITTED_TABLES],
    tables: dbIndex.tables,
    // manifest.json is plain JSON: a keyed run lists skipped files by an opaque label, never by pathname.
    blobs: { index, count: entries.length, totalBytes: blobBytes, skipped: skipped.map((s) => ({ ...s, pathname: skippedLabel(s.pathname, ctx.dataKey) })) },
    totalBytes: partBytes + index.bytes + blobBytes,
    ...(dbIndex.staleParts && dbIndex.staleParts.length > 0 ? { staleParts: dbIndex.staleParts } : {}),
  };
  parseManifest(JSON.stringify(manifest)); // never write a manifest the reader would refuse
  await ctx.put(ctx.runFolder, MANIFEST_FILE, json(manifest));
  return status;
}

function mimeFor(name: string): string {
  return name.endsWith(".json") ? "application/json" : name.endsWith(".gz") ? "application/gzip" : "text/plain";
}
