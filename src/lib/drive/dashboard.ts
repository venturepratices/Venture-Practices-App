import { getDriveConfig } from "./config";
import { parseMasterKey } from "./crypto";
import { buildLayers, type LayerFacts } from "./dashboard-layers";
import { distinct, hasManifestFile, key, mapLimit, newestFirst, probeMirror, readCanTrash, readCheck, type Check } from "./dashboard-reads";
import type { BackupDashboard, BackupDashboardData, BackupRunRow } from "./dashboard-types";
import { runIdToDate } from "./format";
import { createGoogleDriveStore } from "./google-store";
import { assessHealth, type HealthExtra } from "./health";
import { isFutureRunId, listRuns } from "./runs";
import { scratchRefusal } from "./scratch-guard";
import type { DriveStore, RunSummary } from "./types";

export type {
  BackupDashboard,
  BackupDashboardData,
  BackupLayer,
  BackupLayerId,
  BackupLayerState,
  BackupRunRow,
  BackupRunStatus,
} from "./dashboard-types";
export { NOT_SET_UP_LAYERS } from "./dashboard-layers";

/**
 * The link to a folder in Google Drive, or null. The one place a Drive link is built: the id must look like a
 * Drive id (letters, digits, "_" and "-", 10 to 128 of them) and nothing else is ever put into the address, so
 * an odd id (a path, a quote, a script address, a whole link) gives no link rather than a broken or injected one.
 * Nothing is trimmed or cleaned up: an id with a space or a newline in it is refused.
 */
const DRIVE_ID = /^[A-Za-z0-9_-]{10,128}$/;
export function driveFolderUrl(id: string | null | undefined): string | null {
  return typeof id === "string" && DRIVE_ID.test(id) ? `https://drive.google.com/drive/folders/${id}` : null;
}

/**
 * Everything the Backups page shows, in one plain object (see dashboard-types.ts). It never
 * throws: a missing setting, a wrong setting and a Drive failure each come back as data, and
 * the only text that reaches the result is fixed sentences, counts, dates and folder ids.
 * A Drive error's own message, a file name, a URL or a key is never copied into it.
 *
 * Cost: one vault listing (a manifest read per run) plus at most 30 check-record lookups and
 * 40 unreadable-folder probes, five at a time, and the same listing of the second vault.
 */

type Env = Record<string, string | undefined>;

export type DashboardDeps = {
  /** Left out: process.env. */
  env?: Env;
  /** The main vault. Left out: built from the environment. */
  primary?: DriveStore;
  /** The second vault. `null` means none. Left out: built from the environment. */
  mirror?: DriveStore | null;
};

const JSON_VAR = "GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON";
const FOLDER_VAR = "GOOGLE_DRIVE_BACKUP_FOLDER_ID";
const MIRROR_PREFIX = "GOOGLE_DRIVE_MIRROR";
const MIRROR_FOLDER_VAR = "GOOGLE_DRIVE_MIRROR_FOLDER_ID";

const MAX_ROWS = 30;
const MAX_MONTHLY = 24;
const LOOKUPS_AT_ONCE = 5;
const MAX_UNREADABLE_PROBES = 40;
/** The newest this many complete daily runs are searched for a check record. Matches advance-steps.ts. */
const CHECK_LOOKBACK_RUNS = 8;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

const SETTINGS_ERROR = "A Google Drive backup setting in Vercel is wrong. Check the GOOGLE_DRIVE_ settings and the key they hold.";
const DRIVE_ERROR =
  "The backup vault could not be read from Google Drive just now. Try again in a minute, and check that the Drive is still shared with the backup account.";

export async function loadBackupDashboard(now: Date = new Date(), deps: DashboardDeps = {}): Promise<BackupDashboard> {
  const env = deps.env ?? process.env;
  const serviceAccountEmail = parseClientEmail(env[JSON_VAR]);
  const missing = [JSON_VAR, FOLDER_VAR].filter((name) => !clean(env[name]));
  if (missing.length > 0) return { configured: false, missing, serviceAccountEmail };

  let primary: DriveStore;
  let mirrorStore: DriveStore | null | "bad";
  try {
    primary = deps.primary ?? createGoogleDriveStore(getDriveConfig(env) ?? failSettings());
    mirrorStore = resolveMirror(env, deps.mirror);
  } catch {
    return { configured: true, loadError: SETTINGS_ERROR };
  }

  try {
    return await load(primary, mirrorStore, env, now, serviceAccountEmail);
  } catch {
    return { configured: true, loadError: DRIVE_ERROR };
  }
}

async function load(primary: DriveStore, mirrorStore: DriveStore | null | "bad", env: Env, now: Date, email: string | null): Promise<BackupDashboardData> {
  const [listed, mirror, canTrash] = await Promise.all([listRuns(primary, now), probeMirror(mirrorStore, now), readCanTrash(primary)]);
  // A folder dated in the future is never a backup (isFutureRunId): it gets no row, no count and no say in
  // "newest", and it only shows up through the health check, which fails the whole vault because of it.
  const futureRuns = listed.filter((r) => isFutureRunId(r.runId, now));
  const allRuns = listed.filter((r) => !isFutureRunId(r.runId, now));
  const dailies = distinct(allRuns, "daily");
  const monthlies = distinct(allRuns, "monthly");
  const rowRuns = dailies.slice(0, MAX_ROWS);
  const monthlyRuns = monthlies.filter((r) => r.complete).slice(0, MAX_MONTHLY);

  // Folders without a valid manifest: which of them hold a manifest.json that cannot be read?
  const incomplete = [...dailies, ...monthlies]
    .filter((r) => !r.complete)
    .sort(newestFirst)
    .slice(0, MAX_UNREADABLE_PROBES);
  const unreadable = new Set(
    (await mapLimit(incomplete, LOOKUPS_AT_ONCE, async (run) => ((await hasManifestFile(primary, run.folderId)) ? key(run) : null))).filter(
      (k): k is string => k !== null
    )
  );
  const checks = new Map(
    (await mapLimit(rowRuns.filter((r) => r.complete), LOOKUPS_AT_ONCE, async (run) => [key(run), await readCheck(primary, run.folderId)] as const)).filter(
      (entry): entry is readonly [string, Check] => entry[1] !== null
    )
  );

  const toRow = (run: RunSummary): BackupRunRow => rowOf(run, unreadable, checks.get(key(run)) ?? null, mirror.complete.has(key(run)));
  const rows = rowRuns.map(toRow);
  const monthly = monthlyRuns.map(toRow);

  const completeDailies = dailies.filter((r) => r.complete);
  const newest = completeDailies[0];
  const recentChecks = completeDailies
    .slice(0, CHECK_LOOKBACK_RUNS)
    .map((r) => checks.get(key(r)))
    .filter((c): c is Check => c !== undefined);
  const latestCheck = recentChecks.reduce<Check | null>((best, c) => (best === null || Date.parse(c.at) > Date.parse(best.at) ? c : best), null);

  const extra: HealthExtra = { lastVerifiedAt: latestCheck?.at ?? null };
  if (mirror.fact.kind === "ok") extra.mirror = { configured: true, latestCompleteRunId: mirror.fact.latestCompleteRunId };
  const health = assessHealth([...dailies, ...monthlies, ...futureRuns], now, extra);

  const keyState = keyStateOf(env);
  const facts: LayerFacts = {
    key: keyState,
    newest: newest ? { runId: newest.runId, locked: newest.manifest !== null && newest.manifest.encryption !== "none" } : null,
    mirror: mirror.fact,
    newestOnMirror: newest !== undefined && mirror.complete.has(key(newest)),
    mirrorBehindDays:
      newest && mirror.fact.kind === "ok" && mirror.fact.latestCompleteRunId !== null
        ? Math.round((runIdToDate(newest.runId).getTime() - runIdToDate(mirror.fact.latestCompleteRunId).getTime()) / MS_PER_DAY)
        : null,
    canTrash,
    check: latestCheck && {
      daysAgo: Math.max(0, Math.floor((now.getTime() - Date.parse(latestCheck.at)) / MS_PER_DAY)),
      ok: latestCheck.ok,
      checked: latestCheck.checked,
      keyChecked: latestCheck.keyChecked,
    },
    completeDaily: completeDailies.length,
  };

  return {
    configured: true,
    loadError: null,
    health,
    lastCompleteAt: newest?.manifest?.completedAt ?? null,
    rows,
    monthly,
    copiesKept: { daily: completeDailies.length, monthly: monthlies.filter((r) => r.complete).length },
    layers: buildLayers(facts),
    where: {
      folderId: clean(env[FOLDER_VAR]) ?? "",
      driveUrl: driveFolderUrl(clean(env[FOLDER_VAR])),
      mirrorFolderId: clean(env[MIRROR_FOLDER_VAR]) ?? null,
      mirrorDriveUrl: driveFolderUrl(clean(env[MIRROR_FOLDER_VAR])),
      serviceAccountEmail: email,
    },
    keptUnreadable: [...new Set(incomplete.filter((r) => unreadable.has(key(r))).map((r) => r.runId))],
    encryptionKeyMissing: keyState === "missing",
    scratchRestoreReady: scratchRefusal(env) === null,
    generatedAt: now.toISOString(),
  };
}

function rowOf(run: RunSummary, unreadable: Set<string>, check: Check | null, onSecondCopy: boolean): BackupRunRow {
  const m = run.manifest;
  const status = m ? m.status : unreadable.has(key(run)) ? "unreadable" : "unfinished";
  return {
    runId: run.runId,
    kind: run.kind,
    ageDays: run.ageDays,
    status,
    totalBytes: m?.totalBytes ?? 0,
    tables: m ? Object.keys(m.tables).length : 0,
    records: m ? Object.values(m.tables).reduce((sum, t) => sum + t.rows, 0) : 0,
    files: m?.blobs.count ?? 0,
    skippedFiles: m?.blobs.skipped.length ?? 0,
    locked: m !== null && m.encryption !== "none",
    completedAt: m?.completedAt ?? null,
    checkedAt: check?.at ?? null,
    checkOk: check?.ok ?? null,
    onSecondCopy: run.complete && onSecondCopy,
    driveUrl: driveFolderUrl(run.folderId),
  };
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

/** The main vault's settings are both set but getDriveConfig found nothing: cannot happen, but never build a store from nothing. */
function failSettings(): never {
  throw new Error("settings");
}

/** The second vault: `null` for none, "bad" for settings that are wrong (or that name the main folder). */
function resolveMirror(env: Env, injected: DriveStore | null | undefined): DriveStore | null | "bad" {
  if (injected !== undefined) return injected;
  try {
    const config = getDriveConfig(env, MIRROR_PREFIX);
    if (!config) return null;
    if (config.folderId === clean(env[FOLDER_VAR])) return "bad";
    return createGoogleDriveStore(config);
  } catch {
    return "bad";
  }
}

function keyStateOf(env: Env): "set" | "missing" | "invalid" {
  try {
    return parseMasterKey(env.BACKUP_ENCRYPTION_KEY) ? "set" : "missing";
  } catch {
    return "invalid";
  }
}

/** The `client_email` of the service account key (raw JSON or base64 of it), and nothing else from the key. Null when absent or unreadable. */
function parseClientEmail(raw: string | undefined): string | null {
  const text = clean(raw);
  if (!text) return null;
  const email = (parseObject(text) ?? parseObject(Buffer.from(text, "base64").toString("utf8")))?.client_email;
  if (typeof email !== "string") return null;
  const trimmed = email.trim();
  return trimmed.length <= 254 && /^[^\s@]+@[^\s@]+$/.test(trimmed) ? trimmed : null;
}

function parseObject(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function clean(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}
