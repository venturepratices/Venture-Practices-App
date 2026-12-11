import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

// pool-copy.ts imports blob-source.ts (for BlobListError), which imports the Blob SDK.
vi.mock("@vercel/blob", () => ({ list: vi.fn(), get: vi.fn() }));

import { DriveAccessError, HINT_CONTRIBUTOR, HINT_SHARED_DRIVE } from "@/lib/drive/errors";
import { poolFileName, sha256Hex } from "@/lib/drive/format";
import { MemoryDriveStore } from "@/lib/drive/memory-store";
import {
  TEMP_PREFIX,
  dataKeyId,
  explainDriveError,
  fileDeadline,
  hasLockedPoolFiles,
  isEncryptedPoolName,
  poolStoredName,
  sweepStaleTempDirs,
} from "@/lib/drive/pool-copy";

// Every key in this file is made fresh with randomBytes.

const ITEM = { pathname: "sales-files/a.pdf", etag: '"abcdef12-first"' };

describe("pool file names", () => {
  it("dataKeyId is the first 8 hex characters of the data key's sha256, and differs between keys", () => {
    const key = randomBytes(32);
    expect(dataKeyId(key)).toBe(sha256Hex(key).slice(0, 8));
    expect(dataKeyId(key)).toMatch(/^[0-9a-f]{8}$/);
    expect(dataKeyId(randomBytes(32))).not.toBe(dataKeyId(key));
  });

  it("a plaintext run uses poolFileName as it is", () => {
    expect(poolStoredName(ITEM, null)).toBe(poolFileName(ITEM));
  });

  it("a keyed run uses an opaque keyed hash, then the data key id and .enc, so it never meets a plaintext file or one locked with another key", () => {
    const keyA = randomBytes(32);
    const keyB = randomBytes(32);
    expect(poolStoredName(ITEM, keyA)).toMatch(new RegExp(`^[0-9a-f]{32}\\.${dataKeyId(keyA)}\\.enc$`));
    expect(poolStoredName(ITEM, keyA)).not.toBe(poolStoredName(ITEM, null));
    expect(poolStoredName(ITEM, keyA)).not.toBe(poolStoredName(ITEM, keyB));
  });

  describe("keyed names are opaque", () => {
    const SECRET = { pathname: "clients/acme/secret-contract.pdf", etag: '"0123abcd-secret-etag"' };
    const key = randomBytes(32);

    it("contain no part of the pathname, the etag or the pool folder", () => {
      const name = poolStoredName(SECRET, key);
      for (const piece of ["clients", "acme", "secret", "contract", "pdf", "__", "0123abcd", "etag", "main", "assets", "/"]) expect(name).not.toContain(piece);
      expect(name).toMatch(/^[0-9a-f]{32}\.[0-9a-f]{8}\.enc$/);
    });

    it("are the same every time for the same file and key, and differ for another key, another etag or another pathname", () => {
      expect(poolStoredName({ ...SECRET }, Buffer.from(key))).toBe(poolStoredName(SECRET, key));
      expect(poolStoredName(SECRET, randomBytes(32))).not.toBe(poolStoredName(SECRET, key));
      expect(poolStoredName({ ...SECRET, etag: '"0123abcd-other"' }, key)).not.toBe(poolStoredName(SECRET, key));
      expect(poolStoredName({ ...SECRET, pathname: "clients/acme/other.pdf" }, key)).not.toBe(poolStoredName(SECRET, key));
    });

    it("are not the plain sha256 of the pathname and etag (a guesser without the key cannot test a name)", () => {
      const name = poolStoredName(SECRET, key);
      for (const guess of [`${SECRET.pathname}\n${SECRET.etag}`, `pool-name:v1\n${SECRET.pathname}\n${SECRET.etag}`, SECRET.pathname]) {
        expect(name.startsWith(sha256Hex(guess).slice(0, 32))).toBe(false);
      }
    });

    it("an unkeyed run keeps the readable name", () => {
      expect(poolStoredName(SECRET, null)).toBe("clients__acme__secret-contract.pdf__0123abcd");
    });

    it("are still recognised as locked, plain and with the .e<hex> suffix", () => {
      const name = poolStoredName(SECRET, key);
      expect(isEncryptedPoolName(name)).toBe(true);
      expect(isEncryptedPoolName(`${name}.e${sha256Hex(SECRET.etag).slice(0, 16)}`)).toBe(true);
    });
  });

  it("still refuses an etag with nothing usable in it", () => {
    expect(() => poolStoredName({ pathname: "a.txt", etag: '"--"' }, randomBytes(32))).toThrow(/etag/);
  });
});

describe("explainDriveError", () => {
  const raw = (code: number, reason?: string) => Object.assign(new Error("raw google error"), { code, errors: reason ? [{ reason }] : [] });

  it("turns a 403 storageQuotaExceeded into a DriveAccessError with the Shared Drive hint", () => {
    const explained = explainDriveError(raw(403, "storageQuotaExceeded"));
    expect(explained).toBeInstanceOf(DriveAccessError);
    expect((explained as DriveAccessError).hint).toBe(HINT_SHARED_DRIVE);
  });

  it.each(["forbidden", "insufficientFilePermissions"])("turns a 403 %s into a DriveAccessError with the Contributor hint", (reason) => {
    const explained = explainDriveError(raw(403, reason));
    expect(explained).toBeInstanceOf(DriveAccessError);
    expect((explained as DriveAccessError).hint).toBe(HINT_CONTRIBUTOR);
  });

  it.each(["dailyLimitExceeded", "sharingRateLimitExceeded", "userRateLimitExceeded", "rateLimitExceeded", "driveFileLimitExceeded"])(
    "leaves %s alone as an ordinary retryable error",
    (reason) => {
      const error = raw(403, reason);
      expect(explainDriveError(error)).toBe(error);
    }
  );

  it("returns a DriveAccessError, a non-403 error, a 403 with no reason and a non-error exactly as it came", () => {
    const access = new DriveAccessError("already explained", HINT_CONTRIBUTOR);
    expect(explainDriveError(access)).toBe(access);
    const missing = raw(404, "notFound");
    expect(explainDriveError(missing)).toBe(missing);
    const bare = raw(403);
    expect(explainDriveError(bare)).toBe(bare);
    expect(explainDriveError("a string")).toBe("a string");
    expect(explainDriveError(null)).toBeNull();
  });
});

describe("fileDeadline", () => {
  it("is the budget plus the grace, but never later than 42 seconds after the function started", () => {
    expect(fileDeadline({ start: 1000, budgetMs: 10_000, graceMs: 4_000 })).toBe(15_000);
    expect(fileDeadline({ start: 1000, budgetMs: 40_000, graceMs: 4_000 })).toBe(43_000);
    expect(fileDeadline({ start: 1000, budgetMs: 40_000, graceMs: 30_000 })).toBe(43_000);
  });
});

describe("sweepStaleTempDirs", () => {
  it("removes drive-backup folders older than 2 minutes and leaves fresh ones and other folders alone", async () => {
    const stale = mkdtempSync(join(tmpdir(), TEMP_PREFIX));
    const fresh = mkdtempSync(join(tmpdir(), TEMP_PREFIX));
    const other = mkdtempSync(join(tmpdir(), "not-ours-"));
    const old = new Date(Date.now() - 20 * 60 * 1000);
    utimesSync(stale, old, old);
    utimesSync(other, old, old);
    try {
      await sweepStaleTempDirs();
      expect(existsSync(stale)).toBe(false);
      expect(existsSync(fresh)).toBe(true);
      expect(existsSync(other)).toBe(true);
    } finally {
      for (const dir of [stale, fresh, other]) rmSync(dir, { recursive: true, force: true });
    }
  });

  it("sweeps a drive-backup folder older than 2 minutes, and keeps one younger than that (M4)", async () => {
    const threeMinutes = mkdtempSync(join(tmpdir(), TEMP_PREFIX));
    const oneMinute = mkdtempSync(join(tmpdir(), TEMP_PREFIX));
    utimesSync(threeMinutes, new Date(Date.now() - 3 * 60 * 1000), new Date(Date.now() - 3 * 60 * 1000));
    utimesSync(oneMinute, new Date(Date.now() - 60 * 1000), new Date(Date.now() - 60 * 1000));
    try {
      await sweepStaleTempDirs();
      expect(existsSync(threeMinutes)).toBe(false);
      expect(existsSync(oneMinute)).toBe(true);
    } finally {
      for (const dir of [threeMinutes, oneMinute]) rmSync(dir, { recursive: true, force: true });
    }
  });

  it("never throws", async () => {
    await expect(sweepStaleTempDirs(Number.NaN)).resolves.toBeUndefined();
  });
});

describe("hasLockedPoolFiles", () => {
  async function poolWith(name: string, where: "main" | "assets" | "elsewhere" = "main") {
    const store = new MemoryDriveStore();
    const parent = await store.ensureFolder(store.rootId, where === "elsewhere" ? "daily" : "blobs");
    const folder = await store.ensureFolder(parent, where === "elsewhere" ? "2026-12-03" : where);
    await store.upload(folder, name, Buffer.from("x"));
    return store;
  }
  const check = async (store: MemoryDriveStore) => hasLockedPoolFiles(store, await store.list(store.rootId));

  it("is false for an empty vault and for plaintext pool files", async () => {
    expect(await check(new MemoryDriveStore())).toBe(false);
    expect(await check(await poolWith("sales-files__a.pdf__abcdef12"))).toBe(false);
  });

  it("is true when a .enc file is in blobs/main or blobs/assets", async () => {
    expect(await check(await poolWith("a__abcdef12.0123abcd.enc", "main"))).toBe(true);
    expect(await check(await poolWith("a__abcdef12.0123abcd.enc", "assets"))).toBe(true);
  });

  it("ignores a .enc file anywhere else", async () => {
    expect(await check(await poolWith("something.enc", "elsewhere"))).toBe(false);
  });

  it("is true when the only locked file carries the .e<hex> etag suffix", async () => {
    expect(await check(await poolWith(`a__abcdef12.0123abcd.enc.e${"0123456789abcdef"}`, "main"))).toBe(true);
    expect(await check(await poolWith(`a__abcdef12.0123abcd.enc.e${"fedcba9876543210"}`, "assets"))).toBe(true);
  });

  it("is false for a pool file that only looks locked", async () => {
    expect(await check(await poolWith("notes.enc", "main"))).toBe(false);
    expect(await check(await poolWith("a__abcdef12.0123abcd.enc.bak", "main"))).toBe(false);
  });
});

describe("isEncryptedPoolName", () => {
  const key = randomBytes(32);
  const hex16 = "0123456789abcdef";

  it("matches a keyed pool name, plain and disambiguated", () => {
    const keyed = poolStoredName(ITEM, key);
    expect(isEncryptedPoolName(keyed)).toBe(true);
    expect(isEncryptedPoolName(`${keyed}.e${hex16}`)).toBe(true);
    expect(isEncryptedPoolName(`${keyed}.e${sha256Hex(ITEM.etag).slice(0, 16)}`)).toBe(true);
  });

  it.each([
    ["a plaintext pool name", poolFileName(ITEM)],
    ["a disambiguated plaintext pool name", `${poolFileName(ITEM)}.e${hex16}`],
    ["a bare .enc", "notes.enc"],
    ["a key id that is too short", "a__abcdef12.0123abc.enc"],
    ["a key id in capitals", "a__abcdef12.0123ABCD.enc"],
    ["a suffix that is too short", `a__abcdef12.0123abcd.enc.e${hex16.slice(0, 15)}`],
    ["a suffix that is too long", `a__abcdef12.0123abcd.enc.e${hex16}0`],
    ["a suffix in capitals", `a__abcdef12.0123abcd.enc.e${hex16.toUpperCase()}`],
    ["something after .enc", "a__abcdef12.0123abcd.enc.bak"],
    ["more after .enc than a suffix", `a__abcdef12.0123abcd.enc.e${hex16}.x`],
    [".encx", "a__abcdef12.0123abcd.encx"],
  ])("does not match %s", (_label, name) => {
    expect(isEncryptedPoolName(name)).toBe(false);
  });
});
