/**
 * BACKUP GUARDIAN for the "Venture Practices App Backup" vault.
 * Google Apps Script, V8 runtime, no libraries.
 *
 * What it is: a small script that runs by itself in Google's cloud, once a day, as the
 * person who installs it (a Manager of the vault Shared Drive). It does not depend on the
 * app, Vercel or the database, so it still works if all of them are gone. Two jobs:
 *   WATCHDOG: emails you when no COMPLETE backup (a run folder with a readable
 *             manifest.json) exists from the last 2 days, or none at all.
 *   JANITOR:  moves old backups to the Drive trash, using exactly the same plan and the
 *             same safety guard as planRetention in src/lib/drive/retention.ts: keep 30
 *             dailies and 12 monthlies, never the newest 7, and never trash more than 2
 *             daily folders, 1 monthly folder or 200 pool files in one run (if the plan is
 *             bigger it trashes NOTHING of that kind and emails you instead).
 * The app's own Google account is only a Contributor: it can add files but cannot trash
 * them, so a hacked app cannot destroy backups. This script is what tidies the vault.
 *
 * It needs NO SECRETS: it runs as you, and no key, token or password is stored in it.
 * It only ever moves things to the Drive trash (kept 30 days, recoverable) and
 * never permanently deletes anything. Email goes to the account that runs it. It emails
 * only when something is wrong or the mass-deletion guard trips, never to say all is well.
 *
 * INSTALL (3 steps):
 *  (1) While signed in as DJ (a Manager of the vault Shared Drive), open script.google.com,
 *      create a new project and paste this whole file over the sample code. Then, in the
 *      left bar next to "Services", press "+" and add "Drive API" (version v3, keep the
 *      name Drive).
 *  (2) Project Settings, Script Properties, add VAULT_FOLDER_ID (the id of the "Venture
 *      Practices App Backup" folder: the text after /folders/ in its address).
 *      ONE GUARDIAN PER GOOGLE ACCOUNT: if you keep a second vault in another Google account,
 *      install a second copy of this script while signed in to THAT account, with its own
 *      VAULT_FOLDER_ID, so that no single account can delete both copies.
 *      MIRROR_FOLDER_ID is optional and only for one person who manages both vaults: it makes
 *      this one script check both, which removes the protection of two separate accounts.
 *  (3) In the editor choose installTrigger, press Run and accept the permission prompt
 *      (Drive, send email as you, calls to Google's own Drive API to read manifest.json
 *      files, and triggers). Google will probably say "Google hasn't verified this app".
 *      That is normal for your own script: click "Advanced", then "Go to <your project
 *      name> (unsafe)", then Allow. After that, open the Triggers page (the clock icon in
 *      the left bar) and check there is exactly one trigger, for dailyGuardian.
 *      Finally run dryRunGuardian once and read the log: it lists the runs it found and
 *      what it would trash, and emails nothing. The first real trash usually only happens
 *      once a 31st daily run exists, about a month from now (an old unused file or an
 *      abandoned unfinished run can go earlier), so for now it says "nothing to trash".
 *      It must list your runs and must NOT say "cannot trash": if it does, the account is
 *      not a Manager of the Shared Drive. It also looks at the parent folder of everything it
 *      would trash (or, with nothing to trash, of a small sample). Each vault should say
 *      "parent check works": that proves the last safety look before a real trash.
 *
 * Why the Drive advanced service and not DriveApp: Google's DriveApp reference says that
 * to access files or folders in shared drives you should use the advanced Drive service,
 * and its trash method is documented as owner-only. The advanced service takes the
 * supportsAllDrives flag, reports what the account may do, and can filter out trashed
 * items, exactly like the app's own Drive code in src/lib/drive/google-store.ts.
 *
 * If this script itself stops running (the trigger is deleted, the authorization is
 * revoked), the Backups page in the app warns that old backups are not being tidied once
 * there are more than 40. Check Apps Script's Executions page now and then.
 */

// ---------------------------------------------------------------------------
// Settings. The first block must equal the constants in src/lib/drive/retention.ts and
// health.ts (tests/lib/drive/guardian-script.test.ts checks that it does).
// ---------------------------------------------------------------------------

/** Complete daily runs kept. */
const KEEP_DAILY = 30;
/** Monthly copies kept. */
const KEEP_MONTHLY = 12;
/** The newest this many complete daily runs are never trashed, whatever else says so. */
const NEWEST_DAILY_FLOOR = 7;
/** An unfinished run is left alone while it is this many days old or younger. */
const UNFINISHED_GRACE_DAYS = 3;
/** One run never trashes more than this many daily folders, monthly folders or pool files. */
const MAX_TRASH_DAILY = 2;
const MAX_TRASH_MONTHLY = 1;
const MAX_TRASH_POOL = 200;
/** A pool file younger than this is never trashed (a run still being written has not listed it yet). */
const POOL_GRACE_DAYS = 3;
/** The newest complete backup may be at most STALE_AT_DAYS - 1 days old before the watchdog speaks. */
const STALE_AT_DAYS = 3;

// Layout of the vault (src/lib/drive/format.ts).
const DAILY_FOLDER = 'daily';
const MONTHLY_FOLDER = 'monthly';
const BLOBS_FOLDER = 'blobs';
const POOL_STORES = ['main', 'assets'];
const MANIFEST_FILE = 'manifest.json';
const POOL_REFS_FILE = 'pool-refs.json';
const FOLDER_MIME = 'application/vnd.google-apps.folder';

// Settings of the guardian itself.
const PROP_VAULT = 'VAULT_FOLDER_ID';
const PROP_MIRROR = 'MIRROR_FOLDER_ID';
const PROP_SOFT_SENT = 'SOFT_ALERT_LAST_SENT_MS';
/** The daily trigger fires in this hour of the script's time zone (after the app's 03:30 and 09:30 UTC backups for most zones). */
const TRIGGER_HOUR = 11;
/** Bump this whenever the script changes. It is logged by dryRunGuardian and printed in the footer of every email. */
const GUARDIAN_VERSION = '2026-12-03-4';
/**
 * Apps Script stops a run after 6 minutes; stop cleanly after 5. The 5 minutes are shared by the
 * vaults in slices: with two, the first may use up to half, the second gets everything that remains.
 */
const RUN_BUDGET_MS = 5 * 60 * 1000;
/** Conditions that do not change from day to day (see alertsForReport) are emailed at most this often. */
const SOFT_ALERT_EVERY_DAYS = 7;
const RETRY_ATTEMPTS = 3;
const MAX_NAMES_IN_EMAIL = 40;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

// ---------------------------------------------------------------------------
// Entry points
// ---------------------------------------------------------------------------

/** The daily trigger runs this. */
function dailyGuardian() {
  return runGuardian({ nowMs: Date.now(), dryRun: false });
}

/** Run this by hand to see what would happen: it logs the plan, trashes nothing and emails nothing. */
function dryRunGuardian() {
  Logger.log('Backup guardian version ' + GUARDIAN_VERSION);
  return runGuardian({ nowMs: Date.now(), dryRun: true });
}

/** Run this once: it (re)creates the one daily trigger for dailyGuardian and leaves other triggers alone. */
function installTrigger() {
  ScriptApp.getProjectTriggers().forEach(function (trigger) {
    if (trigger.getHandlerFunction() === 'dailyGuardian') ScriptApp.deleteTrigger(trigger);
  });
  ScriptApp.newTrigger('dailyGuardian').timeBased().everyDays(1).atHour(TRIGGER_HOUR).create();
  Logger.log('Installed one daily trigger for dailyGuardian, around hour ' + TRIGGER_HOUR + ' in this project time zone.');
}

// ---------------------------------------------------------------------------
// Pure functions: no Drive, no mail, no clock. The test file runs these against the
// TypeScript originals.
// ---------------------------------------------------------------------------

/** Run ids and month ids sort by date as plain text. */
function newestFirst_(a, b) {
  return a < b ? 1 : a > b ? -1 : 0;
}

/** A setting that is a whole number of at least 0; anything else (undefined, NaN) falls back so a bad setting can never mean "keep none". */
function wholeCount_(value, fallback) {
  if (value === undefined || Number.isNaN(value)) return fallback;
  return Math.max(0, Math.floor(value));
}

/** True for a real calendar date written YYYY-MM-DD (so "2026-02-30" is not a run id). */
function isRunId(s) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

/** True for YYYY-MM with a month from 01 to 12. */
function isMonthId(s) {
  return /^\d{4}-(0[1-9]|1[0-2])$/.test(s);
}

/** UTC midnight (milliseconds) of a run id's day, or of the first day of a month id's month. */
function runIdToMs(id) {
  const date = new Date(0);
  if (isRunId(id)) {
    date.setUTCFullYear(Number(id.slice(0, 4)), Number(id.slice(5, 7)) - 1, Number(id.slice(8, 10)));
  } else if (isMonthId(id)) {
    date.setUTCFullYear(Number(id.slice(0, 4)), Number(id.slice(5, 7)) - 1, 1);
  } else {
    throw new RangeError('Not a run id (YYYY-MM-DD) or a month id (YYYY-MM)');
  }
  return date.getTime();
}

function startOfUtcDay_(ms) {
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

/** Whole UTC days between nowMs and the run date, never negative. */
function ageDaysOf(runId, nowMs) {
  return Math.max(0, Math.floor((startOfUtcDay_(nowMs) - runIdToMs(runId)) / MS_PER_DAY));
}

/**
 * True when a run folder's name is dated in the future, which a real backup never is: someone who can only
 * add folders (a Contributor, or a stolen key) could plant a fake "newest" run named 2099-01-01 to hide the
 * real ones. The same rule as isFutureRunId in src/lib/drive/runs.ts:
 *   a daily id is in the future when its date is more than ONE UTC day after today (tomorrow is tolerated);
 *   a month id is in the future when it is after the current UTC month;
 *   a name that is neither is not "future" (such names are ignored everywhere already).
 */
function isFutureRunId_(id, nowMs) {
  if (isRunId(id)) return runIdToMs(id) > startOfUtcDay_(nowMs) + MS_PER_DAY;
  if (isMonthId(id)) return id > new Date(nowMs).toISOString().slice(0, 7);
  return false;
}

/** Whole months from the month id to the current UTC month (0 for this month). */
function monthsBefore_(monthId, nowMs) {
  const now = new Date(nowMs);
  return now.getUTCFullYear() * 12 + now.getUTCMonth() - (Number(monthId.slice(0, 4)) * 12 + Number(monthId.slice(5, 7)) - 1);
}

/**
 * Which backups to delete, newest first. The same function as planRetention in
 * src/lib/drive/retention.ts, and it must stay the same: input and output have the same
 * shape (plain objects, no dates).
 *   input:  { nowMs, daily: [{ id, complete, ageDays }], monthly: [monthId], keepDaily?, keepMonthly? }
 *   output: { deleteDaily: [runId], deleteMonthly: [monthId], futureRuns: [runId or monthId] }
 *
 * A run or month dated in the future (isFutureRunId_) is ignored: it is never kept, counted or deleted, and it
 * is returned in futureRuns so it can be reported. A complete daily run is deleted only when it is past the keep
 * count AND at least that many days old; a monthly copy only when it is past the keep count AND its month is at
 * least that many months before the current one. A fake that fills a gap in the dates can therefore only make
 * real runs live longer, never shorter.
 */
function planRetention(input) {
  if (typeof input.nowMs !== 'number' || !Number.isFinite(input.nowMs)) throw new RangeError('planRetention needs the current time (nowMs)');
  const nowMs = input.nowMs;
  const keepDaily = Math.max(wholeCount_(input.keepDaily, KEEP_DAILY), NEWEST_DAILY_FLOOR);
  const keepMonthly = wholeCount_(input.keepMonthly, KEEP_MONTHLY);

  const futureRuns = new Set();
  const dailyById = new Map();
  input.daily.forEach(function (run) {
    if (!isRunId(run.id)) return;
    if (isFutureRunId_(run.id, nowMs)) {
      futureRuns.add(run.id);
      return;
    }
    const seen = dailyById.get(run.id);
    dailyById.set(run.id, {
      complete: (seen ? seen.complete : false) || run.complete,
      ageDays: seen ? Math.min(seen.ageDays, run.ageDays) : run.ageDays,
    });
  });

  const deleteDaily = [];
  const completeIds = [];
  dailyById.forEach(function (run, id) {
    if (run.complete) completeIds.push(id);
    else if (run.ageDays > UNFINISHED_GRACE_DAYS) deleteDaily.push(id);
  });
  completeIds
    .sort(newestFirst_)
    .slice(keepDaily)
    .filter(function (id) {
      return dailyById.get(id).ageDays >= keepDaily;
    })
    .forEach(function (id) {
      deleteDaily.push(id);
    });

  const months = [];
  Array.from(new Set(input.monthly.filter(isMonthId))).forEach(function (id) {
    if (isFutureRunId_(id, nowMs)) futureRuns.add(id);
    else months.push(id);
  });
  const deleteMonthly = months
    .sort(newestFirst_)
    .slice(keepMonthly)
    .filter(function (id) {
      return monthsBefore_(id, nowMs) >= keepMonthly;
    });

  return { deleteDaily: deleteDaily.sort(newestFirst_), deleteMonthly: deleteMonthly, futureRuns: Array.from(futureRuns).sort(newestFirst_) };
}

/**
 * One retention pass on the folders, decided without touching Drive. The same decisions as
 * applyRetention in src/lib/drive/retention.ts, in the same order.
 *
 * runs: [{ kind: 'daily' | 'monthly', runId, folderId, complete, hasManifestFile, ageDays }]
 *   complete        the folder holds a manifest.json that parses as a valid manifest
 *   hasManifestFile the folder holds a FILE named manifest.json, readable or not
 *
 * THE RULE: an unfinished daily run is trashed only when its folder has NO manifest.json file
 * at all. A run whose manifest.json is there but unreadable (a newer format, a damaged file)
 * is kept, reported in keptUnreadable, and its pool files stay protected. Only complete
 * monthly copies enter the plan. The mass-deletion guard counts only what would really be trashed.
 * Folders dated in the future (isFutureRunId_) are not part of the pass at all: never trashed, never retained,
 * never a reason to wait for the pool sweep.
 *
 * Returns { trashFolders: [{ id, kind, runId, parentId }], trashedDaily, trashedMonthly, keptUnreadable,
 *           skipped: null | 'guard-tripped', wantedDaily, wantedMonthly,
 *           poolSweep: 'go' | 'blocked' | 'waiting' | 'no-retained-run', retained: [run] }
 */
function planFolderPass(allRuns, nowMs) {
  const runs = allRuns.filter(function (r) {
    return !isFutureRunId_(r.runId, nowMs);
  });
  const plan = planRetention({
    nowMs: nowMs,
    daily: runs
      .filter(function (r) {
        return r.kind === 'daily';
      })
      .map(function (r) {
        return { id: r.runId, complete: r.complete, ageDays: r.ageDays };
      }),
    monthly: runs
      .filter(function (r) {
        return r.kind === 'monthly' && r.complete;
      })
      .map(function (r) {
        return r.runId;
      }),
  });

  // Folders that are not complete: those the plan wants to delete as unfinished, and every
  // incomplete monthly copy. Those that hold a manifest.json file are kept, not trashed.
  const plannedDaily = new Set(plan.deleteDaily);
  const suspects = runs.filter(function (r) {
    return !r.complete && (r.kind === 'monthly' || plannedDaily.has(r.runId));
  });
  const unreadable = suspects.filter(function (r) {
    return r.hasManifestFile;
  });
  const unreadableFolders = new Set(
    unreadable.map(function (r) {
      return r.folderId;
    })
  );
  const unreadableDaily = new Set(
    unreadable
      .filter(function (r) {
        return r.kind === 'daily';
      })
      .map(function (r) {
        return r.runId;
      })
  );
  const keptUnreadable = Array.from(
    new Set(
      unreadable.map(function (r) {
        return r.runId;
      })
    )
  ).sort(newestFirst_);

  // Only what will really be trashed counts against the guard.
  const deleteDaily = plan.deleteDaily.filter(function (id) {
    return !unreadableDaily.has(id);
  });
  const deleteMonthly = plan.deleteMonthly;

  if (deleteDaily.length > MAX_TRASH_DAILY || deleteMonthly.length > MAX_TRASH_MONTHLY) {
    return {
      trashFolders: [],
      trashedDaily: [],
      trashedMonthly: [],
      keptUnreadable: keptUnreadable,
      skipped: 'guard-tripped',
      wantedDaily: deleteDaily,
      wantedMonthly: deleteMonthly,
      poolSweep: 'blocked',
      retained: [],
    };
  }

  const dailyDoomed = new Set(deleteDaily);
  const monthlyDoomed = new Set(deleteMonthly);
  const isDoomed = function (r) {
    return r.kind === 'daily' ? dailyDoomed.has(r.runId) : r.complete && monthlyDoomed.has(r.runId);
  };

  const trashFolders = runs.filter(isDoomed).map(function (r) {
    return { id: r.folderId, kind: r.kind, runId: r.runId, parentId: r.parentId };
  });

  // A run that is still being written has uploaded pool files that no complete run lists
  // yet. Leave the whole pool alone until it finishes or is given up on.
  const waiting = runs.some(function (r) {
    return r.kind === 'daily' && !r.complete && r.ageDays <= UNFINISHED_GRACE_DAYS;
  });

  // Every run that stays: the complete ones, and the kept unreadable ones (their files must stay restorable).
  const retained = runs.filter(function (r) {
    return unreadableFolders.has(r.folderId) || (r.complete && !isDoomed(r));
  });

  return {
    trashFolders: trashFolders,
    trashedDaily: deleteDaily,
    trashedMonthly: deleteMonthly,
    keptUnreadable: keptUnreadable,
    skipped: null,
    wantedDaily: deleteDaily,
    wantedMonthly: deleteMonthly,
    // With nothing retained there is nothing saying which pool files are in use.
    poolSweep: waiting ? 'waiting' : retained.length === 0 ? 'no-retained-run' : 'go',
    retained: retained,
  };
}

/**
 * Which pool files to trash. refLists: one array of "<store>/<fileName>" per retained run
 * (every one already known to be a readable list). poolEntries: [{ id, store, name, modifiedMs }]
 * for the FILES in blobs/main and blobs/assets (not shape-checked: any unlisted file counts).
 * A file is trashable when no run lists "<store>/<name>" and it is older than POOL_GRACE_DAYS
 * (a file with an unreadable date is never trashable). More than MAX_TRASH_POOL means trash none.
 * Returns { trashIds, skipped: null | 'guard-tripped', wanted }.
 */
function planPoolSweep(refLists, poolEntries, nowMs) {
  const referenced = new Set();
  refLists.forEach(function (refs) {
    refs.forEach(function (ref) {
      referenced.add(ref);
    });
  });
  const trashIds = [];
  poolEntries.forEach(function (entry) {
    if (referenced.has(entry.store + '/' + entry.name)) return;
    if (Number.isFinite(entry.modifiedMs) && nowMs - entry.modifiedMs > POOL_GRACE_DAYS * MS_PER_DAY) trashIds.push(entry.id);
  });
  if (trashIds.length > MAX_TRASH_POOL) return { trashIds: [], skipped: 'guard-tripped', wanted: trashIds.length };
  return { trashIds: trashIds, skipped: null, wanted: trashIds.length };
}

/**
 * The watchdog. runs: [{ kind?, runId, complete }] (kind defaults to 'daily'; only complete
 * daily runs count, so a newer unfinished run is not a backup). Returns null when the newest
 * complete run is less than STALE_AT_DAYS days old, otherwise
 * { kind: 'none' | 'stale', newestCompleteRunId, ageDays, message }.
 * The same rule as assessHealth in src/lib/drive/health.ts.
 */
function assessWatchdog(runs, nowMs) {
  let newest = null;
  runs.forEach(function (r) {
    const isDaily = r.kind === undefined || r.kind === 'daily';
    // A run dated in the future is never a backup: it cannot be the newest one.
    if (isDaily && r.complete === true && isRunId(r.runId) && !isFutureRunId_(r.runId, nowMs) && (newest === null || r.runId > newest)) newest = r.runId;
  });
  if (newest === null) {
    return { kind: 'none', newestCompleteRunId: null, ageDays: null, message: 'There is no complete backup in the vault.' };
  }
  const age = ageDaysOf(newest, nowMs);
  if (age >= STALE_AT_DAYS) {
    return {
      kind: 'stale',
      newestCompleteRunId: newest,
      ageDays: age,
      message:
        'No complete backup in the last ' + (STALE_AT_DAYS - 1) + ' days. The newest complete backup is from ' + newest + ', ' + age + ' days ago.',
    };
  }
  return null;
}

// manifest.json check: a port of manifestSchema and parseManifest in src/lib/drive/format.ts.
// The test file feeds both the same manifests (about 70) and compares the verdicts.

const ISO_DATE_SOURCE =
  '(?:(?:\\d\\d[2468][048]|\\d\\d[13579][26]|\\d\\d0[48]|[02468][048]00|[13579][26]00)-02-29|\\d{4}-(?:(?:0[13578]|1[02])-(?:0[1-9]|[12]\\d|3[01])|(?:0[469]|11)-(?:0[1-9]|[12]\\d|30)|(?:02)-(?:0[1-9]|1\\d|2[0-8])))';
const ISO_TIME_SOURCE = '(?:[01]\\d|2[0-3]):[0-5]\\d(?::[0-5]\\d(?:\\.\\d+)?)?';
const ISO_DATETIME = new RegExp('^' + ISO_DATE_SOURCE + 'T(?:' + ISO_TIME_SOURCE + '(?:Z|([+-](?:[01]\\d|2[0-3]):[0-5]\\d)))$');
const SHA256_HEX = /^[0-9a-f]{64}$/;

function isObject_(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}
function isNonNegativeInt_(v) {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
}
function isNonEmptyString_(v) {
  return typeof v === 'string' && v.length >= 1;
}
function isCryptInfo_(v) {
  return isObject_(v) && isNonEmptyString_(v.nonce) && isNonEmptyString_(v.tag);
}
function isEncryption_(v) {
  if (v === 'none') return true;
  return (
    isObject_(v) &&
    v.alg === 'aes-256-gcm' &&
    isNonEmptyString_(v.keyId) &&
    isNonEmptyString_(v.wrappedDataKey) &&
    isNonEmptyString_(v.wrapNonce) &&
    isNonEmptyString_(v.wrapTag)
  );
}
function isPartEntry_(v) {
  return (
    isObject_(v) &&
    isNonEmptyString_(v.file) &&
    isNonNegativeInt_(v.rows) &&
    isNonNegativeInt_(v.bytes) &&
    typeof v.sha256 === 'string' &&
    SHA256_HEX.test(v.sha256) &&
    (v.crypt === undefined || isCryptInfo_(v.crypt))
  );
}
function isTableEntry_(v) {
  return isObject_(v) && isNonNegativeInt_(v.rows) && Array.isArray(v.parts) && v.parts.every(isPartEntry_);
}
function isBlobs_(v) {
  if (!isObject_(v)) return false;
  const index = v.index;
  const indexOk =
    index === null ||
    (isObject_(index) &&
      isNonEmptyString_(index.file) &&
      isNonNegativeInt_(index.bytes) &&
      typeof index.sha256 === 'string' &&
      SHA256_HEX.test(index.sha256) &&
      (index.crypt === undefined || isCryptInfo_(index.crypt)));
  return (
    indexOk &&
    isNonNegativeInt_(v.count) &&
    isNonNegativeInt_(v.totalBytes) &&
    Array.isArray(v.skipped) &&
    v.skipped.every(function (s) {
      return isObject_(s) && typeof s.pathname === 'string' && typeof s.reason === 'string';
    })
  );
}

/** The parsed manifest when `text` is a valid manifest.json, the way parseManifest in src/lib/drive/format.ts judges it, otherwise null. The text is never copied into a message. */
function parseReadableManifest_(text) {
  let m;
  try {
    m = JSON.parse(text);
  } catch (e) {
    return null;
  }
  if (!isObject_(m)) return null;
  const valid =
    m.formatVersion === 1 &&
    typeof m.snapshotVersion === 'number' &&
    Number.isSafeInteger(m.snapshotVersion) &&
    m.snapshotVersion > 0 &&
    typeof m.runId === 'string' &&
    isRunId(m.runId) &&
    typeof m.startedAt === 'string' &&
    ISO_DATETIME.test(m.startedAt) &&
    typeof m.completedAt === 'string' &&
    ISO_DATETIME.test(m.completedAt) &&
    (m.status === 'complete' || m.status === 'partial') &&
    (m.commitSha === null || typeof m.commitSha === 'string') &&
    isEncryption_(m.encryption) &&
    Array.isArray(m.omittedTables) &&
    m.omittedTables.every(function (t) {
      return typeof t === 'string';
    }) &&
    isObject_(m.tables) &&
    Object.keys(m.tables).every(function (name) {
      return isTableEntry_(m.tables[name]);
    }) &&
    isBlobs_(m.blobs) &&
    isNonNegativeInt_(m.totalBytes);
  return valid ? m : null;
}

/** True when `text` is a valid manifest.json (see parseReadableManifest_). */
function isReadableManifest(text) {
  return parseReadableManifest_(text) !== null;
}

/**
 * True when a manifest belongs in the run folder it was found in: a daily folder's manifest names that same day, a
 * monthly copy's manifest names a day of that month. The same rule as manifestBelongsToRun in src/lib/drive/runs.ts.
 * Someone who can only add files could otherwise copy a good manifest.json into any folder.
 */
function manifestBelongsToRun_(kind, folderName, manifestRunId) {
  return kind === 'daily' ? manifestRunId === folderName : isRunId(manifestRunId) && manifestRunId.slice(0, 7) === folderName;
}

/** The list a pool-refs.json holds, or null when it is not a JSON list of strings. */
function parsePoolRefs_(text) {
  let value;
  try {
    value = JSON.parse(text);
  } catch (e) {
    return null;
  }
  return Array.isArray(value) &&
    value.every(function (v) {
      return typeof v === 'string';
    })
    ? value
    : null;
}

// ---------------------------------------------------------------------------
// What to tell DJ. Run folder names and counts only: never file contents, never pool file names.
// ---------------------------------------------------------------------------

/**
 * The alerts for one vault's report. 'critical' ones need action and are emailed every day
 * they last. 'soft' ones describe a state that does not change from day to day (a manifest
 * this script cannot read, a missing pool list, a run cut short by the time limit), so they
 * are emailed at most once a week, or alongside any critical one.
 */
function alertsForReport(report) {
  const label = report.label;
  const alerts = [];
  const names = function (list) {
    const shown = list.slice(0, MAX_NAMES_IN_EMAIL).join(', ');
    return list.length > MAX_NAMES_IN_EMAIL ? shown + ' and ' + (list.length - MAX_NAMES_IN_EMAIL) + ' more' : shown;
  };

  if (report.error) {
    // The error can come at any point, so say what was checked and what was tidied from the real state of the report.
    const done = report.retention;
    const trashed = [];
    if (done.trashedDaily.length > 0) trashed.push('daily ' + names(done.trashedDaily));
    if (done.trashedMonthly.length > 0) trashed.push('monthly ' + names(done.trashedMonthly));
    if (done.trashedPool > 0) trashed.push(done.trashedPool + ' unused file(s) in blobs/');
    const checked = report.watchdogAssessed
      ? 'The check for a recent complete backup was done' + (report.watchdog ? ' and raised its own alert.' : ' and found no problem.')
      : 'The backups were NOT checked this time.';
    const tidied = trashed.length > 0 ? 'Before it stopped it moved to the Drive trash: ' + trashed.join('; ') + '.' : 'Nothing was tidied.';
    alerts.push({
      level: 'critical',
      title: 'could not finish (' + label + ')',
      text: label + ': the guardian could not finish its check. ' + checked + ' ' + tidied + ' ' + report.error,
    });
  }
  if (report.watchdog) {
    // Daily folders that have a manifest.json this script could not read are not counted as complete: say so, so it is not a mystery.
    const unreadable = report.runs
      .filter(function (r) {
        return r.kind === 'daily' && r.hasManifestFile && !r.complete;
      })
      .map(function (r) {
        return 'daily/' + r.runId;
      });
    alerts.push({
      level: 'critical',
      title: (report.watchdog.kind === 'none' ? 'no complete backup yet' : 'no complete backup in the last ' + (STALE_AT_DAYS - 1) + ' days') + ' (' + label + ')',
      text:
        label +
        ': ' +
        report.watchdog.message +
        (unreadable.length > 0
          ? ' ' + unreadable.length + ' backup folder(s) have a manifest.json this script could not read, so they were not counted as complete: ' + names(unreadable) + '.'
          : ''),
    });
  }
  if (report.futureRuns.length > 0) {
    alerts.push({
      level: 'critical',
      title: 'backup folders dated in the future (' + label + ')',
      text:
        label +
        ': ' +
        report.futureRuns.length +
        ' backup folder(s) are dated in the future: ' +
        names(report.futureRuns) +
        '. A real backup is never dated in the future, so someone may be tampering with the vault. These folders are ignored (never counted as a backup, never trashed). Open the vault in Google Drive and look at them.',
    });
  }
  const retention = report.retention;
  if (retention.skipped === 'no-permission') {
    alerts.push({
      level: 'critical',
      title: 'cannot trash in the vault (' + label + ')',
      text:
        label +
        ': the Google account running this script cannot move files to the trash in this vault (it needs the Manager role on the Shared Drive), so no old backups were cleaned up.',
    });
  }
  if (retention.skipped === 'guard-tripped') {
    const wanted = report.wanted;
    const text =
      wanted.pool > 0
        ? label +
          ': the cleanup wanted to move ' +
          wanted.pool +
          ' unused files in blobs/ to the trash in one run, which is more than one run may do (limit ' +
          MAX_TRASH_POOL +
          '), so NOTHING was moved from blobs/. If the backups look healthy, check blobs/ in Google Drive before trashing anything by hand.'
        : label +
          ': the cleanup wanted to move ' +
          wanted.daily.length +
          ' daily and ' +
          wanted.monthly.length +
          ' monthly backup folders to the trash in one run, which is more than one run may do (limit ' +
          MAX_TRASH_DAILY +
          ' daily and ' +
          MAX_TRASH_MONTHLY +
          ' monthly), so NOTHING was moved. It wanted to trash daily: ' +
          (wanted.daily.length > 0 ? names(wanted.daily) : 'none') +
          '; monthly: ' +
          (wanted.monthly.length > 0 ? names(wanted.monthly) : 'none') +
          '. If those are the old ones you expect, move them to the Drive trash by hand.';
    alerts.push({ level: 'critical', title: 'mass-deletion guard tripped (' + label + ')', text: text });
  }
  if (retention.skipped === 'pool-unreadable') {
    alerts.push({
      level: 'soft',
      title: 'a kept backup has no readable pool list (' + label + ')',
      text:
        label +
        ': a kept backup has no readable pool-refs.json, so unused files in blobs/ are not being cleaned up (backup folders are still tidied).',
    });
  }
  if (retention.keptUnreadable.length > 0) {
    alerts.push({
      level: 'soft',
      title: 'backups with an unreadable manifest (' + label + ')',
      text:
        label +
        ': these backup folders have a manifest.json this script cannot read (a newer format or a damaged file), so they are kept and never cleaned up: ' +
        names(retention.keptUnreadable) +
        '.',
    });
  }
  if (report.timedOut && report.watchdogAssessed) {
    alerts.push({
      level: 'soft',
      title: 'stopped early (' + label + ')',
      text: label + ': stopped early because the time limit was reached. The next daily run carries on.',
    });
  } else if (report.timedOut) {
    // Time ran out before the watchdog could look at the newest backup, so a dead backup could go unnoticed.
    // That is never throttled: it is emailed every day it happens.
    alerts.push({
      level: 'critical',
      title: 'stopped early, backups not checked (' + label + ')',
      text:
        label +
        ': stopped early because the time limit was reached before the guardian could check whether a recent complete backup exists, so the backups were NOT checked this time. The next daily run tries again.',
    });
  }
  if (report.parentCheck && report.parentCheck.problems.length > 0) {
    // Dry run only (a real run turns a moved item into an error). It never sends an email, it only shows in the log.
    alerts.push({
      level: 'critical',
      title: 'parent check failed (' + label + ')',
      text:
        label +
        ': the dry run could not confirm that ' +
        report.parentCheck.problems.length +
        ' of ' +
        report.parentCheck.checked +
        ' item(s) are still in their folders (the last safety look before a real trash), so a real run would stop at them. ' +
        names(report.parentCheck.problems),
    });
  }
  return alerts;
}

/** One email for all alerts, or null when there are none. */
function composeEmail(alerts, stoppedEarly) {
  if (alerts.length === 0) return null;
  let subject =
    'Backup guardian: ' +
    alerts
      .map(function (a) {
        return a.title;
      })
      .join('; ');
  if (subject.length > 140) subject = subject.slice(0, 137) + '...';
  if (stoppedEarly) subject += ' (stopped early, time limit)';
  const lines = ['The backup guardian found something that needs your attention.', ''];
  alerts.forEach(function (a) {
    lines.push('- ' + a.text);
    lines.push('');
  });
  lines.push('To look: open the Backups page in the app and the vault folder in Google Drive.');
  lines.push('This script only moves old backups to the Drive trash (kept 30 days, recoverable) and never permanently deletes anything.');
  lines.push('Backup guardian version ' + GUARDIAN_VERSION + '.');
  return { subject: subject, body: lines.join('\n') };
}

// ---------------------------------------------------------------------------
// Google Drive (advanced service, Drive API v3) and the clock. Everything that touches
// Drive is in this block, so it can be swapped in one place.
// ---------------------------------------------------------------------------

function timeLimitError_() {
  const error = new Error('time limit');
  error.isTimeLimit = true;
  return error;
}

function checkTime_(run) {
  if (run.deadlineMs !== undefined && Date.now() >= run.deadlineMs) throw timeLimitError_();
}

/** Runs fn, trying up to RETRY_ATTEMPTS times (Drive answers with a passing "service error" now and then). */
function withRetry_(fn) {
  let lastError;
  for (let attempt = 1; attempt <= RETRY_ATTEMPTS; attempt += 1) {
    try {
      return fn();
    } catch (e) {
      lastError = e;
      if (attempt < RETRY_ATTEMPTS) Utilities.sleep(attempt * 1000);
    }
  }
  throw lastError;
}

/** Drive ids are letters, digits, dash and underscore. Anything else is refused before it can reach a query. */
function assertDriveId_(id) {
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(id)) throw new Error('That is not a Drive id.');
}

/** What the account running this script may do in the vault folder: can it move things to the trash. */
function canTrashChildren_(folderId) {
  assertDriveId_(folderId);
  const folder = withRetry_(function () {
    return Drive.Files.get(folderId, { fields: 'capabilities(canTrashChildren)', supportsAllDrives: true });
  });
  return Boolean(folder && folder.capabilities && folder.capabilities.canTrashChildren === true);
}

/** Every live (not trashed) child of a folder: [{ id, name, isFolder, modifiedMs }]. modifiedMs is NaN when Drive's date cannot be read. */
function listChildren_(folderId, run) {
  assertDriveId_(folderId);
  const entries = [];
  let pageToken = null;
  do {
    checkTime_(run);
    const args = {
      q: "'" + folderId + "' in parents and trashed = false",
      fields: 'nextPageToken, incompleteSearch, files(id, name, mimeType, modifiedTime)',
      pageSize: 1000,
      supportsAllDrives: true,
      includeItemsFromAllDrives: true,
    };
    if (pageToken) args.pageToken = pageToken;
    const page = withRetry_(function () {
      return Drive.Files.list(args);
    });
    // Drive says when a listing may be missing entries. A smaller vault must never be mistaken for a clean one.
    if (page.incompleteSearch === true) throw new Error('Drive said a folder listing was incomplete, so the guardian stopped instead of guessing.');
    (page.files || []).forEach(function (f) {
      entries.push({ id: f.id, name: f.name, isFolder: f.mimeType === FOLDER_MIME, modifiedMs: Date.parse(f.modifiedTime) });
    });
    pageToken = page.nextPageToken || null;
  } while (pageToken);
  return entries;
}

/** The text of a file, read with this script's own OAuth token. Only the HTTP status goes into an error, never content. */
function readText_(fileId, run) {
  assertDriveId_(fileId);
  checkTime_(run);
  const url = 'https://www.googleapis.com/drive/v3/files/' + fileId + '?alt=media&supportsAllDrives=true';
  return withRetry_(function () {
    const response = UrlFetchApp.fetch(url, {
      method: 'get',
      headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() },
      muteHttpExceptions: true,
    });
    const code = response.getResponseCode();
    if (code !== 200) throw new Error('Drive answered HTTP ' + code + ' when reading a backup file.');
    return response.getContentText();
  });
}

const MOVED_MESSAGE = 'A backup file or folder was moved out of its folder after the guardian listed it, so it was left alone and the guardian stopped.';

/**
 * The last look before a trash, read only: null when the item is still in the folder it was listed in,
 * otherwise a short reason. The real run (trashItem_) and the dry run both use this one helper.
 */
function parentProblem_(id, expectedParentId, run) {
  assertDriveId_(id);
  assertDriveId_(expectedParentId);
  checkTime_(run);
  const current = withRetry_(function () {
    return Drive.Files.get(id, { fields: 'id, parents', supportsAllDrives: true });
  });
  if (!current || !current.parents || current.parents.indexOf(expectedParentId) < 0) return MOVED_MESSAGE;
  return null;
}

/** Moves a file or folder to the Drive trash. This is the ONLY write this script makes, and it can be undone for 30 days. */
function trashItem_(id, expectedParentId, run) {
  // The last look: the item must still be in the folder it was listed in (someone may have moved it meanwhile).
  const problem = parentProblem_(id, expectedParentId, run);
  if (problem !== null) throw new Error(problem);
  withRetry_(function () {
    Drive.Files.update({ trashed: true }, id, null, { supportsAllDrives: true });
  });
}

// ---------------------------------------------------------------------------
// One vault
// ---------------------------------------------------------------------------

function newestRunFirst_(a, b) {
  const byDate = runIdToMs(b.runId) - runIdToMs(a.runId);
  if (byDate !== 0) return byDate;
  if (a.kind !== b.kind) return a.kind === 'daily' ? -1 : 1;
  return 0;
}

/** The run folders of a vault, newest first: children of every folder named daily (named like a date) and monthly (named like a month), nothing else. */
function gatherRunFolders_(rootId, run) {
  const rootEntries = listChildren_(rootId, run);
  const found = [];
  [
    [DAILY_FOLDER, 'daily', isRunId],
    [MONTHLY_FOLDER, 'monthly', isMonthId],
  ].forEach(function (spec) {
    rootEntries
      .filter(function (e) {
        return e.isFolder && e.name === spec[0];
      })
      .forEach(function (holder) {
        listChildren_(holder.id, run).forEach(function (child) {
          if (child.isFolder && spec[2](child.name)) found.push({ kind: spec[1], runId: child.name, folderId: child.id, parentId: holder.id });
        });
      });
  });
  found.sort(newestRunFirst_);
  return { rootEntries: rootEntries, found: found };
}

/** Looks inside a run folder: is there a manifest.json FILE, is it valid, and where is its pool-refs.json. */
function classifyRun_(item, run) {
  const children = listChildren_(item.folderId, run);
  const fileNamed = function (name) {
    return (
      children.filter(function (e) {
        return !e.isFolder && e.name === name;
      })[0] || null
    );
  };
  const manifest = fileNamed(MANIFEST_FILE);
  const refs = fileNamed(POOL_REFS_FILE);
  let parsed = null;
  if (manifest !== null) {
    try {
      parsed = parseReadableManifest_(readText_(manifest.id, run));
    } catch (e) {
      // A manifest.json this script cannot read at all (a Google-native file answers 403) counts as an unreadable one,
      // like a damaged file: kept, reported, and never a reason to stop checking the rest of the vault.
      if (e && e.isTimeLimit) throw e;
    }
  }
  return {
    kind: item.kind,
    runId: item.runId,
    folderId: item.folderId,
    parentId: item.parentId,
    ageDays: ageDaysOf(item.runId, run.nowMs),
    hasManifestFile: manifest !== null,
    // Complete means a valid manifest.json that names this very run; a foreign one is treated like an unreadable one.
    complete: parsed !== null && manifestBelongsToRun_(item.kind, item.runId, parsed.runId),
    refsFileId: refs ? refs.id : null,
  };
}

/** The files in blobs/main and blobs/assets (never folders): [{ id, store, name, modifiedMs }]. */
function listPoolEntries_(rootEntries, run) {
  const out = [];
  rootEntries
    .filter(function (e) {
      return e.isFolder && e.name === BLOBS_FOLDER;
    })
    .forEach(function (blobs) {
      const poolFolders = listChildren_(blobs.id, run);
      POOL_STORES.forEach(function (store) {
        poolFolders
          .filter(function (e) {
            return e.isFolder && e.name === store;
          })
          .forEach(function (folder) {
            listChildren_(folder.id, run).forEach(function (entry) {
              if (!entry.isFolder) out.push({ id: entry.id, store: store, name: entry.name, modifiedMs: entry.modifiedMs, parentId: folder.id });
            });
          });
      });
    });
  return out;
}

/**
 * True when a daily run folder exists now that was not in the listing the pass was planned from: a backup started while
 * the guardian was working. Its pool files may not be listed in any pool-refs.json yet, so the sweep must not run.
 */
function newDailyRunSince_(vaultFolderId, knownFolderIds, run) {
  return gatherRunFolders_(vaultFolderId, run).found.some(function (f) {
    return f.kind === 'daily' && !knownFolderIds.has(f.folderId);
  });
}

/** The names ("daily/<id>", "monthly/<id>") of run folders, each once, newest first by id. */
function folderNames_(folders) {
  const idByName = new Map();
  folders.forEach(function (f) {
    idByName.set(f.kind + '/' + f.runId, f.runId);
  });
  return Array.from(idByName.keys()).sort(function (a, b) {
    return newestFirst_(idByName.get(a), idByName.get(b));
  });
}

/** The run ids of `kind` for which every planned folder was really trashed, newest first. */
function completedRuns_(planned, done, kind) {
  const doneIds = new Set(
    done.map(function (i) {
      return i.id;
    })
  );
  const all = new Set();
  const incomplete = new Set();
  planned.forEach(function (i) {
    if (i.kind !== kind) return;
    all.add(i.runId);
    if (!doneIds.has(i.id)) incomplete.add(i.runId);
  });
  return Array.from(all)
    .filter(function (id) {
      return !incomplete.has(id);
    })
    .sort(newestFirst_);
}

/** Short, safe text for an error: any token of 20 or more id characters (a Drive id inside the error message) becomes [id]. */
function describeError_(e) {
  return String(e && e.message ? e.message : e)
    .replace(/[A-Za-z0-9_-]{20,}/g, '[id]')
    .slice(0, 300);
}

/**
 * Watchdog and janitor for one vault. vault: { label, folderId }. run: { nowMs, dryRun, deadlineMs }.
 * Returns a report; report.retention has the same fields as RetentionResult in
 * src/lib/drive/retention.ts, so the test can compare them. A run cut short by the time limit sets report.timedOut
 * and keeps in retention only what was really trashed.
 */
function guardVault(vault, run) {
  const report = {
    label: vault.label,
    watchdog: null,
    watchdogAssessed: false,
    futureRuns: [],
    notes: [],
    runs: [],
    parentCheck: null,
    retention: { trashedDaily: [], trashedMonthly: [], trashedPool: 0, skipped: null, keptUnreadable: [] },
    wanted: { daily: [], monthly: [], pool: 0 },
    timedOut: false,
    error: null,
    alerts: [],
  };
  const ctx = { rootEntries: [], runs: [], dryItems: [] };
  try {
    guardVaultSteps_(vault, run, report, ctx);
    // A dry run also takes the read only last look at what it would trash (or at a sample), so the live path is proven on day one.
    if (run.dryRun && !report.timedOut) dryRunParentChecks_(ctx, run, report);
  } catch (e) {
    if (e && e.isTimeLimit) report.timedOut = true;
    else report.error = describeError_(e);
  }
  report.alerts = alertsForReport(report);
  return report;
}

/**
 * Dry run only: the parents check the real run makes before every trash, done now for everything the pass
 * would trash. With nothing to trash it checks a small sample instead (the newest run folder and one pool file,
 * if there is one), so the live path is proven long before the first real trash. A failing check is recorded as a
 * problem; it never stops the dry run. Nothing is written.
 */
function dryRunParentChecks_(ctx, run, report) {
  const items = ctx.dryItems.slice();
  const sample = items.length === 0;
  if (sample) {
    const newest = ctx.runs[0];
    if (newest) items.push({ id: newest.folderId, parentId: newest.parentId, what: newest.kind + '/' + newest.runId });
    const pool = listPoolEntries_(ctx.rootEntries, run)[0];
    if (pool) items.push({ id: pool.id, parentId: pool.parentId, what: 'a pool file' });
  }
  const problems = [];
  items.forEach(function (item) {
    let problem;
    try {
      problem = parentProblem_(item.id, item.parentId, run);
    } catch (e) {
      if (e && e.isTimeLimit) throw e;
      problem = 'the parent check failed: ' + describeError_(e);
    }
    if (problem !== null) problems.push(item.what + ': ' + problem);
  });
  report.parentCheck = { sample: sample, checked: items.length, problems: problems };
}

function guardVaultSteps_(vault, run, report, ctx) {
  const canTrash = canTrashChildren_(vault.folderId); // also proves the folder can be read at all
  const listing = gatherRunFolders_(vault.folderId, run);

  // Folders dated in the future are only reported: never read, kept, counted or trashed.
  const isFuture = function (item) {
    return isFutureRunId_(item.runId, run.nowMs);
  };
  report.futureRuns = folderNames_(listing.found.filter(isFuture));

  // Newest first, so if time runs out the newest runs, the ones the watchdog needs, are known.
  const runs = [];
  ctx.rootEntries = listing.rootEntries;
  ctx.runs = runs;
  let classified = true;
  try {
    listing.found.filter(function (item) {
      return !isFuture(item);
    }).forEach(function (item) {
      const classifiedRun = classifyRun_(item, run);
      runs.push(classifiedRun);
      // Logged as it goes, so an error halfway through still shows the runs read before it.
      report.runs.push({
        kind: classifiedRun.kind,
        runId: classifiedRun.runId,
        complete: classifiedRun.complete,
        hasManifestFile: classifiedRun.hasManifestFile,
      });
    });
  } catch (e) {
    if (!(e && e.isTimeLimit)) throw e;
    report.timedOut = true;
    classified = false;
  }

  const watchdog = assessWatchdog(runs, run.nowMs);
  // A listing cut short cannot prove that no backup exists: then the watchdog has not been answered at all.
  report.watchdogAssessed = classified || !(watchdog && watchdog.kind === 'none');
  report.watchdog = report.watchdogAssessed ? watchdog : null;
  if (!classified) return;

  // The janitor.
  if (!canTrash) {
    report.retention.skipped = 'no-permission';
    return;
  }
  const pass = planFolderPass(runs, run.nowMs);
  report.retention.keptUnreadable = pass.keptUnreadable;
  report.wanted.daily = pass.wantedDaily;
  report.wanted.monthly = pass.wantedMonthly;
  if (pass.skipped === 'guard-tripped') {
    // The guard is applied here, before the first trash call: nothing at all is trashed.
    report.retention.skipped = 'guard-tripped';
    return;
  }

  const done = [];
  try {
    pass.trashFolders.forEach(function (item) {
      if (run.dryRun) ctx.dryItems.push({ id: item.id, parentId: item.parentId, what: item.kind + '/' + item.runId });
      else trashItem_(item.id, item.parentId, run);
      done.push(item);
    });
  } finally {
    report.retention.trashedDaily = completedRuns_(pass.trashFolders, done, 'daily');
    report.retention.trashedMonthly = completedRuns_(pass.trashFolders, done, 'monthly');
  }

  if (pass.poolSweep !== 'go') return;

  const refLists = [];
  for (let i = 0; i < pass.retained.length; i += 1) {
    const kept = pass.retained[i];
    const refs = kept.refsFileId === null ? null : parsePoolRefs_(readText_(kept.refsFileId, run));
    if (refs === null) {
      report.retention.skipped = 'pool-unreadable';
      return;
    }
    refLists.push(refs);
  }

  const poolEntries = listPoolEntries_(listing.rootEntries, run);
  const poolParent = new Map();
  poolEntries.forEach(function (entry) {
    poolParent.set(entry.id, entry.parentId);
  });
  const sweep = planPoolSweep(refLists, poolEntries, run.nowMs);
  if (sweep.skipped === 'guard-tripped') {
    report.retention.skipped = 'guard-tripped';
    report.wanted.pool = sweep.wanted;
    return;
  }
  // A backup may have started since daily/ was listed, and reused an old pool file that no run lists yet: look once more
  // right before the first pool trash, and leave the pool alone today if a new daily run folder has appeared.
  if (sweep.trashIds.length > 0) {
    const known = new Set(
      listing.found
        .filter(function (f) {
          return f.kind === 'daily';
        })
        .map(function (f) {
          return f.folderId;
        })
    );
    if (newDailyRunSince_(vault.folderId, known, run)) {
      report.notes.push('the cleanup of unused files in blobs/ was skipped today because a new backup folder appeared while the guardian was working. It tries again tomorrow.');
      return;
    }
  }
  let trashed = 0;
  try {
    sweep.trashIds.forEach(function (id) {
      if (run.dryRun) ctx.dryItems.push({ id: id, parentId: poolParent.get(id), what: 'a pool file' });
      else trashItem_(id, poolParent.get(id), run);
      trashed += 1;
    });
  } finally {
    report.retention.trashedPool = trashed;
  }
}

// ---------------------------------------------------------------------------
// The whole run
// ---------------------------------------------------------------------------

function idProperty_(props, name) {
  const value = props.getProperty(name);
  return value === null || value === undefined ? '' : String(value).trim();
}

function configReport_(label, message) {
  const report = {
    label: label,
    watchdog: null,
    watchdogAssessed: false,
    futureRuns: [],
    notes: [],
    runs: [],
    parentCheck: null,
    retention: { trashedDaily: [], trashedMonthly: [], trashedPool: 0, skipped: null, keptUnreadable: [] },
    wanted: { daily: [], monthly: [], pool: 0 },
    timedOut: false,
    error: message,
    alerts: [],
  };
  report.alerts = alertsForReport(report);
  return report;
}

function softReminderDue_(props, nowMs) {
  try {
    const last = Number(props.getProperty(PROP_SOFT_SENT));
    if (!Number.isFinite(last) || last <= 0) return true;
    return nowMs - last >= SOFT_ALERT_EVERY_DAYS * MS_PER_DAY;
  } catch (e) {
    return true;
  }
}

function logReport_(report, dryRun) {
  const verb = dryRun ? 'Would trash' : 'Trashed';
  const r = report.retention;
  let quiet = true;
  const completeCount = report.runs.filter(function (x) {
    return x.complete;
  }).length;
  // A check that did not finish (an error, the time limit) says how far it got, and says nothing when it got nowhere.
  const partial = report.error !== null || report.timedOut;
  if (!partial || report.runs.length > 0) {
    Logger.log(
      report.label +
        ': ' +
        (partial ? 'read ' : 'found ') +
        report.runs.length +
        ' run folder(s)' +
        (partial ? ' so far, ' : ', ') +
        completeCount +
        (partial ? ' complete (the check did not finish).' : ' complete.')
    );
  }
  if (dryRun) {
    report.runs.forEach(function (x) {
      Logger.log(report.label + ':   ' + x.kind + '/' + x.runId + (x.complete ? ' complete' : x.hasManifestFile ? ' manifest unreadable' : ' unfinished'));
    });
  }
  if (dryRun && report.futureRuns.length > 0) {
    Logger.log(
      report.label +
        ': PROBLEM: ' +
        report.futureRuns.length +
        ' folder(s) dated in the future (ignored, never trashed): ' +
        report.futureRuns.slice(0, MAX_NAMES_IN_EMAIL).join(', ')
    );
  }
  r.trashedDaily.forEach(function (id) {
    Logger.log(report.label + ': ' + verb + ' daily/' + id);
    quiet = false;
  });
  r.trashedMonthly.forEach(function (id) {
    Logger.log(report.label + ': ' + verb + ' monthly/' + id);
    quiet = false;
  });
  if (r.trashedPool > 0) {
    Logger.log(report.label + ': ' + verb + ' ' + r.trashedPool + ' unused file(s) in blobs/');
    quiet = false;
  }
  if (dryRun && report.parentCheck) {
    const pc = report.parentCheck;
    if (pc.problems.length > 0) {
      Logger.log(report.label + ': PROBLEM: parent check failed for ' + pc.problems.length + ' of ' + pc.checked + ' item(s):');
      pc.problems.forEach(function (problem) {
        Logger.log(report.label + ':   ' + problem);
      });
    } else if (pc.checked === 0) {
      Logger.log(report.label + ': parent check: nothing to look at.');
    } else if (pc.sample) {
      Logger.log(
        report.label +
          ': parent check works (nothing to trash, so a sample of ' +
          pc.checked +
          ' item(s), the newest run folder and a pool file if there is one, all still in their folders).'
      );
    } else {
      Logger.log(report.label + ': parent check works (' + pc.checked + ' item(s) that would be trashed are all still in their folders).');
    }
  }
  report.notes.forEach(function (note) {
    Logger.log(report.label + ': ' + note);
    quiet = false;
  });
  report.alerts.forEach(function (a) {
    Logger.log(report.label + ' (' + a.level + '): ' + a.title);
    quiet = false;
  });
  if (quiet) Logger.log(report.label + ': healthy, nothing to trash.');
}

/**
 * Checks the main vault and, when MIRROR_FOLDER_ID is set (only for one person who manages both vaults), the second vault. opts:
 * { nowMs, dryRun, budgetMs }. Emails once, only when there is something to say.
 * Returns { dryRun, reports, mail } where mail is what was (or in a dry run, would be) sent.
 */
function runGuardian(opts) {
  const options = opts || {};
  const nowMs = options.nowMs !== undefined ? options.nowMs : Date.now();
  const dryRun = options.dryRun === true;
  const budgetMs = options.budgetMs !== undefined ? options.budgetMs : RUN_BUDGET_MS;
  const startMs = Date.now();
  const props = PropertiesService.getScriptProperties();

  const vaults = [];
  const reports = [];
  const mainId = idProperty_(props, PROP_VAULT);
  const mirrorId = idProperty_(props, PROP_MIRROR);
  const looksLikeId = function (id) {
    return /^[A-Za-z0-9_-]{1,100}$/.test(id);
  };
  if (mainId === '') {
    reports.push(configReport_('Main vault', PROP_VAULT + ' is not set. Add it under Project Settings, Script Properties.'));
  } else if (!looksLikeId(mainId)) {
    reports.push(configReport_('Main vault', PROP_VAULT + ' does not look like a folder id. Paste only the id, the text after /folders/ in the folder address.'));
  } else {
    vaults.push({ label: 'Main vault', folderId: mainId });
  }
  if (mirrorId !== '') {
    if (looksLikeId(mirrorId)) vaults.push({ label: 'Mirror vault', folderId: mirrorId });
    else reports.push(configReport_('Mirror vault', PROP_MIRROR + ' does not look like a folder id. Paste only the id, the text after /folders/ in the folder address.'));
  }
  vaults.forEach(function (vault, index) {
    // Each vault has its own deadline: the first may use up to 1/n of the budget, the last everything that remains,
    // so a huge vault cannot use up the time of the next one.
    const deadlineMs = startMs + Math.floor((budgetMs * (index + 1)) / vaults.length);
    reports.push(guardVault(vault, { nowMs: nowMs, dryRun: dryRun, deadlineMs: deadlineMs }));
  });

  const critical = [];
  const soft = [];
  reports.forEach(function (report) {
    report.alerts.forEach(function (a) {
      (a.level === 'critical' ? critical : soft).push(a);
    });
  });
  const softDue = soft.length > 0 && softReminderDue_(props, nowMs);

  let mail = null;
  if (critical.length > 0 || softDue) {
    mail = composeEmail(
      critical.concat(soft),
      reports.some(function (r) {
        return r.timedOut;
      })
    );
  }

  reports.forEach(function (report) {
    logReport_(report, dryRun);
  });
  if (mail !== null) {
    mail.to = Session.getEffectiveUser().getEmail();
    if (dryRun) {
      Logger.log('Dry run: would email ' + mail.to + ' with the subject: ' + mail.subject);
    } else {
      MailApp.sendEmail(mail.to, mail.subject, mail.body);
      if (soft.length > 0) props.setProperty(PROP_SOFT_SENT, String(nowMs));
    }
  }
  return { dryRun: dryRun, reports: reports, mail: mail };
}
