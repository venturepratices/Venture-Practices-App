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
 * Where backups live: Google Drive in production, memory in unit tests, a
 * downloaded folder on disk for an offline restore.
 *
 * Rules every implementation follows (tests/lib/drive/store-contract.ts):
 * - `upload` REPLACES a same-name file in that folder, so a retried upload
 *   never leaves a duplicate. `copy` does the same for its destination name.
 * - `list` never returns trashed entries (or anything inside a trashed folder).
 * - `trash` is recoverable. There is no permanent delete.
 * - A read-only store (LocalFolderStore) throws from every write method.
 */
export type DriveStore = {
  /** The id of the vault's root folder. */
  rootId: string;
  /** The id of the non-trashed folder `name` inside `parentId`, created if it is missing. */
  ensureFolder(parentId: string, name: string): Promise<string>;
  list(folderId: string): Promise<DriveEntry[]>;
  upload(
    folderId: string,
    name: string,
    body: Buffer | Readable,
    opts?: { mimeType?: string; appProperties?: Record<string, string> }
  ): Promise<DriveEntry>;
  download(fileId: string): Promise<Buffer>;
  openStream(fileId: string): Promise<Readable>;
  /** Server-side copy of a file into `folderId` under `name`. */
  copy(fileId: string, folderId: string, name: string): Promise<DriveEntry>;
  trash(id: string): Promise<void>;
  /** Proves the store accepts writes (a startup probe). Rejects with a plain-English reason when it does not. */
  checkWritable(): Promise<void>;
};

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
 * One gzip JSON file holding up to PART_ROWS rows of a table. `file` is a file
 * name inside the run's `tables/` folder (compare `Manifest.blobs.index.file`,
 * which is relative to the run folder itself).
 */
export type PartEntry = { file: string; rows: number; bytes: number; sha256: string };

export type TableEntry = { rows: number; parts: PartEntry[] };

/** One line of a run's blobs-index.json.gz: which pooled Drive file holds this Blob file. */
export type BlobIndexEntry = {
  store: "main" | "assets";
  pathname: string;
  size: number;
  etag: string;
  uploadedAt: string;
  sha256: string;
  driveFileId: string;
  driveFileName: string;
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
  encryption: "none";
  omittedTables: string[];
  tables: Record<string, TableEntry>;
  blobs: {
    /**
     * The run's blob index. `file` is a name directly inside the RUN folder
     * (next to manifest.json, e.g. "blobs-index.json.gz"), NOT inside
     * `tables/`: unlike `PartEntry.file`, which is relative to `tables/`.
     * Null when the run has no blob index.
     */
    index: { file: string; bytes: number; sha256: string } | null;
    count: number;
    totalBytes: number;
    skipped: { pathname: string; reason: string }[];
  };
  totalBytes: number;
};

/** Progress of the database half of a run: which tables are already written. */
export type DbIndex = { snapshotVersion: number; createdAt: string; tables: Record<string, TableEntry> };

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
