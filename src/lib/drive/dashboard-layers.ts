import type { BackupLayer, BackupLayerId } from "./dashboard-types";
import { KEEP_DAILY, KEEP_MONTHLY, NEWEST_DAILY_FLOOR } from "./retention";

/**
 * The six "How your data is protected" layers. Every sentence is fixed text; only counts and
 * run dates are filled in, never an error message, a name from Drive or a key. The titles and
 * the wording follow the approved mockup.
 */

export const LAYER_TITLES: Record<BackupLayerId, string> = {
  locked: "Scrambled before it leaves the app",
  secondCopy: "A second copy in a different Google account",
  addOnly: "The app can add files but cannot delete them",
  checked: "Checked by reading it back",
  watcher: "A watcher outside the app",
  tidy: "Older copies tidied automatically",
};

const ORDER: BackupLayerId[] = ["locked", "secondCopy", "addOnly", "checked", "watcher", "tidy"];

/** More complete daily runs than this means nothing is cleaning up. Matches TIDY_ABOVE in health.ts. */
const TIDY_ABOVE = 40;
/** A check older than this many days no longer counts. Matches VERIFY_EVERY_DAYS in health.ts. */
const CHECK_FRESH_DAYS = 8;
/** The second copy may trail the main one by less than this many days. Matches health.ts. */
const MIRROR_BEHIND_DAYS = 2;

const WATCHER_DETAIL =
  "A script in your own Google account emails you when no backup arrives for 2 days. The app cannot see that script, so it cannot confirm it. Look in that account to make sure it has been set up.";

export type MirrorFact =
  | { kind: "none" }
  | { kind: "bad" }
  | { kind: "unreadable" }
  | { kind: "ok"; latestCompleteRunId: string | null };

export type LayerFacts = {
  key: "set" | "missing" | "invalid";
  /** The newest complete daily run: its id, its age, whether it is locked. Null when there is none. */
  newest: { runId: string; locked: boolean } | null;
  mirror: MirrorFact;
  /** The newest complete daily run is also complete in the second vault. */
  newestOnMirror: boolean;
  /** Days the second copy trails the main one (rounded), or null when not known. */
  mirrorBehindDays: number | null;
  /** The store's right to trash: false means add-only. Null when Drive could not be asked. */
  canTrash: boolean | null;
  /** The newest read-back check among the recent runs. */
  check: { daysAgo: number; ok: boolean | null; checked: number; keyChecked: boolean } | null;
  completeDaily: number;
};

const layer = (id: BackupLayerId, state: BackupLayer["state"], detail: string): BackupLayer => ({ id, title: LAYER_TITLES[id], state, detail });

const dayWord = (n: number): string => (n === 1 ? "1 day" : `${n} days`);
const agoWord = (n: number): string => (n === 0 ? "today" : `${dayWord(n)} ago`);

/** The six layers for a vault the app could read. */
export function buildLayers(f: LayerFacts): BackupLayer[] {
  const built: Record<BackupLayerId, BackupLayer> = {
    locked: lockedLayer(f),
    secondCopy: secondCopyLayer(f),
    addOnly: addOnlyLayer(f),
    checked: checkedLayer(f),
    watcher: layer("watcher", "unknown", WATCHER_DETAIL),
    tidy: tidyLayer(f),
  };
  return ORDER.map((id) => built[id]);
}

/** What the page shows before the vault is set up: nothing is in place yet. */
export const NOT_SET_UP_LAYERS: BackupLayer[] = [
  layer("locked", "off", "Turns on once you add a key that only you hold."),
  layer("secondCopy", "off", "Not set up."),
  layer("addOnly", "off", "Not checked yet. This turns on once the Drive is shared."),
  layer("checked", "off", "Nothing to check yet."),
  layer("watcher", "unknown", WATCHER_DETAIL),
  layer("tidy", "off", "Starts after the first backup."),
];

function lockedLayer(f: LayerFacts): BackupLayer {
  if (f.key === "invalid") {
    return layer("locked", "off", "BACKUP_ENCRYPTION_KEY is set but is not a usable key, so new backups cannot be made until it is fixed.");
  }
  if (f.key === "missing") return layer("locked", "off", "Not locked yet, add the key. Until then, copies are saved as plain files.");
  if (!f.newest) return layer("locked", "unknown", "There is no finished backup to look at yet.");
  if (!f.newest.locked) {
    return layer("locked", "off", "The key is set, but the newest backup was made before it, so it is not locked. The next backup will be.");
  }
  return layer("locked", "on", "Locked with a key only you hold. Without the key, the contents of a stolen copy cannot be read (a few bookkeeping files only list table names and row counts).");
}

function secondCopyLayer(f: LayerFacts): BackupLayer {
  const m = f.mirror;
  if (m.kind === "none") return layer("secondCopy", "off", "Not set up. Without a second copy in another Google account, one account problem could lose every backup.");
  if (m.kind === "bad") {
    return layer("secondCopy", "off", "A setting for the second vault is missing or wrong, so no second copy is being made. Check the GOOGLE_DRIVE_MIRROR_ settings in Vercel.");
  }
  if (m.kind === "unreadable") return layer("secondCopy", "unknown", "The second copy could not be read just now. Try again in a minute.");
  if (!f.newest) return layer("secondCopy", "off", "There is no finished backup to copy yet.");
  if (m.latestCompleteRunId === null) return layer("secondCopy", "off", "The second copy has no complete backup yet.");
  // Only say the newest backup is in the second account when it is. A day behind is normal between
  // the main backup finishing and the second copy catching up, and counts as in place (as in health.ts).
  if (f.newestOnMirror) return layer("secondCopy", "on", "The newest backup is also in the second Google account.");
  if (f.mirrorBehindDays !== null && f.mirrorBehindDays >= MIRROR_BEHIND_DAYS) {
    return layer("secondCopy", "off", `The second copy is ${dayWord(f.mirrorBehindDays)} behind: it has ${m.latestCompleteRunId}, but the main copy has ${f.newest.runId}.`);
  }
  // The second vault is not behind but AHEAD: it holds a newer run than the main vault's newest, and
  // not that newest one. Something is odd (a run left the main vault), so the app does not call it in place.
  if (f.mirrorBehindDays !== null && f.mirrorBehindDays <= 0) {
    return layer(
      "secondCopy",
      "unknown",
      "The second copy holds a newer or different run, but not the newest backup of the main vault, so the app cannot say it is copied. Look at both vaults."
    );
  }
  return layer("secondCopy", "on", `The second copy has ${m.latestCompleteRunId}, at most a day behind the newest backup.`);
}

function addOnlyLayer(f: LayerFacts): BackupLayer {
  if (f.canTrash === null) return layer("addOnly", "unknown", "The app's Drive access could not be checked just now.");
  if (f.canTrash) {
    return layer("addOnly", "off", "The app's Drive access can delete files. Share the Drive with the backup account as Contributor, so it can add backups but not delete files.");
  }
  return layer("addOnly", "on", "The app can add backups but cannot delete files. A file it changes keeps its older versions in Drive for about 30 days.");
}

function checkedLayer(f: LayerFacts): BackupLayer {
  const c = f.check;
  if (!c) return layer("checked", "off", "Not checked yet. The nightly check reads the newest backup back and tests it.");
  if (c.ok !== true) {
    return layer("checked", "off", "The last check found problems with the backup. Open a backup's restore options and run the check to see which files.");
  }
  if (c.daysAgo > CHECK_FRESH_DAYS) return layer("checked", "off", `Last checked ${agoWord(c.daysAgo)}. A check should run at least once a week.`);
  const matched = c.checked === 1 ? "1 file matched" : `${c.checked} files matched`;
  const how = c.keyChecked ? "" : " Only sizes and checksums were checked, not the contents.";
  return layer("checked", "on", `Last checked ${agoWord(c.daysAgo)}, ${matched}.${how}`);
}

function tidyLayer(f: LayerFacts): BackupLayer {
  if (f.completeDaily > TIDY_ABOVE) {
    return layer(
      "tidy",
      "off",
      `There are ${f.completeDaily} complete daily backups but only ${KEEP_DAILY} should be kept, so old ones are not being cleaned up. Check that the cleanup script in your Google account is still running.`
    );
  }
  // No evidence the cleanup runs unless the app does it itself (it may trash). An add-only app leaves
  // the cleanup to the guardian script, which the app cannot see, so it cannot say that part is in place.
  if (f.canTrash !== true) return layer("tidy", "unknown", "Cleanup is done by the guardian script, which the app cannot see.");
  return layer("tidy", "on", `Keeps the last ${KEEP_DAILY} daily and ${KEEP_MONTHLY} monthly copies. Never removes the newest ${NEWEST_DAILY_FLOOR}.`);
}
