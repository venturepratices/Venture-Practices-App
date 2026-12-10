import type { BackupDashboardData, BackupLayer, BackupRunRow } from "@/lib/drive/dashboard-types";

/** Obviously fake Backups page data for the page and dialog tests. Nothing here is a real id, key or address. */

export const FAKE_EMAIL = "vp-backup@fake-project.iam.gserviceaccount.com";
export const DRIVE = "https://drive.google.com/drive/folders/";
export const NOW_ISO = "2026-12-03T12:00:00.000Z";

export function makeRow(over: Partial<BackupRunRow> = {}): BackupRunRow {
  const runId = over.runId ?? "2026-12-03";
  return {
    runId,
    kind: "daily",
    ageDays: 0,
    status: "complete",
    totalBytes: 48 * 1024 * 1024,
    tables: 79,
    records: 128402,
    files: 214,
    skippedFiles: 0,
    locked: true,
    completedAt: `${runId}T03:30:00.000Z`,
    checkedAt: `${runId}T09:31:00.000Z`,
    checkOk: true,
    onSecondCopy: true,
    driveUrl: `${DRIVE}folder-day-${runId}`,
    ...over,
  };
}

/** n daily rows, newest dated 2026-12-03, going back one day each. */
export function makeRows(count: number): BackupRunRow[] {
  return Array.from({ length: count }, (_, i) => {
    const day = new Date(Date.UTC(2026, 11, 3 - i)).toISOString().slice(0, 10);
    return makeRow({ runId: day, ageDays: i });
  });
}

export function makeMonth(monthId: string, over: Partial<BackupRunRow> = {}): BackupRunRow {
  return makeRow({ runId: monthId, kind: "monthly", ageDays: 20, completedAt: `${monthId}-01T03:30:00.000Z`, checkedAt: null, checkOk: null, driveUrl: `${DRIVE}folder-month-${monthId}`, ...over });
}

export const LAYERS: BackupLayer[] = [
  { id: "locked", title: "Scrambled before it leaves the app", state: "on", detail: "Locked with a key only you hold." },
  { id: "secondCopy", title: "A second copy in a different Google account", state: "on", detail: "The newest backup is also in the second Google account." },
  { id: "addOnly", title: "The app can add files but cannot delete them", state: "on", detail: "The app can add backups but cannot delete files." },
  { id: "checked", title: "Checked by reading it back", state: "on", detail: "Last checked 2 days ago, 214 files matched." },
  { id: "watcher", title: "A watcher outside the app", state: "unknown", detail: "A script in your own Google account emails you when no backup arrives for 2 days. The app cannot see that script." },
  { id: "tidy", title: "Older copies tidied automatically", state: "unknown", detail: "Cleanup is done by the guardian script, which the app cannot see." },
];

export function makeData(over: Partial<BackupDashboardData> = {}): BackupDashboardData {
  return {
    configured: true,
    loadError: null,
    health: { status: "ok", lastCompleteRunId: "2026-12-03", reasons: [] },
    lastCompleteAt: "2026-12-03T08:00:00.000Z",
    rows: makeRows(10),
    monthly: [makeMonth("2026-11"), makeMonth("2026-10")],
    copiesKept: { daily: 10, monthly: 2 },
    layers: LAYERS,
    where: {
      folderId: "folder-main-123",
      driveUrl: `${DRIVE}folder-main-123`,
      mirrorFolderId: "folder-mirror-456",
      mirrorDriveUrl: `${DRIVE}folder-mirror-456`,
      serviceAccountEmail: FAKE_EMAIL,
    },
    keptUnreadable: [],
    encryptionKeyMissing: false,
    scratchRestoreReady: false,
    generatedAt: NOW_ISO,
    ...over,
  };
}
