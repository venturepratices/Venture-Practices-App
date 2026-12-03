import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MemoryDriveStore } from "@/lib/drive/memory-store";
import { LEASE_MS, LOCK_FILE, isHeld, takeLease } from "@/lib/drive/tick-lease";
import type { DriveStore } from "@/lib/drive/types";

// The tick lease keeps two ticks of one vault from overlapping. It lives in
// one small file in the run folder and uses only ensureFolder, list, download
// and upload (a Contributor can replace a file in place).

const RUN = "2026-12-03";
const T = Date.parse("2026-12-03T03:30:00Z");
const now = () => new Date(T);

async function runFolder(store: MemoryDriveStore): Promise<string> {
  return store.ensureFolder(await store.ensureFolder(store.rootId, "daily"), RUN);
}

async function seedLock(store: MemoryDriveStore, lock: unknown): Promise<void> {
  await store.upload(await runFolder(store), LOCK_FILE, Buffer.from(typeof lock === "string" ? lock : JSON.stringify(lock)));
}

function readLock(store: MemoryDriveStore): Record<string, unknown> | null {
  const file = store.files().find((f) => f.path === `daily/${RUN}/${LOCK_FILE}`);
  return file ? (JSON.parse(file.bytes.toString("utf8")) as Record<string, unknown>) : null;
}

/** A store that counts every upload (by file name), and can run extra code right after an upload. */
function watched(store: MemoryDriveStore, afterUpload?: (name: string) => Promise<void>): { store: DriveStore; uploads: string[] } {
  const uploads: string[] = [];
  const proxy = new Proxy(store, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target) as unknown;
      if (typeof value !== "function") return value;
      if (prop === "upload") {
        return async (...args: unknown[]) => {
          uploads.push(String(args[1]));
          const entry = await (value as (...a: unknown[]) => Promise<unknown>).apply(target, args);
          await afterUpload?.(String(args[1]));
          return entry;
        };
      }
      return (value as (...a: unknown[]) => unknown).bind(target);
    },
  });
  return { store: proxy as unknown as DriveStore, uploads };
}

/**
 * A store whose listing lags: for the next `lagCalls` list() calls after any upload it still shows the
 * old (empty) folder. Drive's own answers right after a create can do this; download by id cannot.
 */
function laggy(store: MemoryDriveStore, lagCalls: number): DriveStore {
  let lag = 0;
  return new Proxy(store, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target) as unknown;
      if (typeof value !== "function") return value;
      if (prop === "upload") {
        return async (...args: unknown[]) => {
          const entry = await (value as (...a: unknown[]) => Promise<unknown>).apply(target, args);
          lag = lagCalls;
          return entry;
        };
      }
      if (prop === "list") {
        return async (...args: unknown[]) => {
          if (lag > 0) {
            lag -= 1;
            return [];
          }
          return (value as (...a: unknown[]) => Promise<unknown>).apply(target, args);
        };
      }
      return (value as (...a: unknown[]) => unknown).bind(target);
    },
  }) as unknown as DriveStore;
}

beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe("isHeld", () => {
  it("holds a lease younger than 90 seconds, in either direction of clock skew, and nothing else", () => {
    expect(isHeld(T - 1, T)).toBe(true);
    expect(isHeld(T - (LEASE_MS - 1), T)).toBe(true);
    expect(isHeld(T - LEASE_MS, T)).toBe(false);
    expect(isHeld(T + (LEASE_MS - 1), T)).toBe(true);
    expect(isHeld(T + LEASE_MS, T)).toBe(false);
    expect(isHeld(0, T)).toBe(false);
    expect(isHeld(null, T)).toBe(false);
  });
});

describe("takeLease", () => {
  it("writes { startedAt, holder } into the run folder and hands back a lease", async () => {
    const store = new MemoryDriveStore();
    const lease = await takeLease(store, RUN, "me", now);
    expect(lease).not.toBeNull();
    expect(readLock(store)).toEqual({ startedAt: T, holder: "me" });
  });

  it("returns null and writes nothing when a fresh lease is held", async () => {
    const raw = new MemoryDriveStore();
    await seedLock(raw, { startedAt: T - 30_000, holder: "other" });
    const { store, uploads } = watched(raw);
    expect(await takeLease(store, RUN, "me", now)).toBeNull();
    expect(uploads).toEqual([]);
    expect(readLock(raw)).toEqual({ startedAt: T - 30_000, holder: "other" });
  });

  it("takes over an expired lease, a released one, an unreadable one and one stamped far in the future", async () => {
    for (const lock of [
      { startedAt: T - LEASE_MS, holder: "crashed" },
      { startedAt: 0, holder: "old", releasedAt: T - 1_000 },
      "not json {",
      { holder: "no time" },
      { startedAt: "yesterday", holder: "text time" },
      { startedAt: T + 600_000, holder: "skewed" },
    ]) {
      const store = new MemoryDriveStore();
      await seedLock(store, lock);
      expect(await takeLease(store, RUN, "me", now)).not.toBeNull();
      expect(readLock(store)).toEqual({ startedAt: T, holder: "me" });
    }
  });

  it("backs off when another tick wrote its own lease between our read and our write", async () => {
    // Both read "free"; the other writes after us, so its lease is the one that stands.
    const raw = new MemoryDriveStore();
    const { store } = watched(raw, async (name) => {
      if (name === LOCK_FILE && readLock(raw)?.holder === "me") {
        await raw.upload(await runFolder(raw), LOCK_FILE, Buffer.from(JSON.stringify({ startedAt: T, holder: "rival" })));
      }
    });
    expect(await takeLease(store, RUN, "me", now)).toBeNull();
    expect(readLock(raw)).toEqual({ startedAt: T, holder: "rival" });
  });

  it("proceeds on the first tick of a new run folder even when the listing lags behind the lock's creation", async () => {
    // The 03:30 tick creates _tick-lock.json in a brand-new folder. The read-back is by the id upload returned.
    for (const lagCalls of [1, 3]) {
      const raw = new MemoryDriveStore();
      const lease = await takeLease(laggy(raw, lagCalls), RUN, "me", now);
      expect(lease).not.toBeNull();
      expect(readLock(raw)).toEqual({ startedAt: T, holder: "me" });
    }
  });

  it("still backs off from a rival's lease while the listing lags (the check is by id, not by listing)", async () => {
    const raw = new MemoryDriveStore();
    const { store } = watched(laggy(raw, 3) as unknown as MemoryDriveStore, async (name) => {
      if (name === LOCK_FILE && readLock(raw)?.holder === "me") {
        await raw.upload(await runFolder(raw), LOCK_FILE, Buffer.from(JSON.stringify({ startedAt: T, holder: "rival" })));
      }
    });
    expect(await takeLease(store, RUN, "me", now)).toBeNull();
    expect(readLock(raw)).toEqual({ startedAt: T, holder: "rival" });
  });

  it("releases by id as well: a lagging listing cannot leave the lease held", async () => {
    const raw = new MemoryDriveStore();
    const lease = await takeLease(laggy(raw, 2), RUN, "me", now);
    await lease!.release();
    expect(readLock(raw)).toEqual({ startedAt: 0, holder: "me", releasedAt: T });
  });

  it("when the read-back throws, resets our lock before rethrowing, so it does not hold for 90 seconds", async () => {
    const store = new MemoryDriveStore();
    // A brand-new folder has no lock to read first, so the first download is the read-back.
    store.failNth("download", 1, new Error("Drive read failed"));
    await expect(takeLease(store, RUN, "me", now)).rejects.toThrow("Drive read failed");
    expect(readLock(store)).toEqual({ startedAt: 0, holder: "me", releasedAt: T });
  });

  it("rethrows the original error even when the reset cannot run either (the lease then expires by itself)", async () => {
    const store = new MemoryDriveStore();
    store.failNth("download", 1, new Error("first failure"));
    store.failNth("download", 2, new Error("second failure"));
    await expect(takeLease(store, RUN, "me", now)).rejects.toThrow("first failure");
    expect(readLock(store)).toEqual({ startedAt: T, holder: "me" });
    expect(console.warn).toHaveBeenCalledTimes(1);
  });

  it("does not trust a failed read of the lock file: the error is thrown, not read as 'free'", async () => {
    const store = new MemoryDriveStore();
    await seedLock(store, { startedAt: T - 5_000, holder: "other" });
    store.failNth("download", 1, new Error("Drive down"));
    await expect(takeLease(store, RUN, "me", now)).rejects.toThrow("Drive down");
    expect(readLock(store)).toEqual({ startedAt: T - 5_000, holder: "other" });
  });
});

describe("release", () => {
  it("marks the lease released: startedAt back to the epoch, with the time of release", async () => {
    const store = new MemoryDriveStore();
    const lease = await takeLease(store, RUN, "me", now);
    await lease!.release();
    expect(readLock(store)).toEqual({ startedAt: 0, holder: "me", releasedAt: T });
  });

  it("leaves the lock alone when it is no longer ours (a later tick took it over)", async () => {
    const store = new MemoryDriveStore();
    const lease = await takeLease(store, RUN, "me", now);
    await seedLock(store, { startedAt: T + 1_000, holder: "later" });
    await lease!.release();
    expect(readLock(store)).toEqual({ startedAt: T + 1_000, holder: "later" });
  });

  it("swallows a failing release with a fixed warning (the lease then expires by itself)", async () => {
    const store = new MemoryDriveStore();
    const lease = await takeLease(store, RUN, "me", now);
    store.failNth("upload", 1, new Error("SECRET-DRIVE-TEXT"));
    await expect(lease!.release()).resolves.toBeUndefined();
    expect(readLock(store)).toEqual({ startedAt: T, holder: "me" });
    expect(console.warn).toHaveBeenCalledTimes(1);
    expect(String(vi.mocked(console.warn).mock.calls[0])).not.toContain("SECRET-DRIVE-TEXT");
  });

  it("swallows a failing read while releasing", async () => {
    const store = new MemoryDriveStore();
    const lease = await takeLease(store, RUN, "me", now);
    store.failNth("download", 1, new Error("Drive down"));
    await expect(lease!.release()).resolves.toBeUndefined();
    expect(readLock(store)).toEqual({ startedAt: T, holder: "me" });
  });
});
