import { DAILY_FOLDER } from "./format";
import type { DriveStore } from "./types";

/**
 * The tick lease: ticks of one vault must never overlap (two first keyed ticks could make
 * different vault keys, and two snapshots would write the same part names). There is no
 * database, so the lease is one small file, `_tick-lock.json`, in the run folder
 * (`daily/<runId>/`), read and written with ensureFolder, list, download and upload only. A
 * Contributor can replace a file in place, so this works without delete rights.
 *
 * The lease is read, then written, then read back by the id the write returned: Drive has no
 * compare-and-swap, so when two ticks both saw "free" the last writer's lease stands and the
 * other one backs off. One read-back is not enough: a tick B that read "free" before our write
 * landed can write after our read-back, and both would then read back their own name and run.
 * So after the first read-back we wait LEASE_SETTLE_MS (longer than the slowest write path of a rival) and
 * read by id again: whoever wrote last is the name left in the file, and everyone else sees it.
 *
 * Two ticks that CREATE the file at the same instant leave two files of that name, each tick
 * reading its own. So after the by-id read-back the folder is listed once more (best effort: a
 * failed or lagging listing only means the duplicate is not noticed, it never sends a tick away)
 * and every other lock file is looked at. When one is held by someone else and its id sorts
 * before ours, we back off: ids are the tiebreak every tick agrees on. The first read treats
 * the lease as held when ANY lock file in the folder is held.
 *
 * Known limits. The lease is per run folder: a chain pinned to the day before (it crossed
 * 00:00 UTC) and a "Back up now" started after midnight use different folders and are not kept
 * apart. And ensureFolder is find-then-create, so two ticks that both create the run folder at
 * the same instant (pre-existing, in the store) get two run folders, each with its own lock, which
 * the tiebreak above cannot see across. A lock in the vault root would close both gaps; it is a
 * later improvement.
 */

export const LOCK_FILE = "_tick-lock.json";
/** A lease younger than this is held. A crashed tick frees its lease by simply getting old. */
export const LEASE_MS = 90_000;
/**
 * How long a new lease waits before it is trusted. Longer than the slowest write path of a rival
 * that read "free" before us, because that is how late it can still write: one write takes 200 to
 * 500 ms, but a double start plus Drive rate-limit retries was measured at 2.7 to 3.2 s, so 4 s leaves
 * room for that and a read. It costs 4 s per link and counts inside the function's minute
 * (advance.ts measures from its start, so the tick's own budget already has it taken off).
 */
export const LEASE_SETTLE_MS = 4_000;

type Lock = { startedAt: number | null; holder: string | null };

export type LeaseOptions = {
  /** Left out: LEASE_SETTLE_MS. 0 does not wait at all. */
  settleMs?: number;
  /** Left out: a real timer. */
  sleep?: (ms: number) => Promise<void>;
};

export type Lease = {
  /** Frees the lease. Never throws. */
  release(): Promise<void>;
};

/** The lease, or null when another tick holds it. Nothing is written when it is held at the first read. */
export async function takeLease(store: DriveStore, runId: string, holder: string, now: () => Date, options: LeaseOptions = {}): Promise<Lease | null> {
  const settleMs = options.settleMs ?? LEASE_SETTLE_MS;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const dailyFolder = await store.ensureFolder(store.rootId, DAILY_FOLDER);
  const runFolder = await store.ensureFolder(dailyFolder, runId);

  for (const file of await lockFiles(store, runFolder)) {
    if (isHeld((await readLockById(store, file.id)).startedAt, now().getTime())) return null;
  }

  const write = (lock: object) => store.upload(runFolder, LOCK_FILE, Buffer.from(JSON.stringify(lock), "utf8"), { mimeType: "application/json" });
  const written = await write({ startedAt: now().getTime(), holder });

  // From here on our lock is read by the id upload returned, never by listing the folder: a listing
  // right after a create (the first tick of every day makes the file in a brand-new folder) can lag
  // behind it, and would read as "not ours" and send a healthy tick away. Download by id does not lag.
  const release = async (): Promise<void> => {
    try {
      // Only our own lock is reset: a later tick that took over an expired lease keeps its own.
      if ((await readLockById(store, written.id)).holder !== holder) return;
      // startedAt goes back to the epoch, so the next tick finds the lease long expired.
      await write({ startedAt: 0, holder, releasedAt: now().getTime() });
    } catch {
      // Accepted, rare stall: until this lease expires (90 seconds) the next link of the chain answers
      // "tick-in-progress" and chains nothing, and the 09:30 pass carries the backup on.
      console.warn("Drive backup: could not release the tick lease; it expires by itself within 90 seconds");
    }
  };

  try {
    if ((await readLockById(store, written.id)).holder !== holder) return null; // another tick wrote after us
    // A rival that read "free" before our write landed may still be about to write: give it time, then
    // look again. Its write overwrites ours (same file), so what is in the file now is the last writer.
    if (settleMs > 0) await sleep(settleMs);
    if ((await readLockById(store, written.id)).holder !== holder) return null;
  } catch (error) {
    await release(); // best effort, never throws: do not leave a fresh lock holding for 90 seconds
    throw error;
  }

  // Looked at after the settle, so a duplicate file created while we waited is seen too.
  if (await lostToDuplicate(store, runFolder, written.id, holder, now)) {
    // Our own file is reset (the rival's is never touched), or the next link of the chain would find
    // it held for up to 90 seconds after the rival has finished.
    await release();
    return null;
  }
  return { release };
}

/** True when another lock file (not ours) is held by someone else and its id sorts before ours. Never throws: any failure means "no". */
async function lostToDuplicate(store: DriveStore, runFolder: string, ourId: string, holder: string, now: () => Date): Promise<boolean> {
  try {
    for (const file of await lockFiles(store, runFolder)) {
      if (file.id >= ourId) continue; // ours, or one that sorts after ours
      const other = await readLockById(store, file.id);
      if (other.holder !== holder && isHeld(other.startedAt, now().getTime())) return true;
    }
  } catch {
    // A failed or lagging listing, or a failed read: the duplicate is simply not noticed.
  }
  return false;
}

/** Every file named `_tick-lock.json` in the run folder (Drive can hold more than one). */
async function lockFiles(store: DriveStore, runFolder: string): Promise<{ id: string }[]> {
  return (await store.list(runFolder)).filter((e) => !e.isFolder && e.name === LOCK_FILE);
}

/** The lock in the file with this id. A file that is not a usable lock reads as empty fields. A failed download throws: it must never be mistaken for "free". */
async function readLockById(store: DriveStore, fileId: string): Promise<Lock> {
  const text = (await store.download(fileId)).toString("utf8");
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
