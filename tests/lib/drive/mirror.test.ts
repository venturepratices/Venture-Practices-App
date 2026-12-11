import { randomBytes } from "node:crypto";
import { buffer } from "node:stream/consumers";

import { describe, expect, it } from "vitest";

import { MemoryDriveStore } from "@/lib/drive/memory-store";
import { mirrorTick } from "@/lib/drive/mirror";
import type { DriveEntry, DriveStore } from "@/lib/drive/types";

import { makeManifest } from "./fixtures";

const NOW = new Date("2026-12-03T10:00:00Z");
const README = "README-HOW-TO-READ-THIS-BACKUP.txt";
const VAULT_KEY = "vault-key.json";
const BIG_POOL_FILE = "uploads__big-scan.pdf__abcd1234";

// ---- helpers ---------------------------------------------------------------

/**
 * Adds `<kind>/<runId>/` to a store by hand (so these tests do not depend on
 * the backup writer): five files and a nested `tables/` folder, and a
 * manifest.json unless told otherwise.
 */
async function addRun(
  store: MemoryDriveStore,
  runId: string,
  opts: { manifest?: boolean; kind?: "daily" | "monthly" } = {}
): Promise<void> {
  const kindFolder = await store.ensureFolder(store.rootId, opts.kind ?? "daily");
  const run = await store.ensureFolder(kindFolder, runId);
  const tables = await store.ensureFolder(run, "tables");
  await store.upload(run, "blobs-index.json.gz", randomBytes(300), { appProperties: { kind: "index", runId } });
  await store.upload(run, "db-index.json", Buffer.from(JSON.stringify({ runId })));
  await store.upload(run, "pool-refs.json", Buffer.from(JSON.stringify([`main/${BIG_POOL_FILE}`])));
  await store.upload(tables, "teamMembers.part-0001.json.gz", randomBytes(5_000), {
    appProperties: { table: "teamMembers" },
  });
  await store.upload(tables, "tasks.part-0001.json.gz", randomBytes(70_000), { appProperties: { table: "tasks" } });
  if (opts.manifest !== false) {
    await store.upload(run, "manifest.json", Buffer.from(JSON.stringify(makeManifest({ runId }))));
  }
}

/** The vault-level files: the readme, the wrapped key and a pool holding a 2 MB random file. */
async function addRootAndPool(store: MemoryDriveStore): Promise<void> {
  await store.upload(store.rootId, README, Buffer.from("How to read this backup.\n"), { appProperties: { kind: "readme" } });
  await store.upload(store.rootId, VAULT_KEY, Buffer.from(JSON.stringify({ formatVersion: 1, encryption: { keyId: "aa11bb22" } })));
  const blobs = await store.ensureFolder(store.rootId, "blobs");
  const main = await store.ensureFolder(blobs, "main");
  const assets = await store.ensureFolder(blobs, "assets");
  await store.upload(main, BIG_POOL_FILE, randomBytes(2 * 1024 * 1024), { appProperties: { sha256: "f".repeat(64) } });
  await store.upload(assets, "logo.png__ffff0000", randomBytes(1_000), { appProperties: { sha256: "e".repeat(64) } });
}

/** A primary vault with the given complete daily runs (and the shared files and pool). */
async function buildPrimary(runIds: string[] = ["2026-12-03"]): Promise<MemoryDriveStore> {
  const primary = new MemoryDriveStore();
  await addRootAndPool(primary);
  for (const runId of runIds) await addRun(primary, runId);
  return primary;
}

/** Wraps a store, replacing some methods and passing everything else straight through. */
function wrap(store: DriveStore, overrides: Partial<DriveStore>): DriveStore {
  return new Proxy(store, {
    get(target, prop) {
      if (prop in overrides) return overrides[prop as keyof DriveStore];
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** The primary as the mirror sees it: any attempt to write to it throws. */
function readOnly(store: DriveStore): DriveStore {
  const refuse = async (): Promise<never> => {
    throw new Error("the mirror must never write to the first vault");
  };
  return wrap(store, { ensureFolder: refuse, upload: refuse, copy: refuse, trash: refuse, checkWritable: refuse });
}

/** The names of every file uploaded through `store`, in order (an attempt that throws still counts). */
function recordUploads(store: DriveStore): { store: DriveStore; uploads: string[] } {
  const uploads: string[] = [];
  return {
    uploads,
    store: wrap(store, {
      upload: (...args: Parameters<DriveStore["upload"]>) => {
        uploads.push(args[1]);
        return store.upload(...args);
      },
    }),
  };
}

/** A clock the test moves by hand. */
function makeClock() {
  let t = NOW.getTime();
  return { now: () => new Date(t), advance: (ms: number) => void (t += ms) };
}

/** Every file below a folder with its entry (so appProperties can be compared), keyed by path. */
async function walk(store: DriveStore, folderId = store.rootId, prefix = ""): Promise<{ path: string; entry: DriveEntry }[]> {
  const found: { path: string; entry: DriveEntry }[] = [];
  for (const entry of await store.list(folderId)) {
    if (entry.isFolder) found.push(...(await walk(store, entry.id, `${prefix}${entry.name}/`)));
    else found.push({ path: `${prefix}${entry.name}`, entry });
  }
  return found;
}

async function propsByPath(store: DriveStore): Promise<Record<string, Record<string, string>>> {
  return Object.fromEntries((await walk(store)).map(({ path, entry }) => [path, entry.appProperties]));
}

/** The second vault holds exactly the first vault's files: same paths, same bytes, same appProperties. */
async function expectMirrored(primary: MemoryDriveStore, secondary: MemoryDriveStore): Promise<void> {
  const original = primary.files();
  const copy = secondary.files();
  expect(copy.map((f) => f.path)).toEqual(original.map((f) => f.path));
  for (const [i, file] of original.entries()) {
    expect(copy[i].bytes.equals(file.bytes), `${file.path} is byte for byte identical`).toBe(true);
  }
  expect(await propsByPath(secondary)).toEqual(await propsByPath(primary));
}

function hasManifest(store: MemoryDriveStore, runId = "2026-12-03"): boolean {
  return store.files().some((f) => f.path === `daily/${runId}/manifest.json`);
}

// ---- the tests -------------------------------------------------------------

describe("mirrorTick", () => {
  it("copies a complete run to the second vault byte for byte, pool and wrapped key included", async () => {
    const primary = await buildPrimary();
    const secondary = new MemoryDriveStore();
    const total = primary.files().length;

    const result = await mirrorTick({ primary: readOnly(primary), secondary, now: () => NOW });

    expect(result).toEqual({ runId: "2026-12-03", status: "complete", copied: total, remaining: 0 });
    await expectMirrored(primary, secondary);
    expect(secondary.files().some((f) => f.path === "daily/2026-12-03/tables/tasks.part-0001.json.gz")).toBe(true);
    expect(secondary.files().some((f) => f.path === `blobs/main/${BIG_POOL_FILE}` && f.size === 2 * 1024 * 1024)).toBe(true);
  });

  it("writes manifest.json last, after every other file", async () => {
    const primary = await buildPrimary();
    const secondary = recordUploads(new MemoryDriveStore());

    await mirrorTick({ primary: readOnly(primary), secondary: secondary.store, now: () => NOW });

    expect(secondary.uploads.at(-1)).toBe("manifest.json");
    expect(secondary.uploads.filter((name) => name === "manifest.json")).toHaveLength(1);
  });

  it("with a budget of 0 copies nothing, then the next call finishes the run", async () => {
    const primary = await buildPrimary();
    const raw = new MemoryDriveStore();
    const secondary = recordUploads(raw);
    const total = primary.files().length;

    const idle = await mirrorTick({ primary: readOnly(primary), secondary: secondary.store, now: () => NOW }, { budgetMs: 0 });
    expect(idle).toEqual({ runId: "2026-12-03", status: "in-progress", copied: 0, remaining: total });
    expect(hasManifest(raw)).toBe(false);

    const done = await mirrorTick({ primary: readOnly(primary), secondary: secondary.store, now: () => NOW });
    expect(done).toEqual({ runId: "2026-12-03", status: "complete", copied: total, remaining: 0 });
    await expectMirrored(primary, raw);
  });

  it("stops between files when the budget is spent and resumes without recopying a file", async () => {
    const primary = await buildPrimary();
    const raw = new MemoryDriveStore();
    const recorder = recordUploads(raw);
    const clock = makeClock();
    // Every upload takes one second on the test clock.
    const secondary = wrap(recorder.store, {
      upload: async (...args: Parameters<DriveStore["upload"]>) => {
        const entry = await recorder.store.upload(...args);
        clock.advance(1_000);
        return entry;
      },
    });
    const total = primary.files().length;

    const first = await mirrorTick({ primary: readOnly(primary), secondary, now: clock.now }, { budgetMs: 3_500 });
    expect(first).toEqual({ runId: "2026-12-03", status: "in-progress", copied: 4, remaining: total - 4 });
    expect(hasManifest(raw)).toBe(false);

    const second = await mirrorTick({ primary: readOnly(primary), secondary, now: clock.now });
    expect(second).toEqual({ runId: "2026-12-03", status: "complete", copied: total - 4, remaining: 0 });
    expect(recorder.uploads).toHaveLength(total);
    await expectMirrored(primary, raw);
  });

  it("counts manifest.json as remaining when the budget runs out just before it", async () => {
    const primary = await buildPrimary();
    const raw = new MemoryDriveStore();
    const clock = makeClock();
    const secondary = wrap(raw, {
      upload: async (...args: Parameters<DriveStore["upload"]>) => {
        const entry = await raw.upload(...args);
        clock.advance(1_000);
        return entry;
      },
    });
    const total = primary.files().length;

    const first = await mirrorTick({ primary: readOnly(primary), secondary, now: clock.now }, { budgetMs: (total - 1.5) * 1_000 });
    expect(first).toEqual({ runId: "2026-12-03", status: "in-progress", copied: total - 1, remaining: 1 });
    expect(hasManifest(raw)).toBe(false);

    const second = await mirrorTick({ primary: readOnly(primary), secondary, now: clock.now });
    expect(second).toEqual({ runId: "2026-12-03", status: "complete", copied: 1, remaining: 0 });
    await expectMirrored(primary, raw);
  });

  it("never mirrors a run that has no manifest.json, and creates nothing for it", async () => {
    const primary = new MemoryDriveStore();
    await addRootAndPool(primary);
    await addRun(primary, "2026-12-03", { manifest: false });
    const secondary = new MemoryDriveStore();

    const result = await mirrorTick({ primary: readOnly(primary), secondary, now: () => NOW });

    expect(result).toEqual({ runId: null, status: "nothing-to-do", copied: 0, remaining: 0 });
    expect(await secondary.list(secondary.rootId)).toEqual([]);
  });

  it("skips an unfinished newer run and mirrors the newest finished one", async () => {
    const primary = new MemoryDriveStore();
    await addRootAndPool(primary);
    await addRun(primary, "2026-12-02");
    await addRun(primary, "2026-12-03", { manifest: false });
    const secondary = new MemoryDriveStore();

    const result = await mirrorTick({ primary: readOnly(primary), secondary, now: () => NOW });

    expect(result.runId).toBe("2026-12-02");
    expect(result.status).toBe("complete");
    expect(secondary.files().filter((f) => f.path.startsWith("daily/2026-12-03/"))).toEqual([]);
  });

  it("ignores monthly copies", async () => {
    const primary = new MemoryDriveStore();
    await addRootAndPool(primary);
    await addRun(primary, "2026-12", { kind: "monthly" });
    const secondary = new MemoryDriveStore();

    const result = await mirrorTick({ primary: readOnly(primary), secondary, now: () => NOW });

    expect(result).toEqual({ runId: null, status: "nothing-to-do", copied: 0, remaining: 0 });
    expect(await secondary.list(secondary.rootId)).toEqual([]);
  });

  it("leaves no manifest.json when an upload throws, and the next call resumes without recopying", async () => {
    const primary = await buildPrimary();
    const raw = new MemoryDriveStore();
    raw.failNth("upload", 3, new Error("Drive had a hiccup"));
    const total = primary.files().length;

    await expect(mirrorTick({ primary: readOnly(primary), secondary: raw, now: () => NOW })).rejects.toThrow("Drive had a hiccup");
    expect(hasManifest(raw)).toBe(false);
    expect(raw.files()).toHaveLength(2);

    const resumed = await mirrorTick({ primary: readOnly(primary), secondary: raw, now: () => NOW });
    expect(resumed).toEqual({ runId: "2026-12-03", status: "complete", copied: total - 2, remaining: 0 });
    await expectMirrored(primary, raw);
  });

  describe("checksums", () => {
    /** A secondary that damages one file on its way in: same size, one byte flipped. */
    function damaging(raw: MemoryDriveStore, fileName: string): DriveStore {
      return wrap(raw, {
        upload: async (folderId, name, body, opts) => {
          const bytes = Buffer.isBuffer(body) ? Buffer.from(body) : await buffer(body);
          if (name === fileName) bytes[0] ^= 0xff;
          return raw.upload(folderId, name, bytes, opts);
        },
      });
    }

    it("throws, naming the file, when the second vault's checksum does not match, and never writes manifest.json", async () => {
      const primary = await buildPrimary();
      const raw = new MemoryDriveStore();

      const attempt = mirrorTick({ primary: readOnly(primary), secondary: damaging(raw, "tasks.part-0001.json.gz"), now: () => NOW });

      await expect(attempt).rejects.toThrow("tasks.part-0001.json.gz");
      expect(hasManifest(raw)).toBe(false);
    });

    it("recopies a damaged file of the right size on the next call instead of trusting it", async () => {
      const primary = await buildPrimary();
      const raw = new MemoryDriveStore();
      await expect(
        mirrorTick({ primary: readOnly(primary), secondary: damaging(raw, "tasks.part-0001.json.gz"), now: () => NOW })
      ).rejects.toThrow();

      const result = await mirrorTick({ primary: readOnly(primary), secondary: raw, now: () => NOW });

      expect(result.status).toBe("complete");
      await expectMirrored(primary, raw);
    });

    it("does not check a file whose original has no checksum", async () => {
      const primary = await buildPrimary();
      const withoutMd5 = wrap(readOnly(primary), {
        list: async (folderId) => (await primary.list(folderId)).map((entry) => ({ ...entry, md5: null })),
      });
      const raw = new MemoryDriveStore();

      const result = await mirrorTick({ primary: withoutMd5, secondary: raw, now: () => NOW });

      expect(result.status).toBe("complete");
      await expectMirrored(primary, raw);
    });
  });

  describe("picking the run", () => {
    it("returns nothing-to-do, uploading nothing, when the newest run is already complete in the second vault", async () => {
      const primary = await buildPrimary();
      const raw = new MemoryDriveStore();
      await mirrorTick({ primary: readOnly(primary), secondary: raw, now: () => NOW });
      const secondary = recordUploads(raw);

      const result = await mirrorTick({ primary: readOnly(primary), secondary: secondary.store, now: () => NOW });

      expect(result).toEqual({ runId: null, status: "nothing-to-do", copied: 0, remaining: 0 });
      expect(secondary.uploads).toEqual([]);
    });

    it("mirrors the newest unmirrored run first and fills older gaps one run per call", async () => {
      const primary = await buildPrimary(["2026-12-01", "2026-12-02"]);
      const raw = new MemoryDriveStore();
      const secondary = recordUploads(raw);
      const deps = { primary: readOnly(primary), secondary: secondary.store, now: () => NOW };

      const newest = await mirrorTick(deps);
      expect(newest.runId).toBe("2026-12-02");
      expect(raw.files().some((f) => f.path.startsWith("daily/2026-12-01/"))).toBe(false);

      // Only that run's own five files and manifest: the key, readme and pool are already there.
      secondary.uploads.length = 0;
      const older = await mirrorTick(deps);
      expect(older).toEqual({ runId: "2026-12-01", status: "complete", copied: 6, remaining: 0 });
      expect(secondary.uploads).toHaveLength(6);

      expect((await mirrorTick(deps)).status).toBe("nothing-to-do");
      await expectMirrored(primary, raw);
    });
  });

  describe("skipping what is already there", () => {
    it("does not upload a pool file the second vault already has with the same name and size", async () => {
      const primary = await buildPrimary();
      const raw = new MemoryDriveStore();
      const blobs = await raw.ensureFolder(raw.rootId, "blobs");
      const main = await raw.ensureFolder(blobs, "main");
      const original = primary.files().find((f) => f.name === BIG_POOL_FILE);
      await raw.upload(main, BIG_POOL_FILE, original!.bytes, { appProperties: { sha256: "f".repeat(64) } });
      const secondary = recordUploads(raw);

      const result = await mirrorTick({ primary: readOnly(primary), secondary: secondary.store, now: () => NOW });

      expect(secondary.uploads).not.toContain(BIG_POOL_FILE);
      expect(result.copied).toBe(primary.files().length - 1);
      await expectMirrored(primary, raw);
    });

    it("replaces a pool file of the same name but a different size", async () => {
      const primary = await buildPrimary();
      const raw = new MemoryDriveStore();
      const blobs = await raw.ensureFolder(raw.rootId, "blobs");
      const main = await raw.ensureFolder(blobs, "main");
      await raw.upload(main, BIG_POOL_FILE, randomBytes(1_024), { appProperties: {} });

      const result = await mirrorTick({ primary: readOnly(primary), secondary: raw, now: () => NOW });

      expect(result.status).toBe("complete");
      await expectMirrored(primary, raw);
    });

    it("replaces a readme that differs", async () => {
      const primary = await buildPrimary();
      const raw = new MemoryDriveStore();
      await raw.upload(raw.rootId, README, Buffer.from("An older readme\n"));

      await mirrorTick({ primary: readOnly(primary), secondary: raw, now: () => NOW });

      await expectMirrored(primary, raw);
    });
  });

  describe("the wrapped vault key", () => {
    it("refuses a second vault that already holds a different vault key, before copying anything else", async () => {
      const primary = await buildPrimary();
      const raw = new MemoryDriveStore();
      await raw.upload(raw.rootId, VAULT_KEY, Buffer.from(JSON.stringify({ formatVersion: 1, encryption: { keyId: "ccddeeff" } })));
      const secondary = recordUploads(raw);

      await expect(mirrorTick({ primary: readOnly(primary), secondary: secondary.store, now: () => NOW })).rejects.toThrow(
        new Error("The second vault already holds a different vault key.")
      );

      expect(secondary.uploads).toEqual([]);
      expect(raw.files().map((f) => f.path)).toEqual([VAULT_KEY]);
    });

    it("accepts an identical vault key without uploading it again", async () => {
      const primary = await buildPrimary();
      const raw = new MemoryDriveStore();
      await raw.upload(raw.rootId, VAULT_KEY, primary.files().find((f) => f.name === VAULT_KEY)!.bytes);
      const secondary = recordUploads(raw);

      const result = await mirrorTick({ primary: readOnly(primary), secondary: secondary.store, now: () => NOW });

      expect(result.status).toBe("complete");
      expect(secondary.uploads).not.toContain(VAULT_KEY);
      await expectMirrored(primary, raw);
    });

    it("copies a run from a plaintext first vault that has no vault key", async () => {
      const primary = new MemoryDriveStore();
      await addRun(primary, "2026-12-03");
      const secondary = new MemoryDriveStore();

      const result = await mirrorTick({ primary: readOnly(primary), secondary, now: () => NOW });

      expect(result.status).toBe("complete");
      await expectMirrored(primary, secondary);
    });
  });

  describe("what the second vault is allowed to do", () => {
    it("is rejected, with a plain sentence and before anything is copied, when it cannot add files", async () => {
      const primary = await buildPrimary();
      const raw = new MemoryDriveStore();
      const secondary = recordUploads(wrap(raw, { capabilities: async () => ({ canAdd: false, canTrash: false }) }));

      await expect(mirrorTick({ primary: readOnly(primary), secondary: secondary.store, now: () => NOW })).rejects.toThrow(
        new Error("The second vault is read-only for this account, so nothing can be copied there.")
      );

      expect(secondary.uploads).toEqual([]);
      expect(await raw.list(raw.rootId)).toEqual([]);
    });

    it("works normally when the second vault can add but not trash (a Contributor-only mirror)", async () => {
      const primary = await buildPrimary();
      const secondary = new MemoryDriveStore({ canTrash: false });

      const result = await mirrorTick({ primary: readOnly(primary), secondary, now: () => NOW });

      expect(result.status).toBe("complete");
      await expectMirrored(primary, secondary);
    });
  });
});

describe("mirrorTick: planted folders and damaged manifests", () => {
  it("never mirrors a run dated in the future, and creates nothing for it", async () => {
    const primary = await buildPrimary(["2026-12-03"]);
    await addRun(primary, "2099-01-01");
    const secondary = new MemoryDriveStore();

    const result = await mirrorTick({ primary: readOnly(primary), secondary, now: () => NOW });

    expect(result).toMatchObject({ runId: "2026-12-03", status: "complete" });
    expect(secondary.files().some((f) => f.path.startsWith("daily/2099-01-01/"))).toBe(false);
    expect((await mirrorTick({ primary: readOnly(primary), secondary, now: () => NOW })).status).toBe("nothing-to-do");
  });

  it("has nothing to do when the only complete run is dated in the future", async () => {
    const primary = new MemoryDriveStore();
    await addRootAndPool(primary);
    await addRun(primary, "2099-01-01");
    const secondary = new MemoryDriveStore();

    const result = await mirrorTick({ primary: readOnly(primary), secondary, now: () => NOW });

    expect(result).toEqual({ runId: null, status: "nothing-to-do", copied: 0, remaining: 0 });
    expect(await secondary.list(secondary.rootId)).toEqual([]);
  });

  it("still mirrors a run dated tomorrow (a clock that is a little ahead)", async () => {
    const primary = await buildPrimary(["2026-12-04"]);
    const secondary = new MemoryDriveStore();
    const result = await mirrorTick({ primary: readOnly(primary), secondary, now: () => NOW });
    expect(result).toMatchObject({ runId: "2026-12-04", status: "complete" });
  });

  it("does not take a run that names another day as finished", async () => {
    const primary = new MemoryDriveStore();
    await addRootAndPool(primary);
    await addRun(primary, "2026-12-02");
    await primary.upload(await primary.ensureFolder(await primary.ensureFolder(primary.rootId, "daily"), "2026-12-02"), "manifest.json", Buffer.from(JSON.stringify(makeManifest({ runId: "2026-12-03" }))));
    const secondary = new MemoryDriveStore();

    const result = await mirrorTick({ primary: readOnly(primary), secondary, now: () => NOW });

    expect(result).toEqual({ runId: null, status: "nothing-to-do", copied: 0, remaining: 0 });
  });

  it("writes manifest.json once and last, even when the first vault lists two files of that name", async () => {
    const primary = await buildPrimary();
    const runFolder = (await primary.list((await primary.list(primary.rootId)).find((e) => e.name === "daily")!.id))[0].id;
    const realList = primary.list.bind(primary);
    const duplicating = wrap(primary, {
      list: async (folderId: string) => {
        const entries = await realList(folderId);
        const manifest = entries.find((e) => !e.isFolder && e.name === "manifest.json");
        return folderId === runFolder && manifest ? [...entries, { ...manifest, id: manifest.id }] : entries;
      },
    });
    const secondary = recordUploads(new MemoryDriveStore());

    const result = await mirrorTick({ primary: duplicating, secondary: secondary.store, now: () => NOW });

    expect(result.status).toBe("complete");
    expect(secondary.uploads.filter((n) => n === "manifest.json")).toHaveLength(1);
    expect(secondary.uploads[secondary.uploads.length - 1]).toBe("manifest.json");
  });

  it("does not take a damaged or foreign manifest.json in the second vault as proof the run is mirrored", async () => {
    const primary = await buildPrimary();
    const secondary = new MemoryDriveStore();
    await mirrorTick({ primary: readOnly(primary), secondary, now: () => NOW });
    const dailyFolder = (await secondary.list(secondary.rootId)).find((e) => e.name === "daily")!;
    const runFolder = (await secondary.list(dailyFolder.id)).find((e) => e.name === "2026-12-03")!;
    await secondary.upload(runFolder.id, "manifest.json", Buffer.from("garbage that is not the original"));

    const result = await mirrorTick({ primary: readOnly(primary), secondary, now: () => NOW });

    expect(result).toEqual({ runId: "2026-12-03", status: "complete", copied: 1, remaining: 0 });
    await expectMirrored(primary, secondary);
  });

  it("does not take a manifest.json of the right size but other bytes as proof either", async () => {
    const primary = await buildPrimary();
    const secondary = new MemoryDriveStore();
    await mirrorTick({ primary: readOnly(primary), secondary, now: () => NOW });
    const original = primary.files().find((f) => f.path === "daily/2026-12-03/manifest.json")!;
    const dailyFolder = (await secondary.list(secondary.rootId)).find((e) => e.name === "daily")!;
    const runFolder = (await secondary.list(dailyFolder.id)).find((e) => e.name === "2026-12-03")!;
    await secondary.upload(runFolder.id, "manifest.json", Buffer.alloc(original.bytes.length, 0x20));

    expect((await mirrorTick({ primary: readOnly(primary), secondary, now: () => NOW })).status).toBe("complete");
    await expectMirrored(primary, secondary);
  });
});

describe("mirrorTick: odd run folders", () => {
  it("leaves a run alone when its manifest.json vanishes from the first vault after it was listed", async () => {
    const primary = await buildPrimary();
    const secondary = new MemoryDriveStore();
    await mirrorTick({ primary: readOnly(primary), secondary, now: () => NOW });
    const runFolder = (await primary.list((await primary.list(primary.rootId)).find((e) => e.name === "daily")!.id))[0].id;
    const realList = primary.list.bind(primary);
    let readsOfRun = 0;
    const flaky = wrap(primary, {
      list: async (folderId: string) => {
        const entries = await realList(folderId);
        if (folderId !== runFolder) return entries;
        readsOfRun += 1;
        return readsOfRun === 1 ? entries : entries.filter((e) => e.name !== "manifest.json");
      },
    });

    const result = await mirrorTick({ primary: flaky, secondary, now: () => NOW });

    expect(result).toEqual({ runId: null, status: "nothing-to-do", copied: 0, remaining: 0 });
  });

  it("copies a subfolder that happens to be called manifest.json like any other subfolder", async () => {
    const primary = await buildPrimary();
    const runFolder = (await primary.list((await primary.list(primary.rootId)).find((e) => e.name === "daily")!.id))[0].id;
    const odd = await primary.ensureFolder(runFolder, "manifest.json");
    await primary.upload(odd, "inside.txt", Buffer.from("inside"));
    const secondary = new MemoryDriveStore();

    await mirrorTick({ primary: readOnly(primary), secondary, now: () => NOW });

    expect(secondary.files().map((f) => f.path)).toContain("daily/2026-12-03/manifest.json/inside.txt");
  });
});

describe("mirrorTick: a manifest.json the first vault will not hand over", () => {
  async function refusing(primary: MemoryDriveStore, runId: string, error: Error): Promise<DriveStore> {
    const daily = (await primary.list(primary.rootId)).find((e) => e.name === "daily")!;
    const folder = (await primary.list(daily.id)).find((e) => e.name === runId)!;
    const manifestId = (await primary.list(folder.id)).find((e) => e.name === "manifest.json")!.id;
    const real = primary.download.bind(primary);
    return wrap(primary, {
      download: async (id: string) => {
        if (id === manifestId) throw error;
        return real(id);
      },
    });
  }

  it("does not mirror that run and mirrors the next newest complete one, without failing", async () => {
    const primary = await buildPrimary(["2026-12-02", "2026-12-03"]);
    const view = await refusing(primary, "2026-12-03", Object.assign(new Error("Forbidden"), { code: 403 }));
    const secondary = new MemoryDriveStore();

    const result = await mirrorTick({ primary: readOnly(view), secondary, now: () => NOW });

    expect(result).toMatchObject({ runId: "2026-12-02", status: "complete" });
    expect(secondary.files().some((f) => f.path.startsWith("daily/2026-12-03/"))).toBe(false);
  });

  it("has nothing to do when the only run has such a manifest", async () => {
    const primary = await buildPrimary(["2026-12-03"]);
    const view = await refusing(primary, "2026-12-03", new Error("Forbidden"));
    const secondary = new MemoryDriveStore();
    expect(await mirrorTick({ primary: readOnly(view), secondary, now: () => NOW })).toEqual({ runId: null, status: "nothing-to-do", copied: 0, remaining: 0 });
  });

  it("fails, copying nothing, when the read runs out of time", async () => {
    const primary = await buildPrimary(["2026-12-03"]);
    const timeout = Object.assign(new Error("Google Drive did not start answering in time."), { code: "TimeoutError" });
    const view = await refusing(primary, "2026-12-03", timeout);
    const secondary = new MemoryDriveStore();

    await expect(mirrorTick({ primary: readOnly(view), secondary, now: () => NOW })).rejects.toBe(timeout);

    expect(await secondary.list(secondary.rootId)).toEqual([]);
  });
});
