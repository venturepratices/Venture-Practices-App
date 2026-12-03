import { createHash } from "node:crypto";

import type { DatabaseSnapshot } from "../backup";
import { README_FILE, README_TEXT } from "./backup-readme";
import {
  VAULT_KEY_FILE,
  aadBlobIndex,
  aadBlobProgress,
  aadPart,
  createVaultKey,
  decryptBuffer,
  encryptBuffer,
  openVaultKey,
  parseVaultKeyFile,
} from "./crypto";
import { DriveIntegrityError } from "./errors";
import {
  BLOBS_INDEX_FILE,
  DAILY_FOLDER,
  FORMAT_VERSION,
  MANIFEST_FILE,
  ManifestError,
  OMITTED_TABLES,
  POOL_REFS_FILE,
  TABLES_FOLDER,
  dateKey,
  gunzipJson,
  gzipJson,
  isRunId,
  parseManifest,
  partFileName,
  sha256Hex,
  splitParts,
} from "./format";
import {
  copyBlobFiles,
  dataKeyId,
  explainDriveError,
  hasLockedPoolFiles,
  storedIntact,
  sweepStaleTempDirs,
  type PoolCtx,
  type Skipped,
} from "./pool-copy";
import { readManifest } from "./runs";
import type {
  BlobIndexEntry,
  BlobSource,
  CryptInfo,
  DbIndex,
  DriveEntry,
  DriveStore,
  EncryptionInfo,
  Manifest,
  PartEntry,
  TableEntry,
  VaultKeyFile,
} from "./types";

export { WrongKeyError } from "./crypto";
export { README_FILE } from "./backup-readme";
export { MAX_BLOB_BYTES, dataKeyId, poolStoredName } from "./pool-copy";
export type { Skipped } from "./pool-copy";

/** Internal resume marker: the database half of a run is finished. Plain JSON, written last of the database files. */
export const DB_INDEX_FILE = "db-index.json";
/** Internal resume record: the pool files an unfinished run has settled so far (locked when keyed). Readers ignore it. */
export const BLOBS_PROGRESS_FILE = "blobs-progress.json";

const DEFAULT_BUDGET_MS = 40_000;
/** How long past the budget one file may keep copying (the hard cap in pool-copy.ts still applies). */
const DEFAULT_GRACE_MS = 4_000;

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

/**
 * A locked redo of the database half found an older unlocked table file in today's run
 * folder that it could not replace (the backup account cannot delete it). The run stops
 * rather than finish with readable table data next to the locked parts.
 */
export class StaleTablePartError extends Error {
  constructor() {
    super(
      "Today's backup folder still holds an unlocked copy of a database table from before the key was set, and it could not be replaced, so the backup stopped. " +
        "Move today's run folder out of the vault by hand (or give the service account the Content manager role) and run the backup again."
    );
    this.name = "StaleTablePartError";
  }
}

type Ctx = PoolCtx & {
  runId: string;
  runFolder: string;
  /** Uploads a small file, checks Drive kept it intact and counts it. */
  put(folderId: string, name: string, data: Buffer): Promise<DriveEntry>;
};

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
export async function runBackupTick(deps: BackupTickDeps, opts: { budgetMs?: number; graceMs?: number; runId?: string } = {}): Promise<TickResult> {
  const timing = { start: Date.now(), budgetMs: opts.budgetMs ?? DEFAULT_BUDGET_MS, graceMs: opts.graceMs ?? DEFAULT_GRACE_MS };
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
    async put(folderId, name, data) {
      let entry: DriveEntry;
      try {
        entry = await store.upload(folderId, name, data, { mimeType: mimeFor(name) });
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
  const dbIndex = (await readDbIndex(store, runFolder, dataKey)) ?? (await writeDatabase(ctx, deps));

  // (3) The files, until the time budget is spent. What earlier ticks settled is kept for a store that cannot be listed now.
  const files = await copyBlobFiles(ctx, deps.blobs, timing, await readProgress(store, runFolder, runId, dataKey));
  if (!files.finished) {
    if (files.entries.length > 0) await writeProgress(ctx, files.entries);
    return { runId, status: "in-progress", uploaded: ctx.uploaded, remaining: files.remaining, skipped: files.skipped, encrypted };
  }

  // (4) The run's indexes, then the manifest LAST.
  const status = await writeManifest(ctx, deps, dbIndex, vault?.encryption ?? "none", files.entries, files.skipped);
  return { runId, status, uploaded: ctx.uploaded, remaining: files.remaining, skipped: files.skipped, encrypted };
}

/** Reads (or, for the first keyed run, makes) the vault key. Writes nothing; a new key is uploaded by the caller. */
async function resolveVault(store: DriveStore, root: DriveEntry[], masterKey: Buffer | null): Promise<Vault> {
  const file = root.find((e) => !e.isFolder && e.name === VAULT_KEY_FILE);
  if (!file) {
    if (await hasLockedPoolFiles(store, root)) throw new VaultKeyMissingError();
    return masterKey ? { ...createVaultKey(masterKey), isNew: true } : null;
  }
  if (!masterKey) throw new EncryptionKeyMissingError();
  const { encryption } = parseVaultKeyFile((await store.download(file.id)).toString("utf8"));
  return { dataKey: openVaultKey(masterKey, encryption), encryption, isNew: false };
}

/** Uploads a brand new vault key and reads it back: another run writing its own key at the same moment would otherwise strand this run's files. */
async function writeVaultKey(ctx: Ctx, encryption: EncryptionInfo): Promise<void> {
  const body = json({ formatVersion: 1, encryption } satisfies VaultKeyFile);
  const written = await ctx.put(ctx.store.rootId, VAULT_KEY_FILE, body);
  if (!(await ctx.store.download(written.id)).equals(body)) {
    throw new DriveIntegrityError("vault-key.json reads back differently from what was just written (another backup may be writing its own key). Nothing else was written; run the backup again.");
  }
}

/**
 * The finished database half of a run, or null when it must be (re)written: no marker,
 * a damaged marker, a listed part that is gone or the wrong size, or parts not locked the
 * way this tick is: unlocked parts (written before the key existed) or parts locked with
 * another data key (the vault key was recreated) for a keyed tick, locked parts for an
 * unkeyed one.
 */
async function readDbIndex(store: DriveStore, runFolder: string, dataKey: Buffer | null): Promise<DbIndex | null> {
  const inRun = await store.list(runFolder);
  const marker = inRun.find((e) => !e.isFolder && e.name === DB_INDEX_FILE);
  const tablesFolder = inRun.find((e) => e.isFolder && e.name === TABLES_FOLDER);
  if (!marker || !tablesFolder) return null;

  let index: DbIndex;
  let parts: PartEntry[];
  try {
    index = JSON.parse((await store.download(marker.id)).toString("utf8")) as DbIndex;
    if (typeof index.snapshotVersion !== "number" || typeof index.createdAt !== "string") return null;
    parts = Object.values(index.tables).flatMap((table) => table.parts);
  } catch {
    return null; // damaged marker (a failed download throws the same way, and rewriting is then harmless)
  }

  const sizes = new Map((await store.list(tablesFolder.id)).map((e) => [e.name, e.size]));
  const sameLock = dataKey ? index.dataKeyId === dataKeyId(dataKey) && parts.every((part) => part.crypt) : !index.dataKeyId && parts.every((part) => !part.crypt);
  const intact = sameLock && parts.every((part) => sizes.get(part.file) === part.bytes);
  return intact ? index : null;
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

  const staleParts = ctx.dataKey ? await lockStaleParts(ctx, ctx.dataKey, tablesFolder, tables) : [];
  const dbIndex: DbIndex = {
    snapshotVersion: snapshot.version,
    createdAt: deps.now().toISOString(),
    tables,
    ...(ctx.dataKey && { dataKeyId: dataKeyId(ctx.dataKey) }),
    ...(staleParts.length > 0 && { staleParts }),
  };
  await ctx.put(ctx.runFolder, DB_INDEX_FILE, json(dbIndex));
  return dbIndex;
}

/**
 * A locked redo can find files in `tables/` that it did not write this time: parts of an
 * earlier unlocked attempt of the same run whose names the new part list no longer has (a
 * table that shrank or went away). The backup account cannot delete them, so each one is
 * overwritten in place with a tiny locked stub, leaving no readable table data. Runs before
 * the marker is written: if one cannot be replaced the tick stops (StaleTablePartError) and
 * the half is never marked done. Returns the stale names, sorted, for the manifest.
 */
async function lockStaleParts(ctx: Ctx, dataKey: Buffer, tablesFolder: string, tables: Record<string, TableEntry>): Promise<string[]> {
  const written = new Set(Object.values(tables).flatMap((table) => table.parts.map((part) => part.file)));
  const stale = (await ctx.store.list(tablesFolder))
    .filter((e) => !e.isFolder && !written.has(e.name))
    .map((e) => e.name)
    .sort();
  for (const name of stale) {
    try {
      await ctx.put(tablesFolder, name, encryptBuffer(dataKey, Buffer.from("stale", "utf8"), aadPart(ctx.runId, name)).data);
    } catch {
      throw new StaleTablePartError();
    }
  }
  return stale;
}

type ProgressFile = { formatVersion: 1; dataKeyId: string | null; entries: string; crypt?: CryptInfo };

/**
 * Saves the pool files an unfinished run has settled so far (copied or found present),
 * so a later tick whose Blob listing fails can still put them in the index and refs.
 * The entries hold pathnames, so they are locked like the blob index when keyed.
 */
async function writeProgress(ctx: Ctx, entries: BlobIndexEntry[]): Promise<void> {
  const gzipped = gzipJson(entries);
  const sealed = ctx.dataKey ? encryptBuffer(ctx.dataKey, gzipped, aadBlobProgress(ctx.runId)) : { data: gzipped, crypt: undefined };
  const file: ProgressFile = {
    formatVersion: 1,
    dataKeyId: ctx.dataKey ? dataKeyId(ctx.dataKey) : null,
    entries: sealed.data.toString("base64"),
    ...(sealed.crypt && { crypt: sealed.crypt }),
  };
  await ctx.put(ctx.runFolder, BLOBS_PROGRESS_FILE, json(file));
}

/** What earlier ticks of this run settled, or nothing when there is no record, it is damaged, or it was written under another key (or none). */
async function readProgress(store: DriveStore, runFolder: string, runId: string, dataKey: Buffer | null): Promise<BlobIndexEntry[]> {
  const found = (await store.list(runFolder)).find((e) => !e.isFolder && e.name === BLOBS_PROGRESS_FILE);
  if (!found) return [];
  try {
    const file = JSON.parse((await store.download(found.id)).toString("utf8")) as ProgressFile;
    if (file.dataKeyId !== (dataKey ? dataKeyId(dataKey) : null)) return [];
    const data = Buffer.from(file.entries, "base64");
    const plain = dataKey ? decryptBuffer(dataKey, data, file.crypt as CryptInfo, aadBlobProgress(runId)) : data;
    const entries = gunzipJson<BlobIndexEntry[]>(plain);
    return Array.isArray(entries) ? entries : [];
  } catch {
    return []; // a damaged record only means fewer files are kept; the run is partial either way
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
    blobs: { index, count: entries.length, totalBytes: blobBytes, skipped },
    totalBytes: partBytes + index.bytes + blobBytes,
    ...(dbIndex.staleParts && dbIndex.staleParts.length > 0 ? { staleParts: dbIndex.staleParts } : {}),
  };
  parseManifest(JSON.stringify(manifest)); // never write a manifest the reader would refuse
  await ctx.put(ctx.runFolder, MANIFEST_FILE, json(manifest));
  return status;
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
