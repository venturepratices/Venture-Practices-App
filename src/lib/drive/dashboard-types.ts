import type { BackupHealth } from "./health";

/**
 * What the Backups page (src/app/(app)/ops/backups) shows. Every value here is plain data that
 * survives JSON: no Date, no class, no function. Nothing in it is a secret: only the service
 * account's e-mail address (never its key), the folder ids, counts, dates and fixed sentences.
 * No Drive or Blob file name, error text or key ever reaches it. The only URLs in it are Google Drive
 * folder links (`https://drive.google.com/drive/folders/<id>`), built for admins by `driveFolderUrl` in
 * dashboard.ts, and only from an id that looks like a Drive id (an odd id gives `null`, never a link).
 */

/** The six protection layers, in the order the page lists them. */
export type BackupLayerId = "locked" | "secondCopy" | "addOnly" | "checked" | "watcher" | "tidy";

/**
 * `on`: in place. `off`: not in place (or a problem). `unknown`: the app cannot tell from here
 * (the watcher script lives outside the app, or Drive could not be asked just now). The page
 * counts only `on` as "in place".
 */
export type BackupLayerState = "on" | "off" | "unknown";

export type BackupLayer = {
  id: BackupLayerId;
  /** The layer's name, a fixed phrase. */
  title: string;
  state: BackupLayerState;
  /** One plain-English sentence, from a fixed template (only counts and dates are filled in). */
  detail: string;
};

/** `unfinished`: no manifest.json yet. `unreadable`: a manifest.json is there but cannot be read (kept, never trashed). */
export type BackupRunStatus = "complete" | "partial" | "unfinished" | "unreadable";

/** One daily run or monthly copy. Zeros and nulls for a run that never finished. */
export type BackupRunRow = {
  /** "2026-12-03" for a daily run, "2026-12" for a monthly copy. Safe to pass back to the check and restore actions. */
  runId: string;
  kind: "daily" | "monthly";
  /** Whole UTC days since the run's date. */
  ageDays: number;
  status: BackupRunStatus;
  /** Bytes the run holds in Drive. */
  totalBytes: number;
  tables: number;
  /** Database rows across all tables. */
  records: number;
  /** Uploaded files in the backup. */
  files: number;
  /** Files left out of the backup. A count only: the names and reasons are not passed on. */
  skippedFiles: number;
  /** Encrypted (the manifest says anything but "none"). */
  locked: boolean;
  /** ISO time the run finished, or null. */
  completedAt: string | null;
  /** ISO time of this run's last read-back check (its verified.json), or null. Monthly copies are not looked up: always null. */
  checkedAt: string | null;
  /** Whether that check found no problem. Null when there is no check. Show a tick only for `true`. */
  checkOk: boolean | null;
  /** A complete copy of this run is in the second vault. */
  onSecondCopy: boolean;
  /** Link to this backup's own folder in Google Drive, or null when its id does not look like a Drive id. Every status has one. */
  driveUrl: string | null;
};

export type BackupDashboardData = {
  configured: true;
  /** Always null here: a readable vault. A string means the vault could not be read (see BackupDashboard). */
  loadError: null;
  /** Straight from assessHealth: `status`, the newest complete run and the reasons (full sentences). */
  health: BackupHealth;
  /** ISO finish time of the newest complete daily run, or null when there is none. */
  lastCompleteAt: string | null;
  /** The newest 30 daily runs, newest first, every status. */
  rows: BackupRunRow[];
  /** The complete monthly copies, newest first (at most 24). */
  monthly: BackupRunRow[];
  /** How many complete copies the vault holds (all of them, not only the rows shown). */
  copiesKept: { daily: number; monthly: number };
  layers: BackupLayer[];
  where: {
    /** The vault folder id, as set in GOOGLE_DRIVE_BACKUP_FOLDER_ID. Not a secret. */
    folderId: string;
    /** Link to the vault folder in Google Drive, or null when the id does not look like a Drive id. */
    driveUrl: string | null;
    /** The second vault's folder id, as set in GOOGLE_DRIVE_MIRROR_FOLDER_ID, or null. */
    mirrorFolderId: string | null;
    /** Link to the second vault folder in Google Drive, or null when there is none or its id does not look like a Drive id. */
    mirrorDriveUrl: string | null;
    /** The `client_email` of the service account key. Never any other part of the key. */
    serviceAccountEmail: string | null;
  };
  /** Run ids (daily "2026-12-03", monthly "2026-12") whose manifest.json is there but unreadable. Show them. */
  keptUnreadable: string[];
  /** BACKUP_ENCRYPTION_KEY is not set (backups are saved unlocked): show the amber warning. */
  encryptionKeyMissing: boolean;
  /** A practice database is set up and safe to use: the restore dialog may offer the practice restore. */
  scratchRestoreReady: boolean;
  /** ISO time this was read. */
  generatedAt: string;
};

/**
 * `configured: false`: one or both settings are missing (`missing` holds the exact variable names).
 * `loadError`: a fixed sentence when a setting is wrong or Google Drive could not be read; no error text.
 * Otherwise the vault data. Tell the three apart with `result.configured` and then `result.loadError !== null`.
 */
export type BackupDashboard =
  | { configured: false; missing: string[]; serviceAccountEmail: string | null }
  | { configured: true; loadError: string }
  | BackupDashboardData;
