import type { Readable } from "node:stream";

/**
 * Shared types for the Google Drive backup vault. See
 * docs/superpowers/plans/2026-12-03-drive-backup-vault.md for the design.
 */

/** One file or folder inside a DriveStore. */
export type DriveEntry = {
  id: string;
  name: string;
  isFolder: boolean;
  /** Bytes. Null for folders. */
  size: number | null;
  /** Lowercase hex MD5 of the content. Null for folders, and for a store that does not compute it. */
  md5: string | null;
  /** ISO 8601. */
  modifiedTime: string;
  appProperties: Record<string, string>;
};

/**
 * What a store lets the app do. A Google Shared Drive Contributor can add
 * files but not trash them (`canTrash: false`), so retention is left to the
 * guardian script; a downloaded folder can do neither.
 */
export type DriveCapabilities = { canAdd: boolean; canTrash: boolean };

/**
 * Where backups live: Google Drive in production, memory in unit tests, a
 * downloaded folder on disk for an offline restore.
 *
 * Rules every implementation follows (tests/lib/drive/store-contract.ts):
 * - `upload` REPLACES a same-name file in that folder, so a retried upload
 *   never leaves a duplicate. `copy` does the same for its destination name.
 * - `list` never returns trashed entries (or anything inside a trashed folder).
 * - `trash` is recoverable. There is no permanent delete. A store whose
 *   `capabilities()` says `canTrash: false` throws from `trash`.
 * - A read-only store (LocalFolderStore) throws from every write method.
 */
export type DriveStore = {
  /** The id of the vault's root folder. */
  rootId: string;
  /** The id of the non-trashed folder `name` inside `parentId`, created if it is missing. */
  ensureFolder(parentId: string, name: string): Promise<string>;
  list(folderId: string): Promise<DriveEntry[]>;
  upload(folderId: string, name: string, body: Buffer | Readable, opts?: UploadOptions): Promise<DriveEntry>;
  download(fileId: string): Promise<Buffer>;
  openStream(fileId: string): Promise<Readable>;
  /** Server-side copy of a file into `folderId` under `name`. */
  copy(fileId: string, folderId: string, name: string): Promise<DriveEntry>;
  trash(id: string): Promise<void>;
  /** Proves the store accepts writes (a startup probe). Rejects with a plain-English reason when it does not. */
  checkWritable(): Promise<void>;
  /** What this store may do, so callers skip a retention pass they are not allowed to run instead of failing in it. */
  capabilities(): Promise<DriveCapabilities>;
};

/**
 * Options for `DriveStore.upload`. `knownNew`: the caller has just created the folder and
 * knows no file of this name is in it, so the FIRST attempt may skip looking the name up
 * (one Drive call saved per file). A retry always looks it up, so a create whose answer
 * was lost is found instead of repeated. A store that has no lookup to skip ignores it.
 */
export type UploadOptions = { mimeType?: string; appProperties?: Record<string, string>; knownNew?: boolean };

/** Every DriveStore method (everything but the `rootId` property). */
export type DriveOp = Exclude<keyof DriveStore, "rootId">;

/** One file in a Vercel Blob store. */
export type BlobItem = {
  store: "main" | "assets";
  pathname: string;
  size: number;
  etag: string;
  /** ISO 8601. */
  uploadedAt: string;
};

/** Where the app's uploaded files are read from (Vercel Blob in production, a fake in tests). */
export type BlobSource = {
  list(): Promise<BlobItem[]>;
  open(item: BlobItem): Promise<Readable>;
};

/**
 * What a reader needs, besides the key, to decrypt one file: the nonce it was
 * encrypted with and its authentication tag. Standard base64 of 12 and 16 bytes.
 */
export type CryptInfo = { nonce: string; tag: string };

/**
 * How a vault's data key is protected. The data key encrypts every file; the
 * master key (`BACKUP_ENCRYPTION_KEY`, which never lives in Drive) encrypts the
 * data key. Everything here is safe to store in Drive and in every manifest.
 * All values are standard base64 except `alg` and `keyId`.
 */
export type EncryptionInfo = {
  alg: "aes-256-gcm";
  /** The first 8 hex characters of the sha256 of the master key: tells a wrong key from a damaged file. */
  keyId: string;
  /** The data key, encrypted under the master key. */
  wrappedDataKey: string;
  wrapNonce: string;
  wrapTag: string;
};

/** vault-key.json in the vault root: the wrapped data key, so a restore needs only this file and the master key. */
export type VaultKeyFile = { formatVersion: 1; encryption: EncryptionInfo };

/**
 * One gzip JSON file holding up to PART_ROWS rows of a table. `file` is a file
 * name inside the run's `tables/` folder (compare `Manifest.blobs.index.file`,
 * which is relative to the run folder itself).
 *
 * `bytes` and `sha256` describe the file AS STORED (the ciphertext when the
 * run is encrypted), so integrity can be checked without the key. `crypt` is
 * present exactly when the file is encrypted.
 */
export type PartEntry = { file: string; rows: number; bytes: number; sha256: string; crypt?: CryptInfo };

export type TableEntry = { rows: number; parts: PartEntry[] };

/**
 * One line of a run's blobs-index.json.gz: which pooled Drive file holds this
 * Blob file. `sha256` is the hash of the PLAINTEXT and `size` the plaintext
 * size, which equals the stored size (AES-GCM adds no padding). `crypt` is
 * present when the pooled file is encrypted.
 */
export type BlobIndexEntry = {
  store: "main" | "assets";
  pathname: string;
  size: number;
  etag: string;
  uploadedAt: string;
  sha256: string;
  driveFileId: string;
  driveFileName: string;
  crypt?: CryptInfo;
};

/**
 * manifest.json, written LAST. A run folder with no valid manifest is
 * incomplete by definition.
 */
export type Manifest = {
  formatVersion: 1;
  /** `BACKUP_VERSION` of src/lib/backup.ts at the time of the run. */
  snapshotVersion: number;
  /** The UTC date the run started, "2026-12-03". */
  runId: string;
  /** ISO 8601. */
  startedAt: string;
  /** ISO 8601. */
  completedAt: string;
  /** "partial" means some files were skipped (see `blobs.skipped`). */
  status: "complete" | "partial";
  commitSha: string | null;
  /** "none" for a plaintext run; otherwise how the data key is wrapped (a copy of vault-key.json). */
  encryption: "none" | EncryptionInfo;
  omittedTables: string[];
  tables: Record<string, TableEntry>;
  blobs: {
    /**
     * The run's blob index. `file` is a name directly inside the RUN folder
     * (next to manifest.json, e.g. "blobs-index.json.gz"), NOT inside
     * `tables/`: unlike `PartEntry.file`, which is relative to `tables/`.
     * Null when the run has no blob index. `bytes` and `sha256` describe the
     * stored file (ciphertext when encrypted), like a part's.
     */
    index: { file: string; bytes: number; sha256: string; crypt?: CryptInfo } | null;
    count: number;
    totalBytes: number;
    skipped: { pathname: string; reason: string }[];
  };
  totalBytes: number;
  /**
   * File names in `tables/` left there by an earlier, unlocked attempt of this same run
   * that the run does not use. The backup account cannot delete them, so each one was
   * overwritten with a tiny locked stub that holds no table data. Readers ignore them.
   * Absent when there are none (older manifests never have it).
   */
  staleParts?: string[];
};

/**
 * Progress of the database half of a run: which tables are already written. `dataKeyId`
 * names the data key the parts were locked with (absent for an unlocked half);
 * `staleParts` is carried into the manifest.
 */
export type DbIndex = {
  snapshotVersion: number;
  createdAt: string;
  tables: Record<string, TableEntry>;
  dataKeyId?: string;
  staleParts?: string[];
};

/** One run folder under `daily/` or `monthly/`, as listRuns reports it. */
export type RunSummary = {
  runId: string;
  folderId: string;
  kind: "daily" | "monthly";
  /** True only when the folder holds a valid manifest.json. */
  complete: boolean;
  manifest: Manifest | null;
  /** Whole UTC days between now and the run date (never negative). */
  ageDays: number;
};
