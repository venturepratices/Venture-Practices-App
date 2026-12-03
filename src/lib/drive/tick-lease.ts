import { DAILY_FOLDER } from "./format";
import type { DriveStore } from "./types";

/**
 * The tick lease: ticks of one vault must never overlap (two first keyed ticks could make
 * different vault keys, and two snapshots would write the same part names). There is no
 * database, so the lease is one small file, `_tick-lock.json`, in the run folder
 * (`daily/<runId>/`), read and written with ensureFolder, list, download and upload only. A
 * Contributor can replace a file in place, so this works without delete rights.
 *
 * Known limit: the lease is per run folder. A chain pinned to the day before (it crossed
 * 00:00 UTC) and a "Back up now" started after midnight use different folders and are not
 * kept apart. A lock in the vault root would close that gap; it is a later improvement.
 *
 * The lease is read, then written, then read back by the id the write returned: Drive has no
 * compare-and-swap, so when two ticks both saw "free" the last writer's lease stands and the
 * other one backs off. (If two ticks both CREATE the file in the same instant there are two
 * files of that name and each reads its own; that narrow case is not covered.)
 */

export const LOCK_FILE = "_tick-lock.json";
/** A lease younger than this is held. A crashed tick frees its lease by simply getting old. */
export const LEASE_MS = 90_000;

type Lock = { startedAt: number | null; holder: string | null };

export type Lease = {
  /** Frees the lease. Never throws. */
  release(): Promise<void>;
};

/** The lease, or null when another tick holds it. Nothing is written when it is held. */
export async function takeLease(store: DriveStore, runId: string, holder: string, now: () => Date): Promise<Lease | null> {
  const dailyFolder = await store.ensureFolder(store.rootId, DAILY_FOLDER);
  const runFolder = await store.ensureFolder(dailyFolder, runId);

  const existing = await readLock(store, runFolder);
  if (existing && isHeld(existing.startedAt, now().getTime())) return null;

  const write = (lock: object) => store.upload(runFolder, LOCK_FILE, Buffer.from(JSON.stringify(lock), "utf8"), { mimeType: "application/json" });
  const written = await write({ startedAt: now().getTime(), holder });

  // From here on the lock is read by the id upload returned, never by listing the folder: a listing
  // right after a create (the first tick of every day makes the file in a brand-new folder) can lag
  // behind it, and would read as "not ours" and send a healthy tick away. Download by id does not lag.
  const release = async (): Promise<void> => {
    try {
      // Only our own lock is reset: a later tick that took over an expired lease keeps its own.
      if ((await holderById(store, written.id)) !== holder) return;
      // startedAt goes back to the epoch, so the next tick finds the lease long expired.
      await write({ startedAt: 0, holder, releasedAt: now().getTime() });
    } catch {
      // Accepted, rare stall: until this lease expires (90 seconds) the next link of the chain answers
      // "tick-in-progress" and chains nothing, and the 09:30 pass carries the backup on.
      console.warn("Drive backup: could not release the tick lease; it expires by itself within 90 seconds");
    }
  };

  try {
    if ((await holderById(store, written.id)) !== holder) return null; // another tick wrote after us
  } catch (error) {
    await release(); // best effort, never throws: do not leave a fresh lock holding for 90 seconds
    throw error;
  }
  return { release };
}

/** Who holds the lock file with this id (null for a file that is not a usable lock). A failed download throws. */
async function holderById(store: DriveStore, fileId: string): Promise<string | null> {
  const text = (await store.download(fileId)).toString("utf8");
  try {
    const holder = (JSON.parse(text) as { holder?: unknown }).holder;
    return typeof holder === "string" ? holder : null;
  } catch {
    return null;
  }
}

/** The lock file's contents, or null when there is no lock file. A file that is not a usable lock reads as empty fields. */
async function readLock(store: DriveStore, runFolder: string): Promise<Lock | null> {
  const file = (await store.list(runFolder)).find((e) => !e.isFolder && e.name === LOCK_FILE);
  if (!file) return null;
  // A failed download throws: it must never be mistaken for "no lease".
  const text = (await store.download(file.id)).toString("utf8");
  try {
    const raw = JSON.parse(text) as { startedAt?: unknown; holder?: unknown };
    return {
      startedAt: typeof raw.startedAt === "number" && Number.isFinite(raw.startedAt) ? raw.startedAt : null,
      holder: typeof raw.holder === "string" ? raw.holder : null,
    };
  } catch {
    return { startedAt: null, holder: null };
  }
}

/** Held means younger than the lease. A start time far in the future (clock trouble, a damaged file) is not trusted. */
export function isHeld(startedAt: number | null, now: number): boolean {
  if (startedAt === null) return false;
  const age = now - startedAt;
  return age > -LEASE_MS && age < LEASE_MS;
}
