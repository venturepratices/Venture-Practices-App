import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { gunzipSync } from "node:zlib";

import { afterEach, describe, expect, it, vi } from "vitest";

// The real createDatabaseSnapshot() is used in one test below, with prisma
// answering every findMany with no rows. The Blob SDK is never reached.
vi.mock("@/lib/prisma", () => ({
  prisma: new Proxy({}, { get: () => ({ findMany: async () => [] }) }),
}));
vi.mock("@vercel/blob", () => ({ put: vi.fn(), list: vi.fn(), del: vi.fn() }));

import {
  EncryptionKeyMissingError,
  MAX_BLOB_BYTES,
  DatabaseHalfTooSlowError,
  DuplicateVaultKeyError,
  README_FILE,
  StaleTablePartError,
  VaultKeyMissingError,
  WrongKeyError,
  dataKeyId,
  poolStoredName,
  runBackupTick,
  type BackupTickDeps,
} from "@/lib/drive/backup-run";
import { BlobListError } from "@/lib/drive/blob-source";
import { DriveAccessError, DriveIntegrityError, HINT_CONTRIBUTOR, HINT_SHARED_DRIVE } from "@/lib/drive/errors";
import {
  TamperedError,
  aadBlobIndex,
  aadPart,
  aadPoolFile,
  decryptBuffer,
  encryptBuffer,
  keyIdOf,
  openVaultKey,
  parseVaultKeyFile,
} from "@/lib/drive/crypto";
import { OMITTED_TABLES, gunzipJson, gzipJson, parseManifest, poolFileName, sha256Hex } from "@/lib/drive/format";
import { MemoryDriveStore } from "@/lib/drive/memory-store";
import { isEncryptedPoolName, sealSha } from "@/lib/drive/pool-copy";
import { verifyRun } from "@/lib/drive/restore";
import type { BlobIndexEntry, DriveStore, EncryptionInfo, Manifest } from "@/lib/drive/types";

import { FakeBlobSource, defaultTables, fakeSnapshot, recordUploads, rows } from "./backup-fixtures";

// Every key in this file is made fresh with randomBytes. No real key is read from anywhere.

const DAY1 = new Date("2026-12-03T10:00:00.000Z");
const DAY2 = new Date("2026-12-04T10:00:00.000Z");
const RUN1 = "2026-12-03";
const RUN2 = "2026-12-04";

type SetupOptions = {
  store?: MemoryDriveStore;
  tables?: Record<string, unknown[]>;
  blobs?: FakeBlobSource;
  masterKey?: Buffer | null;
  now?: Date;
};

function setup(opts: SetupOptions = {}) {
  const store = opts.store ?? new MemoryDriveStore();
  const blobs = opts.blobs ?? new FakeBlobSource();
  const clock = { now: opts.now ?? DAY1 };
  const deps: BackupTickDeps = {
    store,
    snapshot: async () => fakeSnapshot(opts.tables ?? defaultTables()),
    blobs,
    commitSha: "abc1234",
    now: () => clock.now,
    masterKey: opts.masterKey ?? null,
  };
  return { store, blobs, deps, clock };
}

function read(store: MemoryDriveStore, path: string): Buffer {
  const file = store.files().find((f) => f.path === path);
  if (!file) throw new Error(`No file at ${path}. Files: ${store.files().map((f) => f.path).join(", ")}`);
  return file.bytes;
}

function paths(store: MemoryDriveStore): string[] {
  return store.files().map((f) => f.path);
}

function manifestOf(store: MemoryDriveStore, runId: string): Manifest {
  return parseManifest(read(store, `daily/${runId}/manifest.json`).toString("utf8"));
}

async function poolEntries(store: MemoryDriveStore, which: "main" | "assets") {
  const blobsFolder = await store.ensureFolder(store.rootId, "blobs");
  return store.list(await store.ensureFolder(blobsFolder, which));
}

function tempLeftovers(): string[] {
  return readdirSync(tmpdir()).filter((name) => name.startsWith("drive-backup-"));
}

afterEach(() => {
  vi.restoreAllMocks();
});

/**
 * Pool files copy two at a time, so this adds sales-files/b.pdf beside the test's a.pdf: opening
 * either takes longer than a 50 ms budget, so a tick copies those two (the smallest) and stops
 * (in progress) before the test's longer zz.pdf.
 */
const COMPANION = "sales-files/b.pdf";
function slowFirstCopy(blobs: FakeBlobSource) {
  blobs.add(COMPANION, "copied on tick one, too");
  blobs.onOpen = async (item, content) => {
    if (item.pathname === "sales-files/a.pdf" || item.pathname === COMPANION) await new Promise((resolve) => setTimeout(resolve, 120));
    return Readable.from([content]);
  };
}

/** One blob, so a tick with no budget stays in progress after its database half. */
function withOneBlobAgain(): FakeBlobSource {
  const blobs = new FakeBlobSource();
  blobs.add("sales-files/a.pdf", "keeps the first tick in progress");
  return blobs;
}

/** A store whose upload of `name` throws; everything else is real. */
function refusingUpload(memory: MemoryDriveStore, name: string): DriveStore {
  return new Proxy(memory, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (prop === "upload") {
        return async (...args: Parameters<MemoryDriveStore["upload"]>) => {
          if (args[1] === name) throw new Error("cannot edit this file");
          return target.upload(...args);
        };
      }
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as DriveStore;
}

/** Adds a second file with the same name next to an existing one (what a lost Drive answer can leave behind). */
function addDuplicate(store: MemoryDriveStore, folderId: string, name: string, bytes: Buffer, appProperties: Record<string, string> = {}): void {
  (store as unknown as { addNode(p: string, n: string, f: boolean, b: Buffer, a: Record<string, string>): unknown }).addNode(folderId, name, false, bytes, appProperties);
}

describe("runBackupTick: a complete plaintext run", () => {
  it("writes the agreed layout, with the manifest last and every count and hash matching the stored bytes", async () => {
    const blobs = new FakeBlobSource();
    const pdf = blobs.add("sales-files/a.pdf", "alpha bytes");
    const png = blobs.add("assets/b.png", "bravo bytes", { store: "assets" });
    const { store, deps } = setup({ blobs });

    const result = await runBackupTick(deps);

    expect(result).toMatchObject({ runId: RUN1, status: "complete", remaining: 0, skipped: [], encrypted: false });
    expect(paths(store)).toEqual(
      [
        "README-HOW-TO-READ-THIS-BACKUP.txt",
        `blobs/assets/${poolFileName(png)}`,
        `blobs/main/${poolFileName(pdf)}`,
        `daily/${RUN1}/blobs-index.json.gz`,
        `daily/${RUN1}/db-index.json`,
        `daily/${RUN1}/manifest.json`,
        `daily/${RUN1}/pool-refs.json`,
        `daily/${RUN1}/tables/clients.part-0001.json.gz`,
        `daily/${RUN1}/tables/teamMembers.part-0001.json.gz`,
      ].sort()
    );

    const manifest = manifestOf(store, RUN1);
    expect(manifest).toMatchObject({
      formatVersion: 1,
      snapshotVersion: 2,
      runId: RUN1,
      status: "complete",
      commitSha: "abc1234",
      encryption: "none",
      startedAt: DAY1.toISOString(),
      completedAt: DAY1.toISOString(),
    });

    const snapshot = defaultTables();
    for (const [table, entry] of Object.entries(manifest.tables)) {
      expect(entry.rows).toBe(snapshot[table].length);
      expect(entry.parts.reduce((sum, p) => sum + p.rows, 0)).toBe(entry.rows);
      for (const part of entry.parts) {
        const stored = read(store, `daily/${RUN1}/tables/${part.file}`);
        expect(part.bytes).toBe(stored.length);
        expect(part.sha256).toBe(sha256Hex(stored));
        expect(part.crypt).toBeUndefined();
        expect(gunzipJson(stored)).toEqual(snapshot[table]);
      }
    }

    const index = manifest.blobs.index;
    expect(index?.file).toBe("blobs-index.json.gz");
    const storedIndex = read(store, `daily/${RUN1}/blobs-index.json.gz`);
    expect(index).toMatchObject({ bytes: storedIndex.length, sha256: sha256Hex(storedIndex) });
    const entries = gunzipJson<BlobIndexEntry[]>(storedIndex);
    expect(entries.map((e) => `${e.store}:${e.pathname}`).sort()).toEqual(["assets:assets/b.png", "main:sales-files/a.pdf"]);
    const pdfEntry = entries.find((e) => e.pathname === "sales-files/a.pdf");
    expect(pdfEntry).toMatchObject({ size: 11, etag: pdf.etag, sha256: sha256Hex("alpha bytes"), driveFileName: poolFileName(pdf) });
    expect(pdfEntry?.crypt).toBeUndefined();
    expect(manifest.blobs).toMatchObject({ count: 2, totalBytes: 22 });
    expect(manifest.totalBytes).toBe(
      Object.values(manifest.tables).flatMap((t) => t.parts).reduce((s, p) => s + p.bytes, 0) + storedIndex.length + 22
    );
  });

  it("leaves sessions and verificationTokens out and lists them as omitted", async () => {
    const { store, deps } = setup();
    await runBackupTick(deps);

    const manifest = manifestOf(store, RUN1);
    expect(Object.keys(manifest.tables).sort()).toEqual(["clients", "teamMembers"]);
    expect(manifest.omittedTables).toEqual([...OMITTED_TABLES]);
    expect(paths(store).some((p) => p.includes("sessions") || p.includes("verificationTokens"))).toBe(false);
  });

  it("backs up exactly the real snapshot's tables minus the omitted ones", async () => {
    const { createDatabaseSnapshot, BACKUP_MODEL_KEYS } = await import("@/lib/backup");
    const snapshot = await createDatabaseSnapshot(DAY1);
    // Snapshot keys are plural and model keys singular, so compare how many there are, then the names.
    expect(Object.keys(snapshot.tables)).toHaveLength(BACKUP_MODEL_KEYS.length);

    const { store, deps } = setup();
    deps.snapshot = async () => snapshot;
    await runBackupTick(deps);

    const manifest = manifestOf(store, RUN1);
    expect(Object.keys(manifest.tables).sort()).toEqual(
      Object.keys(snapshot.tables)
        .filter((key) => !OMITTED_TABLES.includes(key))
        .sort()
    );
    expect(Object.keys(manifest.tables)).toHaveLength(BACKUP_MODEL_KEYS.length - OMITTED_TABLES.length);
    for (const entry of Object.values(manifest.tables)) expect(entry.parts).toHaveLength(1);
  });

  it("splits a 45,000 row table into 3 parts of 20,000, 20,000 and 5,000", async () => {
    const { store, deps } = setup({ tables: { tasks: rows(45000, "task") } });
    await runBackupTick(deps);

    const entry = manifestOf(store, RUN1).tables.tasks;
    expect(entry.rows).toBe(45000);
    expect(entry.parts.map((p) => [p.file, p.rows])).toEqual([
      ["tasks.part-0001.json.gz", 20000],
      ["tasks.part-0002.json.gz", 20000],
      ["tasks.part-0003.json.gz", 5000],
    ]);
    const restored = entry.parts.flatMap((p) => gunzipJson<unknown[]>(read(store, `daily/${RUN1}/tables/${p.file}`)));
    expect(restored).toEqual(rows(45000, "task"));
  });

  it("writes pool-refs.json as a plain JSON array of store/fileName for every pool file the run uses", async () => {
    const blobs = new FakeBlobSource();
    const pdf = blobs.add("sales-files/a.pdf", "alpha");
    const png = blobs.add("assets/b.png", "bravo", { store: "assets" });
    const { store, deps } = setup({ blobs });
    await runBackupTick(deps);

    const refs: unknown = JSON.parse(read(store, `daily/${RUN1}/pool-refs.json`).toString("utf8"));
    expect(refs).toEqual([`assets/${poolFileName(png)}`, `main/${poolFileName(pdf)}`]);
  });

  it("stores the plaintext hash, the full etag and nothing secret in each pool file's properties", async () => {
    const blobs = new FakeBlobSource();
    const pdf = blobs.add("sales-files/a.pdf", "alpha bytes");
    const { store, deps } = setup({ blobs });
    await runBackupTick(deps);

    const [file] = await poolEntries(store, "main");
    expect(file.name).toBe(poolFileName(pdf));
    expect(file.appProperties).toEqual({ sha256: sha256Hex("alpha bytes"), etag: pdf.etag, md5: file.md5 });
  });

  it("uploads README-HOW-TO-READ-THIS-BACKUP.txt once, in plain English, pointing at the runbook", async () => {
    const memory = new MemoryDriveStore();
    const { store: recorded, names } = recordUploads(memory);
    const { deps, clock } = setup({ store: memory });
    deps.store = recorded;
    await runBackupTick(deps);
    clock.now = DAY2;
    await runBackupTick(deps);

    expect(names.filter((n) => n === README_FILE)).toHaveLength(1);
    const text = read(memory, "README-HOW-TO-READ-THIS-BACKUP.txt").toString("utf8");
    expect(text).toContain("BACKUP_ENCRYPTION_KEY");
    expect(text).toContain("docs/backup-restore-runbook.md");
    expect(text).toContain(".json.gz");
    expect(text).toMatch(/manifest\.json/);
    const dashes = [0x2013, 0x2014].map((code) => String.fromCharCode(code));
    for (const dash of dashes) expect(text).not.toContain(dash);
  });
});

describe("runBackupTick: resuming and failing", () => {
  it("with no time budget returns in-progress, and a second call finishes without uploading any file twice", async () => {
    const blobs = new FakeBlobSource();
    for (const name of ["a", "b", "c"]) blobs.add(`sales-files/${name}.pdf`, `content ${name}`);
    const memory = new MemoryDriveStore();
    const { store: recorded, names } = recordUploads(memory);
    const { deps } = setup({ store: memory, blobs });
    deps.store = recorded;

    const first = await runBackupTick(deps, { budgetMs: 0 });
    expect(first).toMatchObject({ runId: RUN1, status: "in-progress", remaining: 3, skipped: [] });
    expect(first.uploaded).toBeGreaterThan(0);
    expect(paths(memory)).not.toContain(`daily/${RUN1}/manifest.json`);
    expect(blobs.opened.size).toBe(0);

    const second = await runBackupTick(deps);
    expect(second).toMatchObject({ status: "complete", remaining: 0 });
    expect(second.uploaded).toBe(names.length - first.uploaded);
    expect(new Set(names).size).toBe(names.length);
    expect([...blobs.opened.values()]).toEqual([1, 1, 1]);
    expect(manifestOf(memory, RUN1).blobs.count).toBe(3);
  });

  it("keeps startedAt from the first tick and takes completedAt from the tick that finishes", async () => {
    const blobs = new FakeBlobSource();
    blobs.add("sales-files/a.pdf", "alpha");
    const { store, deps, clock } = setup({ blobs });

    await runBackupTick(deps, { budgetMs: 0 });
    clock.now = new Date("2026-12-03T10:20:00.000Z");
    await runBackupTick(deps);

    expect(manifestOf(store, RUN1)).toMatchObject({ startedAt: DAY1.toISOString(), completedAt: "2026-12-03T10:20:00.000Z" });
  });

  it("a store failure while uploading a table part aborts the tick with no manifest, and the next tick completes", async () => {
    const { store, deps } = setup();
    // Upload 1 is the README, 2 the teamMembers part, 3 the clients part.
    store.failNth("upload", 3, new Error("network went away"));

    await expect(runBackupTick(deps)).rejects.toThrow("network went away");
    expect(paths(store)).not.toContain(`daily/${RUN1}/manifest.json`);
    expect(paths(store)).not.toContain(`daily/${RUN1}/db-index.json`);

    const result = await runBackupTick(deps);
    expect(result.status).toBe("complete");
    expect(new Set(paths(store)).size).toBe(paths(store).length);
    expect(manifestOf(store, RUN1).tables.clients.rows).toBe(3);
  });

  it("two ticks on the same date leave one run folder and one copy of each file", async () => {
    const blobs = new FakeBlobSource();
    blobs.add("sales-files/a.pdf", "alpha");
    const { store, deps } = setup({ blobs });

    await runBackupTick(deps);
    const filesAfterFirst = store.files().map((f) => `${f.path}:${f.md5}`);
    const second = await runBackupTick(deps);

    expect(second).toMatchObject({ runId: RUN1, status: "complete", uploaded: 0, remaining: 0, encrypted: false });
    const daily = (await store.list(store.rootId)).find((e) => e.name === "daily");
    expect((await store.list(daily!.id)).map((e) => e.name)).toEqual([RUN1]);
    expect(store.files().map((f) => `${f.path}:${f.md5}`)).toEqual(filesAfterFirst);
  });

  it("a failed pool upload is tried again, and a second try that works leaves nothing skipped", async () => {
    const blobs = new FakeBlobSource();
    blobs.add("sales-files/a.pdf", "alpha");
    const { store, deps } = setup({ blobs });
    // README 1, two parts 2 and 3, db-index 4, then the pool file.
    store.failNth("upload", 5, new Error("brief Drive hiccup"));

    const result = await runBackupTick(deps);

    expect(result).toMatchObject({ status: "complete", skipped: [] });
    expect(blobs.opened.get("sales-files/a.pdf")).toBe(2);
    expect(manifestOf(store, RUN1).blobs.count).toBe(1);
  });

  it("an open() that always throws gives a partial run with that pathname skipped and a restorable database", async () => {
    const blobs = new FakeBlobSource();
    blobs.add("sales-files/bad.pdf", "never readable");
    blobs.onOpen = () => {
      throw new Error("blob store exploded: secret-looking detail");
    };
    const { store, deps } = setup({ blobs });

    const result = await runBackupTick(deps);

    expect(result.status).toBe("partial");
    expect(result.skipped).toHaveLength(1);
    expect(result.skipped[0].pathname).toBe("sales-files/bad.pdf");
    expect(result.skipped[0].reason).toMatch(/could not be read/);
    expect(result.skipped[0].reason).not.toContain("secret-looking detail");
    expect(blobs.opened.get("sales-files/bad.pdf")).toBe(2);

    const manifest = manifestOf(store, RUN1);
    expect(manifest.status).toBe("partial");
    expect(manifest.blobs.skipped).toEqual(result.skipped);
    expect(manifest.blobs.count).toBe(0);
    const part = manifest.tables.teamMembers.parts[0];
    expect(gunzipJson(read(store, `daily/${RUN1}/tables/${part.file}`))).toEqual(defaultTables().teamMembers);
    expect(paths(store).some((p) => p.startsWith("blobs/"))).toBe(false);
  });

  it("skips only the file that cannot be read and still copies the others", async () => {
    const blobs = new FakeBlobSource();
    blobs.add("sales-files/bad.pdf", "never readable");
    const good = blobs.add("sales-files/good.pdf", "fine bytes");
    blobs.onOpen = (item, content) => {
      if (item.pathname.endsWith("bad.pdf")) throw new Error("nope");
      return Readable.from([content]);
    };
    const { store, deps } = setup({ blobs });

    const result = await runBackupTick(deps);

    expect(result.status).toBe("partial");
    expect(result.skipped.map((s) => s.pathname)).toEqual(["sales-files/bad.pdf"]);
    const entries = gunzipJson<BlobIndexEntry[]>(read(store, `daily/${RUN1}/blobs-index.json.gz`));
    expect(entries.map((e) => e.pathname)).toEqual(["sales-files/good.pdf"]);
    expect(paths(store)).toContain(`blobs/main/${poolFileName(good)}`);
  });

  it("skips a file over the 200 MB limit (a 600 MB one, and a 201 MB one) without ever opening it", async () => {
    const blobs = new FakeBlobSource();
    blobs.add("videos/huge.mov", "tiny stand-in", { size: 600 * 1024 * 1024 });
    blobs.add("videos/big.mov", "tiny stand-in too", { size: 201 * 1024 * 1024 });
    const { deps } = setup({ blobs });

    const result = await runBackupTick(deps);

    expect(MAX_BLOB_BYTES).toBe(200 * 1024 * 1024);
    expect(result.status).toBe("partial");
    expect(result.skipped).toEqual([
      { pathname: "videos/huge.mov", reason: expect.stringMatching(/200 MB limit \(600 MB\)/) },
      { pathname: "videos/big.mov", reason: expect.stringMatching(/200 MB limit \(201 MB\)/) },
    ]);
    expect(blobs.opened.size).toBe(0);
  });

  it("skips a file with no usable etag instead of aborting the run", async () => {
    const blobs = new FakeBlobSource();
    blobs.add("odd/no-etag.txt", "x", { etag: '"--"' });
    blobs.add("fine/ok.txt", "y");
    const { store, deps } = setup({ blobs });

    const result = await runBackupTick(deps);

    expect(result.status).toBe("partial");
    expect(result.skipped.map((s) => [s.pathname, /etag/.test(s.reason)])).toEqual([["odd/no-etag.txt", true]]);
    expect(blobs.opened.has("odd/no-etag.txt")).toBe(false);
    expect(manifestOf(store, RUN1).blobs.count).toBe(1);
  });

  it("a file whose size changes while it is copied is skipped, and nothing half-copied reaches Drive", async () => {
    const blobs = new FakeBlobSource();
    blobs.add("sales-files/grew.bin", "12345", { size: 10 });
    const { store, deps } = setup({ blobs });

    const result = await runBackupTick(deps);

    expect(result.status).toBe("partial");
    expect(result.skipped[0]).toMatchObject({ pathname: "sales-files/grew.bin", reason: expect.stringMatching(/changed/) });
    expect(paths(store).some((p) => p.startsWith("blobs/"))).toBe(false);
  });

  it("a read that breaks half way is skipped and nothing half-copied reaches Drive", async () => {
    const blobs = new FakeBlobSource();
    blobs.add("sales-files/cut.bin", "0123456789");
    blobs.onOpen = () =>
      new Readable({
        read() {
          this.push(Buffer.from("0123"));
          this.destroy(new Error("connection reset"));
        },
      });
    const { store, deps } = setup({ blobs });

    const result = await runBackupTick(deps);

    expect(result.skipped.map((s) => s.pathname)).toEqual(["sales-files/cut.bin"]);
    expect(paths(store).some((p) => p.startsWith("blobs/"))).toBe(false);
  });

  it("finishes as partial at once when the tick ran out of time and every file it tried failed", async () => {
    // An injected clock: each failed read "takes" 300 ms of it, no real waiting, so the outcome does not depend on the machine.
    let clock = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    const blobs = new FakeBlobSource();
    for (const name of ["a", "b", "c"]) blobs.add(`sales-files/${name}.pdf`, `content ${name}`);
    blobs.onOpen = async () => {
      clock += 300;
      throw new Error("slow failure");
    };
    const { store, deps } = setup({ blobs });

    const result = await runBackupTick(deps, { budgetMs: 500, graceMs: 100_000, startedAt: clock });

    // Two files are tried at once, each fails twice (1,200 ms of clock); the budget is gone, so the third is never tried.
    expect(result.status).toBe("partial");
    expect(result.skipped.map((s) => s.pathname).sort()).toEqual(["sales-files/a.pdf", "sales-files/b.pdf", "sales-files/c.pdf"]);
    expect(result.skipped.filter((s) => /^not copied/.test(s.reason)).map((s) => s.pathname)).toEqual(["sales-files/c.pdf"]);
    expect(paths(store)).toContain(`daily/${RUN1}/manifest.json`);
    expect(manifestOf(store, RUN1).status).toBe("partial");
  });

  it("gives up on a file that is too slow to copy, so one huge file cannot stop the run", async () => {
    const blobs = new FakeBlobSource();
    blobs.add("videos/slow.mov", "whatever");
    blobs.onOpen = () => new Readable({ read() {} });
    const { store, deps } = setup({ blobs });

    const result = await runBackupTick(deps, { budgetMs: 100, graceMs: 100 });

    expect(result.status).toBe("partial");
    expect(result.skipped).toEqual([{ pathname: "videos/slow.mov", reason: expect.stringMatching(/too long/) }]);
    expect(blobs.opened.get("videos/slow.mov")).toBe(1);
    expect(paths(store)).toContain(`daily/${RUN1}/manifest.json`);
  });

  it("removes its temporary files, after a good run and after a failed copy", async () => {
    const before = tempLeftovers();
    const blobs = new FakeBlobSource();
    blobs.add("sales-files/ok.pdf", "good");
    blobs.add("sales-files/bad.pdf", "bad");
    blobs.onOpen = (item, content) => {
      if (item.pathname.endsWith("bad.pdf")) return new Readable({ read() { this.destroy(new Error("reset")); } });
      return Readable.from([content]);
    };
    const { deps } = setup({ blobs });

    await runBackupTick(deps);

    expect(tempLeftovers()).toEqual(before);
  });

  it("shares the pool between days: a second day uploads only files that are new or changed", async () => {
    const blobs = new FakeBlobSource();
    blobs.add("sales-files/same.pdf", "unchanged bytes");
    blobs.add("sales-files/edited.pdf", "version one");
    const memory = new MemoryDriveStore();
    const { store: recorded, names } = recordUploads(memory);
    const { deps, clock } = setup({ store: memory, blobs });
    deps.store = recorded;

    await runBackupTick(deps);
    const day1Names = names.length;
    const sameBefore = (await poolEntries(memory, "main")).find((e) => e.name.startsWith("sales-files__same.pdf"));

    blobs.replace("sales-files/edited.pdf", "version two", '"etag-edited-v2-new"');
    clock.now = DAY2;
    const second = await runBackupTick(deps);

    expect(second.status).toBe("complete");
    const poolUploadsDay2 = names.slice(day1Names).filter((n) => n.startsWith("sales-files__"));
    expect(poolUploadsDay2).toHaveLength(1);
    expect(poolUploadsDay2[0]).toContain("edited.pdf");
    expect((await poolEntries(memory, "main")).map((e) => e.name)).toHaveLength(3);

    const entries = gunzipJson<BlobIndexEntry[]>(read(memory, `daily/${RUN2}/blobs-index.json.gz`));
    const sameNow = entries.find((e) => e.pathname === "sales-files/same.pdf");
    expect(sameNow?.driveFileId).toBe(sameBefore?.id);
    expect(blobs.opened.get("sales-files/same.pdf")).toBe(1);
    const refs: string[] = JSON.parse(read(memory, `daily/${RUN2}/pool-refs.json`).toString("utf8"));
    expect(refs).toHaveLength(2);
    expect(refs).toContain(`main/${sameBefore?.name}`);
  });

  it("never overwrites a pool file: a changed etag that gets the same name goes to a name made from the full etag", async () => {
    const blobs = new FakeBlobSource();
    blobs.add("sales-files/a.pdf", "version one!!", { etag: '"abcdef12-first"' });
    const { store, deps, clock } = setup({ blobs });
    await runBackupTick(deps);
    const [before] = await poolEntries(store, "main");

    blobs.replace("sales-files/a.pdf", "version two!!", '"abcdef12-second"');
    clock.now = DAY2;
    await runBackupTick(deps);

    const newName = `${before.name}.e${sha256Hex('"abcdef12-second"').slice(0, 16)}`;
    const after = await poolEntries(store, "main");
    expect(after.map((e) => e.name).sort()).toEqual([before.name, newName].sort());
    // The old file is untouched and the older run's index still points at it.
    expect(read(store, `blobs/main/${before.name}`).toString("utf8")).toBe("version one!!");
    expect(after.find((e) => e.name === before.name)?.appProperties.etag).toBe('"abcdef12-first"');
    const day1 = gunzipJson<BlobIndexEntry[]>(read(store, `daily/${RUN1}/blobs-index.json.gz`));
    expect(day1[0]).toMatchObject({ driveFileName: before.name, driveFileId: before.id, sha256: sha256Hex("version one!!") });
    expect(JSON.parse(read(store, `daily/${RUN1}/pool-refs.json`).toString("utf8"))).toEqual([`main/${before.name}`]);
    // The new run uses the new file.
    expect(read(store, `blobs/main/${newName}`).toString("utf8")).toBe("version two!!");
    const day2 = gunzipJson<BlobIndexEntry[]>(read(store, `daily/${RUN2}/blobs-index.json.gz`));
    expect(day2[0]).toMatchObject({ driveFileName: newName, sha256: sha256Hex("version two!!"), etag: '"abcdef12-second"' });
    expect(JSON.parse(read(store, `daily/${RUN2}/pool-refs.json`).toString("utf8"))).toEqual([`main/${newName}`]);
  });

  it("never overwrites a same-name, same-etag pool file that fails the currency check: the new run uses a new name", async () => {
    const blobs = new FakeBlobSource();
    const item = blobs.add("sales-files/a.pdf", "the real bytes", { etag: '"abcdef12-first"' });
    const { store, deps, clock } = setup({ blobs });
    await runBackupTick(deps);
    // Damage the pool file in place, keeping its properties (same name, same etag): it is now short.
    const folder = await store.ensureFolder(await store.ensureFolder(store.rootId, "blobs"), "main");
    const [before] = await poolEntries(store, "main");
    await store.upload(folder, before.name, Buffer.from("short"), { appProperties: before.appProperties });
    const damaged = (await poolEntries(store, "main")).find((e) => e.name === before.name)!;

    clock.now = DAY2;
    const second = await runBackupTick(deps);

    expect(second.status).toBe("complete");
    const newName = `${poolFileName(item)}.e${sha256Hex(item.etag).slice(0, 16)}`;
    const after = await poolEntries(store, "main");
    expect(after.map((e) => e.name).sort()).toEqual([before.name, newName].sort());
    // The old file is exactly as it was, and the older run's reference still resolves to it.
    const old = after.find((e) => e.name === before.name)!;
    expect(old.id).toBe(damaged.id);
    expect(read(store, `blobs/main/${before.name}`).toString("utf8")).toBe("short");
    const day1 = gunzipJson<BlobIndexEntry[]>(read(store, `daily/${RUN1}/blobs-index.json.gz`));
    expect(day1[0]).toMatchObject({ driveFileName: before.name, driveFileId: old.id });
    // The new run references the fresh copy, which restores correctly.
    const day2 = gunzipJson<BlobIndexEntry[]>(read(store, `daily/${RUN2}/blobs-index.json.gz`));
    expect(day2[0]).toMatchObject({ driveFileName: newName, sha256: sha256Hex("the real bytes") });
    expect(read(store, `blobs/main/${newName}`).toString("utf8")).toBe("the real bytes");
    expect(JSON.parse(read(store, `daily/${RUN2}/pool-refs.json`).toString("utf8"))).toEqual([`main/${newName}`]);
    const report = await verifyRun(store, RUN2, { masterKey: null, sampleBlobs: 10 });
    expect(report.problems).toEqual([]);
  });

  it("moves on to a further name when the disambiguated one is also a damaged copy, and overwrites neither", async () => {
    const blobs = new FakeBlobSource();
    const item = blobs.add("sales-files/a.pdf", "the real bytes", { etag: '"abcdef12-first"' });
    const { store, deps } = setup({ blobs });
    const folder = await store.ensureFolder(await store.ensureFolder(store.rootId, "blobs"), "main");
    const props = { sha256: sha256Hex("the real bytes"), etag: item.etag };
    const first = poolFileName(item);
    const second = `${first}.e${sha256Hex(item.etag).slice(0, 16)}`;
    await store.upload(folder, first, Buffer.from("bad one"), { appProperties: props });
    await store.upload(folder, second, Buffer.from("bad two"), { appProperties: props });

    const result = await runBackupTick(deps);

    expect(result.status).toBe("complete");
    expect(read(store, `blobs/main/${first}`).toString("utf8")).toBe("bad one");
    expect(read(store, `blobs/main/${second}`).toString("utf8")).toBe("bad two");
    const [entry] = gunzipJson<BlobIndexEntry[]>(read(store, `daily/${RUN1}/blobs-index.json.gz`));
    expect([first, second]).not.toContain(entry.driveFileName);
    expect(entry.driveFileName).toMatch(/\.e[0-9a-f]{16}$/);
    expect(read(store, `blobs/main/${entry.driveFileName}`).toString("utf8")).toBe("the real bytes");
  });

  it.each([
    ["plaintext", null],
    ["locked", randomBytes(32)],
  ])("does not trust a %s pool file whose stored checksum is not the one recorded when it was copied (same size)", async (_label, masterKey) => {
    const blobs = new FakeBlobSource();
    blobs.add("sales-files/a.pdf", "the real bytes");
    const { store, deps, clock } = setup({ blobs, masterKey });
    await runBackupTick(deps);
    const folder = await store.ensureFolder(await store.ensureFolder(store.rootId, "blobs"), "main");
    const [before] = await poolEntries(store, "main");
    expect(before.appProperties.md5).toBe(before.md5);
    // Same size, same properties, different bytes: what a flipped byte on the way in looks like.
    const flipped = Buffer.from(read(store, `blobs/main/${before.name}`));
    flipped[0] ^= 0xff;
    await store.upload(folder, before.name, flipped, { appProperties: before.appProperties });

    clock.now = DAY2;
    await runBackupTick(deps);

    expect(blobs.opened.get("sales-files/a.pdf")).toBe(2);
    const day2 = gunzipJson<BlobIndexEntry[]>(
      masterKey ? decryptBuffer(openVaultKey(masterKey, manifestOf(store, RUN2).encryption as EncryptionInfo), read(store, `daily/${RUN2}/blobs-index.json.gz`), manifestOf(store, RUN2).blobs.index!.crypt!, aadBlobIndex(RUN2)) : read(store, `daily/${RUN2}/blobs-index.json.gz`)
    );
    expect(day2[0].driveFileName).not.toBe(before.name);
    expect(read(store, `blobs/main/${before.name}`).equals(flipped)).toBe(true);
    expect((await verifyRun(store, RUN2, { masterKey, sampleBlobs: 10 })).problems).toEqual([]);
  });

  it("skips the file (partial run) rather than overwrite when every name it may use holds a damaged copy", async () => {
    const blobs = new FakeBlobSource();
    const item = blobs.add("sales-files/a.pdf", "the real bytes", { etag: '"abcdef12-first"' });
    const { store, deps } = setup({ blobs });
    const folder = await store.ensureFolder(await store.ensureFolder(store.rootId, "blobs"), "main");
    const props = { sha256: sha256Hex("the real bytes"), etag: item.etag };
    const first = poolFileName(item);
    const names = [first, `${first}.e${sha256Hex(item.etag).slice(0, 16)}`, ...[3, 4].map((n) => `${first}.e${sha256Hex(`${item.etag}#${n}`).slice(0, 16)}`)];
    for (const name of names) await store.upload(folder, name, Buffer.from(`bad ${name}`), { appProperties: props });
    const before = store.files().map((f) => `${f.path}:${f.md5}`);

    const result = await runBackupTick(deps);

    expect(result.status).toBe("partial");
    expect(result.skipped).toEqual([{ pathname: "sales-files/a.pdf", reason: expect.stringMatching(/never overwritten/) }]);
    for (const line of before) expect(store.files().map((f) => `${f.path}:${f.md5}`)).toContain(line);
    expect(blobs.opened.get("sales-files/a.pdf")).toBeUndefined();
  });

  it("does not touch a file it did not write, even one sitting at the name a blob would get", async () => {
    const blobs = new FakeBlobSource();
    const item = blobs.add("sales-files/a.pdf", "our bytes");
    const { store, deps } = setup({ blobs });
    const blobsFolder = await store.ensureFolder(store.rootId, "blobs");
    await store.upload(await store.ensureFolder(blobsFolder, "main"), poolFileName(item), Buffer.from("someone else's file"));

    await runBackupTick(deps);

    expect(read(store, `blobs/main/${poolFileName(item)}`).toString("utf8")).toBe("someone else's file");
    const [entry] = gunzipJson<BlobIndexEntry[]>(read(store, `daily/${RUN1}/blobs-index.json.gz`));
    expect(entry.driveFileName).toBe(`${poolFileName(item)}.e${sha256Hex(item.etag).slice(0, 16)}`);
    expect(read(store, `blobs/main/${entry.driveFileName}`).toString("utf8")).toBe("our bytes");
  });

  it("stores a very long etag as its hash and still recognises the file the next day", async () => {
    const blobs = new FakeBlobSource();
    const longEtag = `"${"a1b2c3d4".repeat(40)}"`;
    blobs.add("sales-files/long.pdf", "payload", { etag: longEtag });
    const { store, deps, clock } = setup({ blobs });

    await runBackupTick(deps);
    const [file] = await poolEntries(store, "main");
    expect(file.appProperties.etag).toBe(sha256Hex(longEtag));
    for (const [key, value] of Object.entries(file.appProperties)) expect(Buffer.byteLength(key) + Buffer.byteLength(value)).toBeLessThan(124);

    clock.now = DAY2;
    await runBackupTick(deps);
    expect(blobs.opened.get("sales-files/long.pdf")).toBe(1);
  });
});

/** A store whose upload of any pool file (name starting "sales-files__") is replaced by `poolUpload`; everything else is real. */
function withPoolUpload(memory: MemoryDriveStore, poolUpload: () => Promise<never>): DriveStore {
  return new Proxy(memory, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (prop === "upload") {
        return (folderId: string, name: string, ...rest: unknown[]) =>
          name.startsWith("sales-files__") ? poolUpload() : (value as (...args: unknown[]) => unknown).call(target, folderId, name, ...rest);
      }
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as DriveStore;
}

describe("runBackupTick: Drive refusing the writes", () => {
  const google = (reason: string) => Object.assign(new Error("raw google error"), { code: 403, errors: [{ reason }] });

  it("turns a raw storageQuotaExceeded into the shared DriveAccessError with the Shared Drive hint, before anything is saved", async () => {
    const { store, deps } = setup();
    store.failNth("upload", 1, google("storageQuotaExceeded"));

    const error = await runBackupTick(deps).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(DriveAccessError);
    expect((error as DriveAccessError).hint).toBe(HINT_SHARED_DRIVE);
    expect(paths(store)).toEqual([]);
  });

  it.each(["forbidden", "insufficientFilePermissions"])("turns a raw %s into a DriveAccessError with the Contributor hint", async (reason) => {
    const { store, deps } = setup();
    store.failNth("upload", 1, google(reason));
    const error = await runBackupTick(deps).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DriveAccessError);
    expect((error as DriveAccessError).hint).toBe(HINT_CONTRIBUTOR);
  });

  it.each(["dailyLimitExceeded", "sharingRateLimitExceeded", "userRateLimitExceeded"])("gives %s no Shared Drive advice: it stays the ordinary error", async (reason) => {
    const { store, deps } = setup();
    const raw = google(reason);
    store.failNth("upload", 1, raw);
    const error = await runBackupTick(deps).catch((e: unknown) => e);
    expect(error).toBe(raw);
    expect(error).not.toBeInstanceOf(DriveAccessError);
  });

  it("passes a DriveAccessError thrown by the store through unchanged", async () => {
    const { store, deps } = setup();
    const thrown = new DriveAccessError("Google Drive says this account is not allowed to do that.", HINT_CONTRIBUTOR);
    store.failNth("upload", 2, thrown);
    await expect(runBackupTick(deps)).rejects.toBe(thrown);
  });

  it("stops the whole tick when the store refuses a pool upload with a DriveAccessError: no second try, no skip, no manifest", async () => {
    const blobs = new FakeBlobSource();
    blobs.add("sales-files/a.pdf", "alpha");
    blobs.add("sales-files/b.pdf", "bravo");
    blobs.add("sales-files/c.pdf", "charlie, the longest one");
    const memory = new MemoryDriveStore();
    const thrown = new DriveAccessError("Google Drive would not store the file.", HINT_SHARED_DRIVE);
    const { deps } = setup({ store: memory, blobs });
    deps.store = withPoolUpload(memory, () => Promise.reject(thrown));

    await expect(runBackupTick(deps)).rejects.toBe(thrown);

    // Two copies run at once, so both may have started; neither is tried a second time, and no new one starts.
    expect(blobs.opened.size).toBeLessThanOrEqual(2);
    expect(blobs.opened.has("sales-files/c.pdf")).toBe(false);
    expect([...blobs.opened.values()].every((n) => n === 1)).toBe(true);
    expect(paths(memory)).not.toContain(`daily/${RUN1}/manifest.json`);
  });

  it("stops the whole tick on a raw forbidden 403 in a pool upload instead of skipping every file", async () => {
    const blobs = new FakeBlobSource();
    blobs.add("sales-files/a.pdf", "alpha");
    blobs.add("sales-files/b.pdf", "bravo");
    const { store, deps } = setup({ blobs });
    store.failNth("upload", 5, google("forbidden"));

    const error = await runBackupTick(deps).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(DriveAccessError);
    expect((error as DriveAccessError).hint).toBe(HINT_CONTRIBUTOR);
    expect(paths(store)).not.toContain(`daily/${RUN1}/manifest.json`);
  });

  it("tries a pool upload again after a rate limit and then succeeds with nothing skipped", async () => {
    const blobs = new FakeBlobSource();
    blobs.add("sales-files/a.pdf", "alpha");
    const { store, deps } = setup({ blobs });
    store.failNth("upload", 5, google("sharingRateLimitExceeded"));

    const result = await runBackupTick(deps);

    expect(result).toMatchObject({ status: "complete", skipped: [] });
    expect(blobs.opened.get("sales-files/a.pdf")).toBe(2);
  });

  it("refuses a file Drive says it stored with a different checksum, with the shared DriveIntegrityError", async () => {
    const memory = new MemoryDriveStore();
    const lying = new Proxy(memory, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target);
        if (prop === "upload") {
          return async (...args: Parameters<MemoryDriveStore["upload"]>) => ({ ...(await target.upload(...args)), md5: "0".repeat(32) });
        }
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const { deps } = setup({ store: memory });
    deps.store = lying;

    const error = await runBackupTick(deps).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(DriveIntegrityError);
    expect((error as Error).message).toMatch(/incorrectly/);
  });
});

describe("runBackupTick: encryption", () => {
  it("locks every part, the blob index and every pool file, and each opens again with its own AAD", async () => {
    const masterKey = randomBytes(32);
    const blobs = new FakeBlobSource();
    const pdf = blobs.add("sales-files/a.pdf", "top secret pdf contents");
    const png = blobs.add("assets/b.png", "top secret picture", { store: "assets" });
    const { store, deps } = setup({ blobs, masterKey });

    const result = await runBackupTick(deps);
    expect(result).toMatchObject({ status: "complete", encrypted: true });

    const manifest = manifestOf(store, RUN1);
    const encryption = manifest.encryption as EncryptionInfo;
    expect(encryption).toMatchObject({ alg: "aes-256-gcm", keyId: keyIdOf(masterKey) });
    expect(parseVaultKeyFile(read(store, "vault-key.json").toString("utf8")).encryption).toEqual(encryption);
    const dataKey = openVaultKey(masterKey, encryption);

    const snapshot = defaultTables();
    for (const [table, entry] of Object.entries(manifest.tables)) {
      for (const part of entry.parts) {
        const stored = read(store, `daily/${RUN1}/tables/${part.file}`);
        expect(part.crypt).toBeDefined();
        expect(part.bytes).toBe(stored.length);
        expect(part.sha256).toBe(sha256Hex(stored));
        expect(stored.equals(gzipJson(snapshot[table]))).toBe(false);
        const opened = decryptBuffer(dataKey, stored, part.crypt!, aadPart(RUN1, part.file));
        expect(gunzipJson(opened)).toEqual(snapshot[table]);
      }
    }

    const storedIndex = read(store, `daily/${RUN1}/blobs-index.json.gz`);
    expect(manifest.blobs.index?.crypt).toBeDefined();
    expect(manifest.blobs.index?.sha256).toBe(sha256Hex(storedIndex));
    expect(() => gunzipJson(storedIndex)).toThrow();
    const entries = gunzipJson<BlobIndexEntry[]>(decryptBuffer(dataKey, storedIndex, manifest.blobs.index!.crypt!, aadBlobIndex(RUN1)));
    expect(entries).toHaveLength(2);

    for (const [item, content] of [
      [pdf, "top secret pdf contents"],
      [png, "top secret picture"],
    ] as const) {
      const name = poolStoredName(item, dataKey);
      expect(name).toMatch(new RegExp(`^[0-9a-f]{32}\\.${dataKeyId(dataKey)}\\.enc$`));
      const stored = read(store, `blobs/${item.store}/${name}`);
      const entry = entries.find((e) => e.pathname === item.pathname)!;
      expect(entry.driveFileName).toBe(name);
      expect(stored.toString("utf8")).not.toBe(content);
      expect(stored.length).toBe(content.length);
      expect(entry.crypt).toBeDefined();
      expect(entry.sha256).toBe(sha256Hex(content));
      expect(decryptBuffer(dataKey, stored, entry.crypt!, aadPoolFile(item.store, name)).toString("utf8")).toBe(content);
    }
  });

  it("keeps the nonce, tag and keyed (not plaintext) fingerprints in a locked pool file's properties, each short enough for Drive", async () => {
    const masterKey = randomBytes(32);
    const blobs = new FakeBlobSource();
    const pdf = blobs.add("sales-files/a.pdf", "payload bytes");
    const { store, deps } = setup({ blobs, masterKey });
    await runBackupTick(deps);

    const [file] = await poolEntries(store, "main");
    const dataKey = openVaultKey(masterKey, manifestOf(store, RUN1).encryption as EncryptionInfo);
    expect(file.name).toBe(poolStoredName(pdf, dataKey));
    expect(file.name.endsWith(".enc")).toBe(true);
    expect(Object.keys(file.appProperties).sort()).toEqual(["etag", "md5", "nonce", "sha256", "sha256Box", "tag"]);
    expect(file.appProperties.md5).toBe(file.md5);
    // No plaintext fingerprint: neither the plaintext sha256 nor the Vercel etag (nor its hash) appears in any property.
    const plainSha = sha256Hex("payload bytes");
    const rawEtag = pdf.etag.replace(/"/g, "");
    for (const value of Object.values(file.appProperties)) {
      expect(value).not.toContain(plainSha);
      expect(value).not.toContain(rawEtag);
      expect(value).not.toContain(sha256Hex(pdf.etag));
    }
    expect(file.appProperties.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(file.appProperties.etag).toMatch(/^[0-9a-f]{64}$/);
    for (const [key, value] of Object.entries(file.appProperties)) expect(Buffer.byteLength(key) + Buffer.byteLength(value)).toBeLessThan(124);
    // The true plaintext sha256 lives in the locked blob index.
    const manifest = manifestOf(store, RUN1);
    const index = gunzipJson<BlobIndexEntry[]>(decryptBuffer(dataKey, read(store, `daily/${RUN1}/blobs-index.json.gz`), manifest.blobs.index!.crypt!, aadBlobIndex(RUN1)));
    expect(index[0].sha256).toBe(plainSha);
  });

  it("gives the same file different property values in vaults with different keys (no cross-vault test)", async () => {
    const values = [];
    for (let i = 0; i < 2; i++) {
      const blobs = new FakeBlobSource();
      blobs.add("sales-files/a.pdf", "payload bytes");
      const { store, deps } = setup({ blobs, masterKey: randomBytes(32) });
      await runBackupTick(deps);
      const [file] = await poolEntries(store, "main");
      values.push([file.appProperties.sha256, file.appProperties.etag]);
    }
    expect(values[0][0]).not.toBe(values[1][0]);
    expect(values[0][1]).not.toBe(values[1][1]);
  });

  it("reuses a locked pool file the next day by its keyed values, with the true sha256 in the new index", async () => {
    const masterKey = randomBytes(32);
    const blobs = new FakeBlobSource();
    blobs.add("sales-files/a.pdf", "payload bytes");
    const { store, deps, clock } = setup({ blobs, masterKey });
    await runBackupTick(deps);
    clock.now = DAY2;
    await runBackupTick(deps);

    expect(blobs.opened.get("sales-files/a.pdf")).toBe(1);
    const manifest = manifestOf(store, RUN2);
    const dataKey = openVaultKey(masterKey, manifest.encryption as EncryptionInfo);
    const index = gunzipJson<BlobIndexEntry[]>(decryptBuffer(dataKey, read(store, `daily/${RUN2}/blobs-index.json.gz`), manifest.blobs.index!.crypt!, aadBlobIndex(RUN2)));
    expect(index[0].sha256).toBe(sha256Hex("payload bytes"));
    expect((await verifyRun(store, RUN2, { masterKey, sampleBlobs: 10 })).problems).toEqual([]);
  });

  it("does not reuse a locked pool file whose sealed sha256 was swapped in from another file", async () => {
    const masterKey = randomBytes(32);
    const blobs = new FakeBlobSource();
    blobs.add("sales-files/a.pdf", "payload bytes");
    blobs.add("sales-files/b.pdf", "other payload");
    const { store, deps, clock } = setup({ blobs, masterKey });
    await runBackupTick(deps);
    const folder = await store.ensureFolder(await store.ensureFolder(store.rootId, "blobs"), "main");
    const [one, two] = await poolEntries(store, "main");
    await store.upload(folder, one.name, read(store, `blobs/main/${one.name}`), { appProperties: { ...one.appProperties, sha256Box: two.appProperties.sha256Box } });

    clock.now = DAY2;
    await runBackupTick(deps);

    const manifest = manifestOf(store, RUN2);
    const dataKey = openVaultKey(masterKey, manifest.encryption as EncryptionInfo);
    const index = gunzipJson<BlobIndexEntry[]>(decryptBuffer(dataKey, read(store, `daily/${RUN2}/blobs-index.json.gz`), manifest.blobs.index!.crypt!, aadBlobIndex(RUN2)));
    expect(index.find((e) => e.driveFileName === one.name)).toBeUndefined();
    expect((await verifyRun(store, RUN2, { masterKey, sampleBlobs: 10 })).problems).toEqual([]);
  });

  it("a pool file moved to another name no longer decrypts", async () => {
    const masterKey = randomBytes(32);
    const blobs = new FakeBlobSource();
    const first = blobs.add("sales-files/a.pdf", "same length 1");
    const second = blobs.add("sales-files/b.pdf", "same length 2");
    const { store, deps } = setup({ blobs, masterKey });
    await runBackupTick(deps);

    const manifest = manifestOf(store, RUN1);
    const dataKey = openVaultKey(masterKey, manifest.encryption as EncryptionInfo);
    const entries = gunzipJson<BlobIndexEntry[]>(
      decryptBuffer(dataKey, read(store, `daily/${RUN1}/blobs-index.json.gz`), manifest.blobs.index!.crypt!, aadBlobIndex(RUN1))
    );
    const firstEntry = entries.find((e) => e.pathname === first.pathname)!;
    const firstName = poolStoredName(first, dataKey);
    const stored = read(store, `blobs/main/${firstName}`);

    expect(() => decryptBuffer(dataKey, stored, firstEntry.crypt!, aadPoolFile("main", poolStoredName(second, dataKey)))).toThrow(TamperedError);
    expect(() => decryptBuffer(dataKey, stored, firstEntry.crypt!, aadPoolFile("assets", firstName))).toThrow(TamperedError);
    expect(() => decryptBuffer(dataKey, stored, firstEntry.crypt!, aadPoolFile("main", firstName))).not.toThrow();
  });

  it("creates vault-key.json on the first keyed run and reuses it on the second", async () => {
    const masterKey = randomBytes(32);
    const { store, deps, clock } = setup({ masterKey });

    await runBackupTick(deps);
    const vaultAfterFirst = read(store, "vault-key.json");
    expect(parseVaultKeyFile(vaultAfterFirst.toString("utf8")).encryption.keyId).toBe(keyIdOf(masterKey));

    clock.now = DAY2;
    const second = await runBackupTick(deps);

    expect(second).toMatchObject({ status: "complete", encrypted: true });
    expect(read(store, "vault-key.json").equals(vaultAfterFirst)).toBe(true);
    expect(manifestOf(store, RUN2).encryption).toEqual(manifestOf(store, RUN1).encryption);
  });

  it("fails closed with EncryptionKeyMissingError, writing nothing, when the vault is locked and no key is given", async () => {
    const masterKey = randomBytes(32);
    const { store, deps, clock } = setup({ masterKey });
    await runBackupTick(deps);
    const before = store.files().map((f) => `${f.path}:${f.md5}`);
    const rootBefore = (await store.list(store.rootId)).map((e) => e.name).sort();

    clock.now = DAY2;
    const error = await runBackupTick({ ...deps, masterKey: null }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(EncryptionKeyMissingError);
    expect((error as Error).message).toContain("BACKUP_ENCRYPTION_KEY");
    expect((error as Error).message).toMatch(/locked/);
    expect(store.files().map((f) => `${f.path}:${f.md5}`)).toEqual(before);
    expect((await store.list(store.rootId)).map((e) => e.name).sort()).toEqual(rootBefore);
  });

  it("fails with WrongKeyError, writing nothing, when the key is not the one that locked the vault", async () => {
    const masterKey = randomBytes(32);
    const wrongKey = randomBytes(32);
    const { store, deps, clock } = setup({ masterKey });
    await runBackupTick(deps);
    const before = store.files().map((f) => `${f.path}:${f.md5}`);
    const rootBefore = (await store.list(store.rootId)).map((e) => e.name).sort();

    clock.now = DAY2;
    const error = await runBackupTick({ ...deps, masterKey: wrongKey }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(WrongKeyError);
    expect(store.files().map((f) => `${f.path}:${f.md5}`)).toEqual(before);
    expect((await store.list(store.rootId)).map((e) => e.name).sort()).toEqual(rootBefore);
  });

  it("writes a plaintext run, marked as such, when there is no key and no vault key file", async () => {
    const { store, deps } = setup();

    const result = await runBackupTick(deps);

    expect(result.encrypted).toBe(false);
    expect(manifestOf(store, RUN1).encryption).toBe("none");
    expect(paths(store)).not.toContain("vault-key.json");
  });

  it("never lets a key, the data key or a plaintext secret reach a log, an error or a Drive file in the clear", async () => {
    const masterKey = randomBytes(32);
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => {}));
    const blobs = new FakeBlobSource();
    blobs.add("sales-files/a.pdf", "plain text that must stay secret");
    const { store, deps, clock } = setup({ blobs, masterKey });

    await runBackupTick(deps);
    const dataKey = openVaultKey(masterKey, manifestOf(store, RUN1).encryption as EncryptionInfo);
    clock.now = DAY2;
    const errors = [
      await runBackupTick({ ...deps, masterKey: null }).catch((e: unknown) => e),
      await runBackupTick({ ...deps, masterKey: randomBytes(32) }).catch((e: unknown) => e),
    ];

    const secrets = [masterKey, dataKey].flatMap((key) => [key.toString("base64"), key.toString("hex")]);
    const everything = [
      JSON.stringify(spies.flatMap((spy) => spy.mock.calls)),
      ...errors.map((e) => `${(e as Error).name} ${(e as Error).message} ${(e as Error).stack}`),
      ...store.files().map((f) => f.bytes.toString("latin1")),
    ].join("\n");
    for (const secret of secrets) expect(everything).not.toContain(secret);
    expect(store.files().some((f) => f.bytes.includes("plain text that must stay secret"))).toBe(false);
  });
});

describe("runBackupTick: pool names and the vault key", () => {
  it("a keyed run never reuses a plaintext pool file: the plaintext one stays for the older run and the keyed run gets its own .enc file", async () => {
    const masterKey = randomBytes(32);
    const blobs = new FakeBlobSource();
    const item = blobs.add("sales-files/a.pdf", "plain then locked");
    const { store, deps, clock } = setup({ blobs });

    await runBackupTick(deps);
    clock.now = DAY2;
    await runBackupTick({ ...deps, masterKey });

    const dataKey = openVaultKey(masterKey, manifestOf(store, RUN2).encryption as EncryptionInfo);
    const lockedName = poolStoredName(item, dataKey);
    expect((await poolEntries(store, "main")).map((e) => e.name).sort()).toEqual([poolFileName(item), lockedName].sort());
    expect(read(store, `blobs/main/${poolFileName(item)}`).toString("utf8")).toBe("plain then locked");
    expect(read(store, `blobs/main/${lockedName}`).toString("utf8")).not.toBe("plain then locked");
    const day1 = gunzipJson<BlobIndexEntry[]>(read(store, `daily/${RUN1}/blobs-index.json.gz`));
    expect(day1[0]).toMatchObject({ driveFileName: poolFileName(item) });
    expect(day1[0].crypt).toBeUndefined();
    expect(JSON.parse(read(store, `daily/${RUN2}/pool-refs.json`).toString("utf8"))).toEqual([`main/${lockedName}`]);
    expect(blobs.opened.get("sales-files/a.pdf")).toBe(2);
  });

  it("copies a locked pool file again when its own properties lost the nonce and tag", async () => {
    const masterKey = randomBytes(32);
    const blobs = new FakeBlobSource();
    blobs.add("sales-files/a.pdf", "locked bytes");
    const { store, deps, clock } = setup({ blobs, masterKey });
    await runBackupTick(deps);
    const [file] = await poolEntries(store, "main");
    const folder = await store.ensureFolder(await store.ensureFolder(store.rootId, "blobs"), "main");
    await store.upload(folder, file.name, read(store, `blobs/main/${file.name}`), {
      appProperties: { sha256: file.appProperties.sha256, etag: file.appProperties.etag },
    });

    const damaged = (await poolEntries(store, "main"))[0];

    clock.now = DAY2;
    await runBackupTick(deps);

    expect(blobs.opened.get("sales-files/a.pdf")).toBe(2);
    // The damaged file stays as it was (an older run may use it); the fresh copy gets its own name.
    const after = await poolEntries(store, "main");
    expect(after).toHaveLength(2);
    expect(after.find((e) => e.name === file.name)).toEqual(damaged);
    const fresh = after.find((e) => e.name !== file.name)!;
    expect(fresh.name.startsWith(`${file.name}.e`)).toBe(true);
    expect(fresh.appProperties.nonce).toBeTruthy();
    expect(fresh.appProperties.tag).toBeTruthy();
  });

  it.each([
    ["a key is given", true],
    ["no key is given", false],
  ])("stops with VaultKeyMissingError, writing nothing, when the vault holds locked files but vault-key.json is gone and %s", async (_label, withKey) => {
    const masterKey = randomBytes(32);
    const blobs = new FakeBlobSource();
    blobs.add("sales-files/a.pdf", "locked bytes");
    const { store, deps, clock } = setup({ blobs, masterKey });
    await runBackupTick(deps);
    const vaultKey = (await store.list(store.rootId)).find((e) => e.name === "vault-key.json")!;
    await store.trash(vaultKey.id);
    const before = store.files().map((f) => `${f.path}:${f.md5}`);
    const rootBefore = (await store.list(store.rootId)).map((e) => e.name).sort();

    clock.now = DAY2;
    const error = await runBackupTick({ ...deps, masterKey: withKey ? masterKey : null }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(VaultKeyMissingError);
    expect((error as Error).message).toMatch(/vault-key\.json/);
    expect((error as Error).message).toMatch(/never makes a new key/);
    expect(store.files().map((f) => `${f.path}:${f.md5}`)).toEqual(before);
    expect((await store.list(store.rootId)).map((e) => e.name).sort()).toEqual(rootBefore);
  });

  it("stops with VaultKeyMissingError when the only locked pool files carry the .e<hex> etag suffix", async () => {
    const masterKey = randomBytes(32);
    const blobs = new FakeBlobSource();
    const item = blobs.add("sales-files/a.pdf", "locked bytes", { etag: '"abcdef12-first"' });
    const { store, deps, clock } = setup({ blobs, masterKey });
    await runBackupTick(deps);
    // Damage the locked pool file (same size, same properties) so the next day copies to the .e<hex> name.
    const [first] = await poolEntries(store, "main");
    const flipped = Buffer.from(read(store, `blobs/main/${first.name}`));
    flipped[0] ^= 0xff;
    await store.upload(await store.ensureFolder(await store.ensureFolder(store.rootId, "blobs"), "main"), first.name, flipped, { appProperties: first.appProperties });
    clock.now = DAY2;
    await runBackupTick(deps);
    // Leave only the disambiguated locked file in the pool, then lose the key file.
    const dataKey = openVaultKey(masterKey, manifestOf(store, RUN1).encryption as EncryptionInfo);
    const pool = await poolEntries(store, "main");
    for (const entry of pool.filter((e) => e.name === poolStoredName(item, dataKey))) await store.trash(entry.id);
    const left = (await poolEntries(store, "main")).map((e) => e.name);
    expect(left).toHaveLength(1);
    expect(left[0]).toMatch(/\.enc\.e[0-9a-f]{16}$/);
    await store.trash((await store.list(store.rootId)).find((e) => e.name === "vault-key.json")!.id);
    const before = store.files().map((f) => `${f.path}:${f.md5}`);

    const error = await runBackupTick({ ...deps, masterKey }, { runId: "2026-12-05" }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(VaultKeyMissingError);
    expect(store.files().map((f) => `${f.path}:${f.md5}`)).toEqual(before);
  });

  it("reads a brand new vault-key.json back, and stops when it is not what was just written", async () => {
    const memory = new MemoryDriveStore();
    const racing = new Proxy(memory, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target);
        if (prop === "upload") {
          return async (...args: Parameters<MemoryDriveStore["upload"]>) => {
            const entry = await target.upload(...args);
            if (args[1] === "vault-key.json") await target.upload(args[0], args[1], Buffer.from("another backup wrote its own key"));
            return entry;
          };
        }
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const { deps } = setup({ store: memory, masterKey: randomBytes(32) });
    deps.store = racing;

    const error = await runBackupTick(deps).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(DriveIntegrityError);
    expect((error as Error).message).toMatch(/reads back differently/);
    expect(paths(memory).some((p) => p.startsWith("daily/"))).toBe(false);
  });
});

describe("runBackupTick: pinning the run", () => {
  it("uses opts.runId instead of today's date, and returns it", async () => {
    const { store, deps } = setup();

    const result = await runBackupTick(deps, { runId: "2026-12-02" });

    expect(result.runId).toBe("2026-12-02");
    expect(paths(store)).toContain("daily/2026-12-02/manifest.json");
    expect(manifestOf(store, "2026-12-02").runId).toBe("2026-12-02");
    expect(paths(store).some((p) => p.includes(RUN1))).toBe(false);
  });

  it.each(["tomorrow", "2026-02-30", "2026-12-3", ""])("refuses the run id %j before writing anything", async (runId) => {
    const { store, deps } = setup();
    await expect(runBackupTick(deps, { runId })).rejects.toThrow(/runId/);
    expect(paths(store)).toEqual([]);
    expect(await store.list(store.rootId)).toEqual([]);
  });

  it("lets a chain that crosses midnight UTC finish the same run instead of starting another", async () => {
    const blobs = new FakeBlobSource();
    blobs.add("sales-files/a.pdf", "alpha");
    const { store, deps, clock } = setup({ blobs });
    const first = await runBackupTick(deps, { budgetMs: 0 });
    expect(first.status).toBe("in-progress");

    clock.now = DAY2;
    const second = await runBackupTick(deps, { runId: first.runId });

    expect(second).toMatchObject({ runId: RUN1, status: "complete" });
    expect(paths(store).some((p) => p.includes(RUN2))).toBe(false);
  });
});

describe("runBackupTick: a database half that cannot be trusted is written again", () => {
  function withOneBlob() {
    const blobs = new FakeBlobSource();
    blobs.add("sales-files/a.pdf", "keeps the first tick in progress");
    return blobs;
  }
  async function tablesFolder(store: MemoryDriveStore): Promise<string> {
    const daily = await store.ensureFolder(store.rootId, "daily");
    return store.ensureFolder(await store.ensureFolder(daily, RUN1), "tables");
  }

  it("when a key was added after a plaintext tick, so the manifest never claims locks over plaintext parts", async () => {
    const masterKey = randomBytes(32);
    const { store, deps, clock } = setup({ blobs: withOneBlob() });
    await runBackupTick(deps, { budgetMs: 0 });
    expect(gunzipJson(read(store, `daily/${RUN1}/tables/clients.part-0001.json.gz`))).toEqual(defaultTables().clients);

    clock.now = new Date("2026-12-03T10:30:00.000Z");
    const second = await runBackupTick({ ...deps, masterKey });

    expect(second).toMatchObject({ status: "complete", encrypted: true });
    const manifest = manifestOf(store, RUN1);
    expect(manifest.startedAt).toBe("2026-12-03T10:30:00.000Z");
    const dataKey = openVaultKey(masterKey, manifest.encryption as EncryptionInfo);
    for (const [table, entry] of Object.entries(manifest.tables)) {
      for (const part of entry.parts) {
        const stored = read(store, `daily/${RUN1}/tables/${part.file}`);
        expect(part.crypt).toBeDefined();
        expect(() => gunzipJson(stored)).toThrow();
        expect(gunzipJson(decryptBuffer(dataKey, stored, part.crypt!, aadPart(RUN1, part.file)))).toEqual(defaultTables()[table]);
      }
    }
    expect(new Set(paths(store)).size).toBe(paths(store).length);
  });

  it("when the vault key was recreated after a keyed tick, so no part locked with the old data key is kept", async () => {
    const masterKey = randomBytes(32);
    const { store, deps, clock } = setup({ blobs: withOneBlob(), masterKey });
    await runBackupTick(deps, { budgetMs: 0 });
    const oldKeyFile = (await store.list(store.rootId)).find((e) => e.name === "vault-key.json")!;
    const oldDataKey = openVaultKey(masterKey, parseVaultKeyFile((await store.download(oldKeyFile.id)).toString("utf8")).encryption);
    // No pool file was copied yet, so nothing locked is stranded: the next tick makes a new vault key.
    await store.trash(oldKeyFile.id);

    clock.now = new Date("2026-12-03T10:30:00.000Z");
    const second = await runBackupTick(deps);

    expect(second).toMatchObject({ status: "complete", encrypted: true });
    const manifest = manifestOf(store, RUN1);
    const dataKey = openVaultKey(masterKey, manifest.encryption as EncryptionInfo);
    expect(dataKey.equals(oldDataKey)).toBe(false);
    for (const [table, entry] of Object.entries(manifest.tables)) {
      for (const part of entry.parts) {
        const stored = read(store, `daily/${RUN1}/tables/${part.file}`);
        expect(gunzipJson(decryptBuffer(dataKey, stored, part.crypt!, aadPart(RUN1, part.file)))).toEqual(defaultTables()[table]);
      }
    }
    const report = await verifyRun(store, RUN1, { masterKey, sampleBlobs: 10 });
    expect(report.problems).toEqual([]);
  });

  it("when an unkeyed tick finds locked parts (key file and key both gone), so a plaintext manifest never lists locked parts", async () => {
    const masterKey = randomBytes(32);
    const { store, deps, clock } = setup({ blobs: withOneBlob(), masterKey });
    await runBackupTick(deps, { budgetMs: 0 });
    await store.trash((await store.list(store.rootId)).find((e) => e.name === "vault-key.json")!.id);

    clock.now = new Date("2026-12-03T10:30:00.000Z");
    const second = await runBackupTick({ ...deps, masterKey: null });

    expect(second).toMatchObject({ status: "complete", encrypted: false });
    const manifest = manifestOf(store, RUN1);
    expect(manifest.encryption).toBe("none");
    for (const entry of Object.values(manifest.tables)) for (const part of entry.parts) expect(part.crypt).toBeUndefined();
    expect((await verifyRun(store, RUN1, { masterKey: null, sampleBlobs: 10 })).problems).toEqual([]);
  });

  it("when a key was added after a plaintext tick, leaving no readable table value anywhere in tables/", async () => {
    const masterKey = randomBytes(32);
    const needle = "secret-needle-4c1f";
    const plainTables = { ...defaultTables(), tasks: rows(45000, needle), legacyNotes: rows(3, needle) };
    const { store, deps, clock } = setup({ blobs: withOneBlob(), tables: plainTables });
    await runBackupTick(deps, { budgetMs: 0 });
    // The plaintext tick left 3 task parts and a legacyNotes part, all readable.
    expect(paths(store).filter((p) => p.startsWith(`daily/${RUN1}/tables/`))).toHaveLength(6);

    // The keyed redo has fewer task rows (2 parts) and no legacyNotes table: two old names it does not produce.
    deps.snapshot = async () => fakeSnapshot({ ...defaultTables(), tasks: rows(25000, needle) });
    clock.now = new Date("2026-12-03T10:30:00.000Z");
    const second = await runBackupTick({ ...deps, masterKey });

    expect(second).toMatchObject({ status: "complete", encrypted: true });
    const tableFiles = store.files().filter((f) => f.path.startsWith(`daily/${RUN1}/tables/`));
    expect(tableFiles).toHaveLength(6);
    for (const file of tableFiles) {
      expect(file.bytes.includes(Buffer.from(needle)), file.path).toBe(false);
      expect(() => gunzipSync(file.bytes), file.path).toThrow();
    }
    const manifest = manifestOf(store, RUN1);
    expect(manifest.staleParts).toEqual(["legacyNotes.part-0001.json.gz", "tasks.part-0003.json.gz"]);
    expect(manifest.tables.legacyNotes).toBeUndefined();
    expect(manifest.tables.tasks.parts.map((p) => p.file)).toEqual(["tasks.part-0001.json.gz", "tasks.part-0002.json.gz"]);
    const report = await verifyRun(store, RUN1, { masterKey, sampleBlobs: 10 });
    expect(report.problems).toEqual([]);
  });

  it("leaves staleParts out of the manifest when nothing was left behind", async () => {
    const { store, deps } = setup({ masterKey: randomBytes(32) });
    await runBackupTick(deps);
    expect(JSON.parse(read(store, `daily/${RUN1}/manifest.json`).toString("utf8"))).not.toHaveProperty("staleParts");
  });

  it("stops with a plain error, writing no marker and no manifest, when an old plaintext part cannot be replaced", async () => {
    const masterKey = randomBytes(32);
    const memory = new MemoryDriveStore();
    const { store, deps, clock } = setup({ store: memory, blobs: withOneBlob(), tables: { ...defaultTables(), legacyNotes: rows(3, "old") } });
    await runBackupTick(deps, { budgetMs: 0 });
    const refusing = new Proxy(memory, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target);
        if (prop === "upload") {
          return async (...args: Parameters<MemoryDriveStore["upload"]>) => {
            if (args[1] === "legacyNotes.part-0001.json.gz") throw new Error("cannot edit this file");
            return target.upload(...args);
          };
        }
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as DriveStore;

    deps.snapshot = async () => fakeSnapshot(defaultTables());
    clock.now = new Date("2026-12-03T10:30:00.000Z");
    const error = await runBackupTick({ ...deps, store: refusing, masterKey }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(StaleTablePartError);
    expect((error as Error).message).toMatch(/could not be checked or replaced/);
    expect((error as Error).message).not.toMatch(/legacyNotes/);
    // The marker is still the old one (so the next tick tries again), and no manifest exists.
    const marker = JSON.parse(read(store, `daily/${RUN1}/db-index.json`).toString("utf8"));
    expect(marker.tables.legacyNotes).toBeDefined();
    expect(paths(store)).not.toContain(`daily/${RUN1}/manifest.json`);
  });

  it("when a listed part has gone missing", async () => {
    const { store, deps } = setup({ blobs: withOneBlob() });
    await runBackupTick(deps, { budgetMs: 0 });
    const folder = await tablesFolder(store);
    const part = (await store.list(folder)).find((e) => e.name === "clients.part-0001.json.gz")!;
    await store.trash(part.id);

    const result = await runBackupTick(deps);

    expect(result.status).toBe("complete");
    const stored = read(store, `daily/${RUN1}/tables/clients.part-0001.json.gz`);
    expect(manifestOf(store, RUN1).tables.clients.parts[0].sha256).toBe(sha256Hex(stored));
    expect(gunzipJson(stored)).toEqual(defaultTables().clients);
  });

  it("when a listed part is not the size the marker says", async () => {
    const { store, deps } = setup({ blobs: withOneBlob() });
    await runBackupTick(deps, { budgetMs: 0 });
    await store.upload(await tablesFolder(store), "teamMembers.part-0001.json.gz", Buffer.from("cut short"));

    const result = await runBackupTick(deps);

    expect(result.status).toBe("complete");
    expect(gunzipJson(read(store, `daily/${RUN1}/tables/teamMembers.part-0001.json.gz`))).toEqual(defaultTables().teamMembers);
  });

  it("when the marker itself is damaged", async () => {
    const { store, deps } = setup({ blobs: withOneBlob() });
    await runBackupTick(deps, { budgetMs: 0 });
    const daily = await store.ensureFolder(store.rootId, "daily");
    await store.upload(await store.ensureFolder(daily, RUN1), "db-index.json", Buffer.from("{ not json"));

    const result = await runBackupTick(deps);

    expect(result.status).toBe("complete");
    expect(manifestOf(store, RUN1).tables.clients.rows).toBe(3);
  });
});

describe("runBackupTick: a Blob store that cannot be listed", () => {
  it("still finishes the database half: the whole store becomes a skipped entry and the run is partial", async () => {
    const blobs = new FakeBlobSource();
    blobs.listError = new Error("blob outage");
    const { store, deps } = setup({ blobs });

    const result = await runBackupTick(deps);

    expect(result.status).toBe("partial");
    expect(result.skipped).toEqual([
      { pathname: "store:main", reason: "could not list this store" },
      { pathname: "store:assets", reason: "could not list this store" },
    ]);
    const manifest = manifestOf(store, RUN1);
    expect(manifest.status).toBe("partial");
    expect(manifest.blobs.skipped).toEqual(result.skipped);
    expect(gunzipJson(read(store, `daily/${RUN1}/tables/clients.part-0001.json.gz`))).toEqual(defaultTables().clients);
  });

  it("names only the failed store when the other one listed fine, and still copies the files it did list", async () => {
    const blobs = new FakeBlobSource();
    const item = blobs.add("sales-files/a.pdf", "main store file");
    blobs.listError = new BlobListError([item], ["assets"], new Error("assets outage"));
    const { store, deps } = setup({ blobs });

    const result = await runBackupTick(deps);

    expect(result.status).toBe("partial");
    expect(result.skipped).toEqual([{ pathname: "store:assets", reason: "could not list this store" }]);
    expect(manifestOf(store, RUN1).blobs.count).toBe(1);
    expect(paths(store)).toContain(`blobs/main/${poolFileName(item)}`);
  });

  it.each([
    ["every store", () => new Error("blob outage"), ["store:main", "store:assets"]],
    ["the main store only", () => new BlobListError([], ["main"], new Error("main outage")), ["store:main"]],
  ])(
    "keeps the files earlier ticks of the same run copied when %s cannot be listed on a later tick",
    async (_label, failure, skippedStores) => {
      const blobs = new FakeBlobSource();
      const a = blobs.add("sales-files/a.pdf", "copied on tick one!");
      blobs.add("sales-files/zz.pdf", "never reached on tick one, a longer file");
      slowFirstCopy(blobs);
      const { store, deps } = setup({ blobs });

      const first = await runBackupTick(deps, { budgetMs: 50 });
      expect(first.status).toBe("in-progress");
      expect(paths(store)).toContain(`blobs/main/${poolFileName(a)}`);

      blobs.listError = failure();
      const second = await runBackupTick(deps);

      expect(second.status).toBe("partial");
      expect(second.skipped.map((s) => s.pathname)).toEqual(skippedStores);
      const manifest = manifestOf(store, RUN1);
      expect(manifest.status).toBe("partial");
      // Tick one copied a.pdf and the helper's companion b.pdf; zz.pdf was never reached.
      expect(manifest.blobs.count).toBe(2);
      const entries = gunzipJson<BlobIndexEntry[]>(read(store, `daily/${RUN1}/blobs-index.json.gz`));
      expect(entries.map((e) => e.pathname)).toEqual(["sales-files/a.pdf", COMPANION]);
      expect(entries[0]).toMatchObject({ pathname: "sales-files/a.pdf", driveFileName: poolFileName(a), sha256: sha256Hex("copied on tick one!") });
      expect(JSON.parse(read(store, `daily/${RUN1}/pool-refs.json`).toString("utf8"))).toContain(`main/${poolFileName(a)}`);
      expect(JSON.parse(read(store, `daily/${RUN1}/pool-refs.json`).toString("utf8"))).toHaveLength(2);
      expect((await verifyRun(store, RUN1, { masterKey: null, sampleBlobs: 10 })).problems).toEqual([]);
    }
  );

  it("keeps them in a keyed run too, without writing a pathname anywhere in the clear", async () => {
    const masterKey = randomBytes(32);
    const blobs = new FakeBlobSource();
    blobs.add("sales-files/a.pdf", "copied on tick one!");
    blobs.add("sales-files/zz.pdf", "never reached on tick one, a longer file");
    slowFirstCopy(blobs);
    const { store, deps } = setup({ blobs, masterKey });

    expect((await runBackupTick(deps, { budgetMs: 50 })).status).toBe("in-progress");
    for (const file of store.files()) expect(file.bytes.includes(Buffer.from("sales-files/a.pdf")), file.path).toBe(false);
    // The progress record is locked: its entries do not even unzip without the key.
    const record = JSON.parse(read(store, `daily/${RUN1}/blobs-progress.json`).toString("utf8")) as { entries: string; crypt?: unknown };
    expect(record.crypt).toBeDefined();
    expect(() => gunzipSync(Buffer.from(record.entries, "base64"))).toThrow();

    blobs.listError = new Error("blob outage");
    const second = await runBackupTick(deps);

    expect(second.status).toBe("partial");
    const manifest = manifestOf(store, RUN1);
    const dataKey = openVaultKey(masterKey, manifest.encryption as EncryptionInfo);
    const stored = read(store, `daily/${RUN1}/blobs-index.json.gz`);
    const entries = gunzipJson<BlobIndexEntry[]>(decryptBuffer(dataKey, stored, manifest.blobs.index!.crypt!, aadBlobIndex(RUN1)));
    expect(entries.map((e) => e.pathname)).toEqual(["sales-files/a.pdf", COMPANION]);
    expect((await verifyRun(store, RUN1, { masterKey, sampleBlobs: 10 })).problems).toEqual([]);
  });

  it.each(["gone", "damaged"])("does not bring back an earlier tick's file whose pool copy is %s", async (what) => {
    const blobs = new FakeBlobSource();
    const a = blobs.add("sales-files/a.pdf", "copied on tick one!");
    blobs.add("sales-files/zz.pdf", "never reached on tick one, a longer file");
    slowFirstCopy(blobs);
    const { store, deps } = setup({ blobs });
    await runBackupTick(deps, { budgetMs: 50 });
    const pooled = (await poolEntries(store, "main")).find((e) => e.name === poolFileName(a))!;
    if (what === "gone") await store.trash(pooled.id);
    else await store.upload(await store.ensureFolder(await store.ensureFolder(store.rootId, "blobs"), "main"), pooled.name, Buffer.from("copied on tick one?"), { appProperties: pooled.appProperties });

    blobs.listError = new Error("blob outage");
    await runBackupTick(deps);

    // Only the companion b.pdf, whose copy is fine, comes back; a.pdf does not.
    expect(manifestOf(store, RUN1).blobs.count).toBe(1);
    const refs: string[] = JSON.parse(read(store, `daily/${RUN1}/pool-refs.json`).toString("utf8"));
    expect(refs).toHaveLength(1);
    expect(refs).not.toContain(`main/${poolFileName(a)}`);
  });

  it("still throws when the DRIVE pool cannot be listed", async () => {
    const memory = new MemoryDriveStore();
    let mainFolder = "";
    const broken = new Proxy(memory, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target);
        if (prop === "ensureFolder") {
          return async (parent: string, name: string) => {
            const id = await target.ensureFolder(parent, name);
            if (name === "main") mainFolder = id;
            return id;
          };
        }
        if (prop === "list") {
          return async (folderId: string) => {
            if (folderId === mainFolder) throw new Error("pool listing down");
            return target.list(folderId);
          };
        }
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const blobs = new FakeBlobSource();
    blobs.add("sales-files/a.pdf", "alpha");
    const { deps } = setup({ store: memory, blobs });
    deps.store = broken;

    await expect(runBackupTick(deps)).rejects.toThrow("pool listing down");
    expect(paths(memory)).not.toContain(`daily/${RUN1}/manifest.json`);
  });
});

describe("runBackupTick: calls that never answer", () => {
  it("a Blob read that never resolves becomes a skipped file and the tick still writes the manifest", async () => {
    const before = tempLeftovers();
    const blobs = new FakeBlobSource();
    blobs.add("videos/stuck.mov", "whatever");
    blobs.onOpen = () => new Promise<Readable>(() => {});
    const { store, deps } = setup({ blobs });

    const result = await runBackupTick(deps, { budgetMs: 100, graceMs: 100 });

    expect(result.status).toBe("partial");
    expect(result.skipped).toEqual([{ pathname: "videos/stuck.mov", reason: expect.stringMatching(/too long/) }]);
    expect(blobs.opened.get("videos/stuck.mov")).toBe(1);
    expect(paths(store)).toContain(`daily/${RUN1}/manifest.json`);
    expect(gunzipJson(read(store, `daily/${RUN1}/tables/clients.part-0001.json.gz`))).toEqual(defaultTables().clients);
    expect(tempLeftovers()).toEqual(before);
  });

  it("a Blob read that answers only after the deadline has its stream closed", async () => {
    const blobs = new FakeBlobSource();
    blobs.add("videos/late.mov", "whatever");
    let late: Readable | null = null;
    blobs.onOpen = async () => {
      await new Promise((resolve) => setTimeout(resolve, 300));
      late = new Readable({ read() {} });
      return late;
    };
    const { deps } = setup({ blobs });

    const result = await runBackupTick(deps, { budgetMs: 100, graceMs: 100 });
    await new Promise((resolve) => setTimeout(resolve, 300));

    expect(result.skipped[0]?.reason).toMatch(/too long/);
    expect((late as Readable | null)?.destroyed).toBe(true);
  });

  it("a Drive upload that never resolves becomes a skipped file and the tick still writes the manifest", async () => {
    const before = tempLeftovers();
    const blobs = new FakeBlobSource();
    blobs.add("sales-files/a.pdf", "alpha");
    const memory = new MemoryDriveStore();
    const { deps } = setup({ store: memory, blobs });
    deps.store = withPoolUpload(memory, () => new Promise<never>(() => {}));

    const result = await runBackupTick(deps, { budgetMs: 100, graceMs: 100 });

    expect(result.status).toBe("partial");
    expect(result.skipped).toEqual([{ pathname: "sales-files/a.pdf", reason: expect.stringMatching(/too long/) }]);
    expect(blobs.opened.get("sales-files/a.pdf")).toBe(1);
    expect(paths(memory)).toContain(`daily/${RUN1}/manifest.json`);
    expect(tempLeftovers()).toEqual(before);
  });
});

describe("runBackupTick: empty and large files", () => {
  function chunked(content: Buffer, size: number): Buffer[] {
    const out: Buffer[] = [];
    for (let i = 0; i < content.length; i += size) out.push(content.subarray(i, i + size));
    return out;
  }

  it.each([
    ["locked", true],
    ["plaintext", false],
  ])("round trips a 0 byte file and a 4 MB random file, %s, with matching sha256", async (_label, keyed) => {
    const masterKey = keyed ? randomBytes(32) : null;
    const big = randomBytes(4 * 1024 * 1024);
    const blobs = new FakeBlobSource();
    blobs.add("empty/zero.bin", Buffer.alloc(0));
    blobs.add("videos/clip.bin", big);
    blobs.onOpen = (_item, content) => Readable.from(chunked(content, 64 * 1024));
    const { store, deps } = setup({ blobs, masterKey });

    const result = await runBackupTick(deps);

    expect(result).toMatchObject({ status: "complete", skipped: [] });
    const manifest = manifestOf(store, RUN1);
    const dataKey = masterKey ? openVaultKey(masterKey, manifest.encryption as EncryptionInfo) : null;
    const indexBytes = read(store, `daily/${RUN1}/blobs-index.json.gz`);
    const entries = gunzipJson<BlobIndexEntry[]>(dataKey ? decryptBuffer(dataKey, indexBytes, manifest.blobs.index!.crypt!, aadBlobIndex(RUN1)) : indexBytes);
    expect(entries.map((e) => e.size).sort((a, b) => a - b)).toEqual([0, big.length]);

    for (const [pathname, content] of [
      ["empty/zero.bin", Buffer.alloc(0)],
      ["videos/clip.bin", big],
    ] as const) {
      const entry = entries.find((e) => e.pathname === pathname)!;
      const stored = read(store, `blobs/main/${entry.driveFileName}`);
      expect(stored.length).toBe(content.length);
      expect(entry.sha256).toBe(sha256Hex(content));
      if (dataKey) {
        expect(entry.crypt).toBeDefined();
        expect(content.length === 0 || !stored.equals(content)).toBe(true);
        expect(decryptBuffer(dataKey, stored, entry.crypt!, aadPoolFile("main", entry.driveFileName)).equals(content)).toBe(true);
      } else {
        expect(stored.equals(content)).toBe(true);
      }
    }
  });
});

describe("runBackupTick: leftover temporary folders", () => {
  it("removes drive-backup folders left by a killed function, but only the old ones", async () => {
    const stale = mkdtempSync(join(tmpdir(), "drive-backup-"));
    const fresh = mkdtempSync(join(tmpdir(), "drive-backup-"));
    const old = new Date(Date.now() - 20 * 60 * 1000);
    utimesSync(stale, old, old);
    try {
      const { deps } = setup();
      await runBackupTick(deps);
      expect(existsSync(stale)).toBe(false);
      expect(existsSync(fresh)).toBe(true);
    } finally {
      rmSync(stale, { recursive: true, force: true });
      rmSync(fresh, { recursive: true, force: true });
    }
  });
});

describe("runBackupTick: wave 2 hardening", () => {
  async function runFolderOf(store: MemoryDriveStore): Promise<string> {
    return store.ensureFolder(await store.ensureFolder(store.rootId, "daily"), RUN1);
  }

  it("locks a plaintext progress record when the key is set the same day, even when the keyed tick finishes in one go", async () => {
    const masterKey = randomBytes(32);
    const blobs = new FakeBlobSource();
    blobs.add("sales-files/a.pdf", "copied on tick one!");
    blobs.add("sales-files/zz.pdf", "never reached on tick one, a longer file");
    slowFirstCopy(blobs);
    const { store, deps, clock } = setup({ blobs });
    expect((await runBackupTick(deps, { budgetMs: 50 })).status).toBe("in-progress");
    const plainRecord = read(store, `daily/${RUN1}/blobs-progress.json`);
    // Control: the unkeyed record really is readable.
    const plainEntries = JSON.parse(plainRecord.toString("utf8")) as { entries: string };
    expect(gunzipSync(Buffer.from(plainEntries.entries, "base64")).toString("utf8")).toContain("sales-files/a.pdf");

    blobs.onOpen = null;
    clock.now = new Date("2026-12-03T10:30:00.000Z");
    const second = await runBackupTick({ ...deps, masterKey });

    expect(second).toMatchObject({ status: "complete", encrypted: true });
    const record = JSON.parse(read(store, `daily/${RUN1}/blobs-progress.json`).toString("utf8")) as { entries: string; crypt?: unknown; dataKeyId: string | null };
    expect(record.crypt).toBeDefined();
    expect(record.dataKeyId).toMatch(/^[0-9a-f]{8}$/);
    expect(() => gunzipSync(Buffer.from(record.entries, "base64"))).toThrow();
    const raw = read(store, `daily/${RUN1}/blobs-progress.json`);
    expect(raw.includes(Buffer.from("sales-files"))).toBe(false);
    expect(raw.includes(Buffer.from(sha256Hex("copied on tick one!")))).toBe(false);
  });

  it("stops (no manifest) when a plaintext progress record cannot be locked", async () => {
    const masterKey = randomBytes(32);
    const blobs = new FakeBlobSource();
    blobs.add("sales-files/a.pdf", "copied on tick one!");
    blobs.add("sales-files/zz.pdf", "never reached on tick one, a longer file");
    slowFirstCopy(blobs);
    const memory = new MemoryDriveStore();
    const { deps, clock } = setup({ store: memory, blobs });
    await runBackupTick(deps, { budgetMs: 50 });

    blobs.onOpen = null;
    clock.now = new Date("2026-12-03T10:30:00.000Z");
    const error = await runBackupTick({ ...deps, masterKey, store: refusingUpload(memory, "blobs-progress.json") }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(StaleTablePartError);
    expect((error as Error).message).not.toMatch(/blobs-progress|sales-files/);
    expect(paths(memory)).not.toContain(`daily/${RUN1}/manifest.json`);
  });

  it.each([
    ["a number", 5],
    ["a list holding an object", [{ file: "x" }]],
  ])("treats a marker whose staleParts is %s as damaged: the half is redone and the run finishes", async (_label, bad) => {
    const blobs = new FakeBlobSource();
    blobs.add("sales-files/a.pdf", "keeps the first tick in progress");
    const { store, deps } = setup({ blobs });
    await runBackupTick(deps, { budgetMs: 0 });
    const marker = JSON.parse(read(store, `daily/${RUN1}/db-index.json`).toString("utf8")) as Record<string, unknown>;
    await store.upload(await runFolderOf(store), "db-index.json", Buffer.from(JSON.stringify({ ...marker, staleParts: bad })));

    const result = await runBackupTick(deps);

    expect(result.status).toBe("complete");
    expect(manifestOf(store, RUN1)).not.toHaveProperty("staleParts");
  });

  it.each([
    ["a part the redo writes again", "clients.part-0001.json.gz"],
    ["a stale part", "legacyNotes.part-0001.json.gz"],
  ])("stops with StaleTablePartError when a duplicate plaintext copy of %s would survive the keyed redo", async (_label, name) => {
    const masterKey = randomBytes(32);
    const blobs = new FakeBlobSource();
    blobs.add("sales-files/a.pdf", "keeps the first tick in progress");
    const { store, deps, clock } = setup({ blobs, tables: { ...defaultTables(), legacyNotes: rows(3, "old") } });
    await runBackupTick(deps, { budgetMs: 0 });
    const tables = await store.ensureFolder(await runFolderOf(store), "tables");
    addDuplicate(store, tables, name, read(store, `daily/${RUN1}/tables/${name}`));
    expect(store.files().filter((f) => f.path === `daily/${RUN1}/tables/${name}`)).toHaveLength(2);

    deps.snapshot = async () => fakeSnapshot(defaultTables());
    clock.now = new Date("2026-12-03T10:30:00.000Z");
    const error = await runBackupTick({ ...deps, masterKey }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(StaleTablePartError);
    expect((error as Error).message).not.toMatch(/clients|legacyNotes|part-/);
    expect(paths(store)).not.toContain(`daily/${RUN1}/manifest.json`);
  });

  /**
   * A keyed first tick with a legacyNotes table (database written locked, files left for later), then a
   * damaged marker and a snapshot without legacyNotes, so the next tick really redoes the half and
   * legacyNotes.part-0001.json.gz becomes a stale name.
   */
  async function keyedHalfThenForceRedo(masterKey: Buffer) {
    const blobs = new FakeBlobSource();
    blobs.add("sales-files/a.pdf", "x");
    const ctx = setup({ masterKey, blobs, tables: { ...defaultTables(), legacyNotes: rows(3, "old") } });
    await runBackupTick(ctx.deps, { budgetMs: 0 });
    const run = await runFolderOf(ctx.store);
    const tables = await ctx.store.ensureFolder(run, "tables");
    const breakMarker = async () => {
      await ctx.store.upload(run, "db-index.json", Buffer.from("{ not json"));
      ctx.deps.snapshot = async () => fakeSnapshot(defaultTables());
    };
    const duplicateOf = async (name: string) => {
      const original = (await ctx.store.list(tables)).find((e) => e.name === name)!;
      expect(original.appProperties.nonce).toBeTruthy();
      addDuplicate(ctx.store, tables, name, read(ctx.store, `daily/${RUN1}/tables/${name}`), original.appProperties);
    };
    return { ...ctx, tables, breakMarker, duplicateOf };
  }

  it("a duplicate of a stale part that is itself locked under the current key does not stop the redo", async () => {
    const masterKey = randomBytes(32);
    const { store, deps, breakMarker, duplicateOf } = await keyedHalfThenForceRedo(masterKey);
    await duplicateOf("legacyNotes.part-0001.json.gz");
    await breakMarker();
    const uploads = recordUploads(store);
    deps.store = uploads.store;

    const result = await runBackupTick(deps);

    // The redo really happened (the stale name was stubbed), the older locked copy no longer matches byte for byte, and the run still finished.
    expect(uploads.names).toContain("legacyNotes.part-0001.json.gz");
    const copies = store.files().filter((f) => f.path === `daily/${RUN1}/tables/legacyNotes.part-0001.json.gz`);
    expect(copies).toHaveLength(2);
    expect(copies[0].md5).not.toBe(copies[1].md5);
    expect(result.status).toBe("complete");
    expect(manifestOf(store, RUN1).staleParts).toEqual(["legacyNotes.part-0001.json.gz"]);
    expect((await verifyRun(store, RUN1, { masterKey, sampleBlobs: 10 })).problems).toEqual([]);
  });

  it("a different locked copy of a part the manifest references still stops the redo (a reader could pick either copy)", async () => {
    const masterKey = randomBytes(32);
    const { store, deps, breakMarker, duplicateOf } = await keyedHalfThenForceRedo(masterKey);
    await duplicateOf("clients.part-0001.json.gz");
    await breakMarker();

    const error = await runBackupTick(deps).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(StaleTablePartError);
    expect(paths(store)).not.toContain(`daily/${RUN1}/manifest.json`);
  });

  it("a duplicate of a stale part locked under another key still stops the redo", async () => {
    const masterKey = randomBytes(32);
    const { store, deps, tables, breakMarker } = await keyedHalfThenForceRedo(masterKey);
    const sealed = encryptBuffer(randomBytes(32), gzipJson(rows(2, "other")), aadPart(RUN1, "legacyNotes.part-0001.json.gz"));
    addDuplicate(store, tables, "legacyNotes.part-0001.json.gz", sealed.data, { nonce: sealed.crypt.nonce, tag: sealed.crypt.tag });
    await breakMarker();

    const error = await runBackupTick(deps).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(StaleTablePartError);
    expect(paths(store)).not.toContain(`daily/${RUN1}/manifest.json`);
  });

  it.each([
    ["DriveAccessError", () => new DriveAccessError("no", HINT_CONTRIBUTOR)],
    ["DriveIntegrityError", () => new DriveIntegrityError("stored wrong")],
  ])("passes a %s from a stale-part replacement through unchanged", async (_label, make) => {
    const masterKey = randomBytes(32);
    const memory = new MemoryDriveStore();
    const { deps, clock } = setup({ store: memory, blobs: withOneBlobAgain(), tables: { ...defaultTables(), legacyNotes: rows(3, "old") } });
    await runBackupTick(deps, { budgetMs: 0 });
    const thrown = make();
    const refusing = new Proxy(memory, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target);
        if (prop === "upload") {
          return async (...args: Parameters<MemoryDriveStore["upload"]>) => {
            if (args[1] === "legacyNotes.part-0001.json.gz") throw thrown;
            return target.upload(...args);
          };
        }
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as DriveStore;
    deps.snapshot = async () => fakeSnapshot(defaultTables());
    clock.now = new Date("2026-12-03T10:30:00.000Z");

    const error = await runBackupTick({ ...deps, store: refusing, masterKey }).catch((e: unknown) => e);

    expect(error).toBe(thrown);
  });

  it("passes a DriveAccessError from locking a foreign progress record through unchanged", async () => {
    const memory = new MemoryDriveStore();
    const blobs = new FakeBlobSource();
    blobs.add("sales-files/a.pdf", "copied on tick one!");
    blobs.add("sales-files/zz.pdf", "never reached on tick one, a longer file");
    slowFirstCopy(blobs);
    const { deps } = setup({ store: memory, blobs });
    await runBackupTick(deps, { budgetMs: 50 });
    const thrown = new DriveAccessError("no", HINT_CONTRIBUTOR);
    const refusing = new Proxy(memory, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target);
        if (prop === "upload") {
          return async (...args: Parameters<MemoryDriveStore["upload"]>) => {
            if (args[1] === "blobs-progress.json") throw thrown;
            return target.upload(...args);
          };
        }
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as DriveStore;
    blobs.onOpen = null;

    const error = await runBackupTick({ ...deps, store: refusing, masterKey: randomBytes(32) }).catch((e: unknown) => e);

    expect(error).toBe(thrown);
  });

  describe("a duplicated progress record", () => {
    async function inProgress(masterKey: Buffer | null) {
      const blobs = new FakeBlobSource();
      blobs.add("sales-files/a.pdf", "copied on tick one!");
      blobs.add("sales-files/zz.pdf", "never reached on tick one, a longer file");
      slowFirstCopy(blobs);
      const ctx = setup({ blobs, masterKey });
      expect((await runBackupTick(ctx.deps, { budgetMs: 50 })).status).toBe("in-progress");
      const run = await runFolderOf(ctx.store);
      const record = (await ctx.store.list(run)).find((e) => e.name === "blobs-progress.json")!;
      return { ...ctx, blobs, run, record, bytes: read(ctx.store, `daily/${RUN1}/blobs-progress.json`) };
    }

    it("keyed, every copy opens under the current key: no stop, and the earlier files are still kept", async () => {
      const masterKey = randomBytes(32);
      const { store, deps, blobs, run, record, bytes } = await inProgress(masterKey);
      addDuplicate(store, run, "blobs-progress.json", bytes, record.appProperties);
      blobs.listError = new Error("blob outage");

      const result = await runBackupTick(deps);

      expect(result.status).toBe("partial");
      expect(manifestOf(store, RUN1).blobs.count).toBe(2); // a.pdf and the helper's companion, both from tick one
    });

    it("keyed, a newer readable copy that the lock cannot reach stops the tick", async () => {
      const masterKey = randomBytes(32);
      const { store, deps, run } = await inProgress(masterKey);
      const plain = JSON.stringify({ formatVersion: 1, dataKeyId: null, entries: gzipJson([{ pathname: "sales-files/a.pdf" }]).toString("base64") });
      addDuplicate(store, run, "blobs-progress.json", Buffer.from(plain));

      const error = await runBackupTick(deps).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(StaleTablePartError);
      expect(paths(store)).not.toContain(`daily/${RUN1}/manifest.json`);
    });

    it("unkeyed: no stop, the earlier entries are simply not trusted", async () => {
      const { store, deps, blobs, run, bytes } = await inProgress(null);
      addDuplicate(store, run, "blobs-progress.json", bytes);
      blobs.listError = new Error("blob outage");

      const result = await runBackupTick(deps);

      expect(result.status).toBe("partial");
      expect(manifestOf(store, RUN1).blobs.count).toBe(0);
    });
  });

  it("a good locked progress record whose download fails once is left as it is, not replaced by an empty one", async () => {
    const masterKey = randomBytes(32);
    const blobs = new FakeBlobSource();
    blobs.add("sales-files/a.pdf", "copied on tick one!");
    blobs.add("sales-files/zz.pdf", "never reached on tick one, a longer file");
    slowFirstCopy(blobs);
    const memory = new MemoryDriveStore();
    const { deps } = setup({ store: memory, blobs, masterKey });
    await runBackupTick(deps, { budgetMs: 50 });
    const before = read(memory, `daily/${RUN1}/blobs-progress.json`);
    const recordId = (await memory.list(await runFolderOf(memory))).find((e) => e.name === "blobs-progress.json")!.id;
    const flaky = new Proxy(memory, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target);
        if (prop === "download") return async (id: string) => (id === recordId ? Promise.reject(new Error("socket hang up")) : target.download(id));
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as DriveStore;
    blobs.onOpen = null;

    const result = await runBackupTick({ ...deps, store: flaky });

    expect(result.status).toBe("complete");
    expect(read(memory, `daily/${RUN1}/blobs-progress.json`).equals(before)).toBe(true);
  });

  it("a readable progress record whose download fails is still locked by a keyed tick", async () => {
    const blobs = new FakeBlobSource();
    blobs.add("sales-files/a.pdf", "copied on tick one!");
    blobs.add("sales-files/zz.pdf", "never reached on tick one, a longer file");
    slowFirstCopy(blobs);
    const memory = new MemoryDriveStore();
    const { deps } = setup({ store: memory, blobs });
    await runBackupTick(deps, { budgetMs: 50 });
    const recordId = (await memory.list(await runFolderOf(memory))).find((e) => e.name === "blobs-progress.json")!.id;
    const flaky = new Proxy(memory, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target);
        if (prop === "download") return async (id: string) => (id === recordId ? Promise.reject(new Error("socket hang up")) : target.download(id));
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as DriveStore;
    blobs.onOpen = null;

    await runBackupTick({ ...deps, store: flaky, masterKey: randomBytes(32) });

    const record = JSON.parse(read(memory, `daily/${RUN1}/blobs-progress.json`).toString("utf8")) as { crypt?: unknown };
    expect(record.crypt).toBeDefined();
  });

  it("logs only the error's name when a progress record cannot be saved", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const blobs = new FakeBlobSource();
    blobs.add("sales-files/a.pdf", "copied on tick one!");
    blobs.add("sales-files/zz.pdf", "never reached on tick one, a longer file");
    slowFirstCopy(blobs);
    const memory = new MemoryDriveStore();
    const { deps } = setup({ store: memory, blobs });
    deps.store = refusingUpload(memory, "blobs-progress.json");

    await runBackupTick(deps, { budgetMs: 50 });

    const lines = warn.mock.calls.map((call) => call.map(String).join(" "));
    expect(lines.some((line) => line.includes("Error"))).toBe(true);
    expect(lines.join("\n")).not.toContain("cannot edit this file");
    expect(lines.join("\n")).not.toContain("sales-files");
  });

  it.each([
    ["unkeyed", null],
    ["keyed", randomBytes(32)],
  ])("a progress record that cannot be saved does not fail an otherwise healthy %s tick, and the run completes", async (_label, masterKey) => {
    const blobs = new FakeBlobSource();
    blobs.add("sales-files/a.pdf", "copied on tick one!");
    blobs.add("sales-files/zz.pdf", "never reached on tick one, a longer file");
    slowFirstCopy(blobs);
    const memory = new MemoryDriveStore();
    const { deps } = setup({ store: memory, blobs, masterKey });
    deps.store = refusingUpload(memory, "blobs-progress.json");

    const first = await runBackupTick(deps, { budgetMs: 50 });
    expect(first.status).toBe("in-progress");
    expect(paths(memory)).not.toContain(`daily/${RUN1}/blobs-progress.json`);

    blobs.onOpen = null;
    const second = await runBackupTick(deps);
    expect(second).toMatchObject({ status: "complete", skipped: [] });
    expect(manifestOf(memory, RUN1).blobs.count).toBe(3); // a.pdf, the helper's companion b.pdf, and zz.pdf
  });
});

describe("runBackupTick: a keyed vault shows no uploaded file name", () => {
  const SECRET_PATH = "clients/acme/secret-contract.pdf";
  // No "clients" table here, so a path or the manifest can be searched for the planted pathname.
  const ONLY_MEMBERS = { teamMembers: rows(1, "member") };
  const PIECES = ["clients", "acme", "secret", "contract", ".pdf"];

  it("writes pool files whose names hold no part of the pathname, and finds them again by name the next day", async () => {
    const masterKey = randomBytes(32);
    const blobs = new FakeBlobSource();
    blobs.add(SECRET_PATH, "the contract text");
    blobs.add("assets/acme-logo.png", "logo bytes", { store: "assets" });
    const { store, deps, clock } = setup({ tables: ONLY_MEMBERS, blobs, masterKey });

    await runBackupTick(deps);
    const day1Pool = paths(store).filter((p) => p.startsWith("blobs/"));
    expect(day1Pool).toHaveLength(2);
    for (const path of paths(store)) for (const piece of [...PIECES, "acme-logo", ".png"]) expect(path, path).not.toContain(piece);
    for (const path of day1Pool) expect(isEncryptedPoolName(path.split("/").pop()!)).toBe(true);
    const refs = read(store, `daily/${RUN1}/pool-refs.json`).toString("utf8");
    for (const piece of PIECES) expect(refs).not.toContain(piece);

    clock.now = DAY2;
    await runBackupTick(deps);
    expect(blobs.opened.get(SECRET_PATH)).toBe(1);
    expect(paths(store).filter((p) => p.startsWith("blobs/"))).toEqual(day1Pool);
    expect((await verifyRun(store, RUN2, { masterKey, sampleBlobs: 10 })).problems).toEqual([]);
  });

  it("a new data key gives new names; an unkeyed vault keeps the readable ones", async () => {
    const plain = setup({ tables: ONLY_MEMBERS, blobs: (() => { const b = new FakeBlobSource(); b.add(SECRET_PATH, "x"); return b; })() });
    await runBackupTick(plain.deps);
    expect(paths(plain.store)).toContain("blobs/main/clients__acme__secret-contract.pdf__etagclie");

    const names = [];
    for (let i = 0; i < 2; i++) {
      const keyed = setup({ tables: ONLY_MEMBERS, masterKey: randomBytes(32), blobs: (() => { const b = new FakeBlobSource(); b.add(SECRET_PATH, "x"); return b; })() });
      await runBackupTick(keyed.deps);
      names.push(paths(keyed.store).find((p) => p.startsWith("blobs/main/")));
    }
    expect(names[0]).not.toBe(names[1]);
  });

  it("lists a skipped file in the plain manifest without its pathname when keyed, and with it when unkeyed", async () => {
    const make = () => {
      const b = new FakeBlobSource();
      b.add(SECRET_PATH, "small", { size: MAX_BLOB_BYTES + 1 });
      return b;
    };
    const keyed = setup({ tables: ONLY_MEMBERS, masterKey: randomBytes(32), blobs: make() });
    const result = await runBackupTick(keyed.deps);
    expect(result.status).toBe("partial");
    const manifestText = read(keyed.store, `daily/${RUN1}/manifest.json`).toString("utf8");
    for (const piece of PIECES) expect(manifestText).not.toContain(piece);
    const [entry] = manifestOf(keyed.store, RUN1).blobs.skipped;
    expect(entry.pathname).toMatch(/^hidden:[0-9a-f]{16}$/);
    expect(entry.reason).toMatch(/limit/);

    const plain = setup({ tables: ONLY_MEMBERS, blobs: make() });
    await runBackupTick(plain.deps);
    expect(manifestOf(plain.store, RUN1).blobs.skipped[0].pathname).toBe(SECRET_PATH);
  });

  it("keeps the store:main and store:assets entries readable when keyed (they name no file)", async () => {
    const blobs = new FakeBlobSource();
    blobs.listError = new Error("blob outage");
    const { store, deps } = setup({ tables: ONLY_MEMBERS, blobs, masterKey: randomBytes(32) });
    await runBackupTick(deps);
    expect(manifestOf(store, RUN1).blobs.skipped.map((s) => s.pathname)).toEqual(["store:main", "store:assets"]);
  });
});

describe("runBackupTick: options for the chain (startedAt, finish)", () => {
  it("counts the time budget from opts.startedAt, so time spent before the tick is not given again", async () => {
    const blobs = new FakeBlobSource();
    blobs.add("sales-files/a.pdf", "alpha");
    const { deps } = setup({ blobs });

    const result = await runBackupTick(deps, { budgetMs: 10_000, startedAt: Date.now() - 20_000 });

    expect(result.status).toBe("in-progress");
    expect(blobs.opened.get("sales-files/a.pdf")).toBeUndefined();
  });

  it("exports DatabaseHalfTooSlowError with a fixed plain-English message", () => {
    const error = new DatabaseHalfTooSlowError();
    expect(error.name).toBe("DatabaseHalfTooSlowError");
    expect(error.message).toMatch(/database copy did not finish/i);
  });
});

describe("runBackupTick: the function-time contract", () => {
  it("cuts a never-answering copy at 42 s of function time (counted from startedAt) and finalizes right after, leaving room before the 60 s kill", async () => {
    const blobs = new FakeBlobSource();
    blobs.add("sales-files/a.pdf", "alpha");
    blobs.onOpen = () => new Promise<never>(() => undefined);
    const memory = new MemoryDriveStore();
    const { deps } = setup({ store: memory, blobs });
    blobs.onOpen = null;
    expect((await runBackupTick(deps, { budgetMs: 0 })).status).toBe("in-progress"); // the database half is done
    blobs.onOpen = () => new Promise<never>(() => undefined);
    const startedAt = Date.now() - 41_800; // the lease and the writable check took 41.8 s (an extreme case)
    let manifestAt = 0;
    deps.store = new Proxy(memory, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target);
        if (prop === "upload") {
          return (...args: Parameters<MemoryDriveStore["upload"]>) => {
            if (args[1] === "manifest.json") manifestAt = Date.now();
            return target.upload(...args);
          };
        }
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as DriveStore;

    const result = await runBackupTick(deps, { budgetMs: 60_000, graceMs: 0, startedAt });

    expect(result.status).toBe("partial");
    expect(result.skipped).toEqual([{ pathname: "sales-files/a.pdf", reason: "took too long to copy" }]);
    expect(manifestAt - startedAt).toBeGreaterThanOrEqual(42_000);
    expect(manifestAt - startedAt).toBeLessThan(42_000 + 1_500);
  });

  describe("the finalize start-by gate (45 s of function time)", () => {
    /**
     * A first tick does the database half (one file left, so it stays in progress). The next tick lists `source`,
     * and that listing "takes" `listMs` of an injected clock, as a slow Blob or Drive listing would.
     */
    async function lateListing(listMs: number, source: FakeBlobSource) {
      const first = new FakeBlobSource();
      first.add("sales-files/a.pdf", "alpha");
      const { store, deps } = setup({ blobs: first });
      expect((await runBackupTick(deps, { budgetMs: 0 })).status).toBe("in-progress");
      let clock = Date.now();
      vi.spyOn(Date, "now").mockImplementation(() => clock);
      deps.blobs = {
        list: async () => {
          clock += listMs;
          return source.list();
        },
        open: (item) => source.open(item),
      };
      const before = store.files().map((f) => `${f.path}:${f.md5}`);
      return { store, deps, startedAt: clock, before };
    }
    const oneFile = () => {
      const blobs = new FakeBlobSource();
      blobs.add("sales-files/a.pdf", "alpha");
      return blobs;
    };

    it("does not start the finalize past 45 s: nothing left to copy, yet the tick stays in progress, writing nothing and no manifest", async () => {
      const { store, deps, startedAt, before } = await lateListing(45_500, new FakeBlobSource());

      const result = await runBackupTick(deps, { startedAt });

      expect(result).toMatchObject({ status: "in-progress", remaining: 0 });
      expect(paths(store)).not.toContain(`daily/${RUN1}/manifest.json`);
      expect(store.files().map((f) => `${f.path}:${f.md5}`)).toEqual(before);
    });

    it("finalizes as before when the listings end just inside the gate", async () => {
      const { store, deps, startedAt } = await lateListing(44_500, new FakeBlobSource());

      const result = await runBackupTick(deps, { startedAt });

      expect(result.status).toBe("complete");
      expect(paths(store)).toContain(`daily/${RUN1}/manifest.json`);
    });

    it("on the day's last tick (finish), finalizes a partial run only while time allows; past the gate it stays in progress", async () => {
      const late = await lateListing(45_500, oneFile());
      const lateResult = await runBackupTick(late.deps, { startedAt: late.startedAt, finish: true });
      expect(lateResult.status).toBe("in-progress");
      expect(paths(late.store)).not.toContain(`daily/${RUN1}/manifest.json`);
      expect(late.store.files().map((f) => `${f.path}:${f.md5}`)).toEqual(late.before);

      vi.restoreAllMocks();
      const inTime = await lateListing(44_500, oneFile());
      const inTimeResult = await runBackupTick(inTime.deps, { startedAt: inTime.startedAt, finish: true });
      expect(inTimeResult.status).toBe("partial");
      expect(manifestOf(inTime.store, RUN1).blobs.skipped).toEqual([{ pathname: "sales-files/a.pdf", reason: "not copied yet" }]);
    });
  });
});

describe("runBackupTick: the database half, fast and time-boxed", () => {
  /** A store whose part uploads take `delayMs` each, recording how many run at once and the options each got. */
  function slowParts(memory: MemoryDriveStore, delayMs: number) {
    const seen = { inFlight: 0, maxInFlight: 0, partStarts: [] as number[], partOpts: [] as { name: string; knownNew: boolean }[], otherKnownNew: [] as string[] };
    const store = new Proxy(memory, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target);
        if (prop === "upload") {
          return async (...args: Parameters<MemoryDriveStore["upload"]>) => {
            const isPart = args[1].includes(".part-");
            if (isPart) seen.partOpts.push({ name: args[1], knownNew: args[3]?.knownNew === true });
            else if (args[3]?.knownNew) seen.otherKnownNew.push(args[1]);
            if (!isPart) return target.upload(...args);
            seen.partStarts.push(Date.now());
            seen.inFlight += 1;
            seen.maxInFlight = Math.max(seen.maxInFlight, seen.inFlight);
            try {
              await new Promise((resolve) => setTimeout(resolve, delayMs));
              return await target.upload(...args);
            } finally {
              seen.inFlight -= 1;
            }
          };
        }
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as DriveStore;
    return { store, seen };
  }
  const manyTables = () => Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`table${String(i).padStart(2, "0")}`, rows(3, `t${i}`)]));

  it("uploads parts a few at a time (at most 4), with the manifest in the same deterministic order", async () => {
    const memory = new MemoryDriveStore();
    const { deps } = setup({ store: memory, tables: { ...manyTables(), tasks: rows(45000, "task") } });
    const { store, seen } = slowParts(memory, 20);
    deps.store = store;

    const result = await runBackupTick(deps);

    expect(result.status).toBe("complete");
    expect(seen.maxInFlight).toBeGreaterThanOrEqual(2);
    expect(seen.maxInFlight).toBeLessThanOrEqual(4);
    const manifest = manifestOf(memory, RUN1);
    expect(Object.keys(manifest.tables)).toEqual([...Object.keys(manyTables()), "tasks"]);
    expect(manifest.tables.tasks.parts.map((p) => p.file)).toEqual(["tasks.part-0001.json.gz", "tasks.part-0002.json.gz", "tasks.part-0003.json.gz"]);
    expect((await verifyRun(memory, RUN1, { masterKey: null })).problems).toEqual([]);
  });

  it("tells the store a part is new (knownNew) only when this tick made the tables folder", async () => {
    const memory = new MemoryDriveStore();
    const blobs = new FakeBlobSource();
    blobs.add("sales-files/a.pdf", "keeps the first tick in progress");
    const { deps } = setup({ store: memory, blobs });
    const first = slowParts(memory, 0);
    deps.store = first.store;
    await runBackupTick(deps, { budgetMs: 0 });
    expect(first.seen.partOpts.length).toBeGreaterThan(0);
    expect(first.seen.partOpts.every((p) => p.knownNew)).toBe(true);
    expect(first.seen.otherKnownNew).toEqual([]);

    // A redo in the same folder: the parts are already there, so no hint.
    await memory.upload(await memory.ensureFolder(await memory.ensureFolder(memory.rootId, "daily"), RUN1), "db-index.json", Buffer.from("{ not json"));
    const second = slowParts(memory, 0);
    deps.store = second.store;
    await runBackupTick(deps);
    expect(second.seen.partOpts.length).toBeGreaterThan(0);
    expect(second.seen.partOpts.some((p) => p.knownNew)).toBe(false);
  });

  it("on a resumed tick, lists the tables folder once and skips the name lookup only for parts not already there", async () => {
    const memory = new MemoryDriveStore({ canTrash: true });
    const blobs = new FakeBlobSource();
    blobs.add("sales-files/a.pdf", "keeps the first tick in progress");
    const { deps } = setup({ store: memory, blobs });
    await runBackupTick(deps, { budgetMs: 0 });
    const runFolder = await memory.ensureFolder(await memory.ensureFolder(memory.rootId, "daily"), RUN1);
    const tablesFolder = await memory.ensureFolder(runFolder, "tables");
    const clientsPart = (await memory.list(tablesFolder)).find((e) => e.name === "clients.part-0001.json.gz");
    await memory.trash(clientsPart!.id); // one part gone; the db-index broken, so the half is written again
    await memory.upload(runFolder, "db-index.json", Buffer.from("{ not json"));
    deps.snapshot = async () => fakeSnapshot({ ...defaultTables(), tasks: rows(2, "task") }); // and one part never written
    const { store, seen } = slowParts(memory, 0);
    let tablesLists = 0;
    deps.store = new Proxy(store, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target);
        if (prop === "list") {
          return (folderId: string) => {
            if (folderId === tablesFolder) tablesLists += 1;
            return target.list(folderId);
          };
        }
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as DriveStore;

    await runBackupTick(deps);

    expect(tablesLists).toBe(1);
    expect(Object.fromEntries(seen.partOpts.map((p) => [p.name, p.knownNew]))).toEqual({
      "teamMembers.part-0001.json.gz": false,
      "clients.part-0001.json.gz": true,
      "tasks.part-0001.json.gz": true,
    });
  });

  it("stops with DatabaseHalfTooSlowError, writing no marker and no manifest, when the parts cannot finish inside 35 s of function time", async () => {
    const memory = new MemoryDriveStore();
    const { deps } = setup({ store: memory, tables: manyTables() });
    const { store, seen } = slowParts(memory, 100);
    deps.store = store;

    // 150 ms left, 12 parts at 100 ms each, 4 at a time: two rounds start, the third would come too late.
    const error = await runBackupTick(deps, { startedAt: Date.now() - 34_850 }).catch((e: unknown) => e);
    const gaveUpAt = Date.now();

    expect(error).toBeInstanceOf(DatabaseHalfTooSlowError);
    expect(paths(memory)).not.toContain(`daily/${RUN1}/manifest.json`);
    // No new upload starts after the tick gave up (ones already in flight may land), and the marker never appears.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(seen.partStarts.filter((at) => at > gaveUpAt)).toEqual([]);
    expect(seen.partStarts.length).toBeLessThan(Object.keys(manyTables()).length);
    expect(paths(memory)).not.toContain(`daily/${RUN1}/db-index.json`);
  });

  it("stops the same way when one part upload never answers", async () => {
    const memory = new MemoryDriveStore();
    const { deps } = setup({ store: memory });
    deps.store = new Proxy(memory, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target);
        if (prop === "upload") {
          return (...args: Parameters<MemoryDriveStore["upload"]>) => (args[1].startsWith("clients.part-") ? new Promise<never>(() => undefined) : target.upload(...args));
        }
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as DriveStore;

    const error = await runBackupTick(deps, { startedAt: Date.now() - 34_800 }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(DatabaseHalfTooSlowError);
    expect(paths(memory)).not.toContain(`daily/${RUN1}/db-index.json`);
  });
});

describe("runBackupTick: copying pool files two at a time", () => {
  /** open() takes `delayMs` and records how many opens overlap. */
  function overlapping(blobs: FakeBlobSource, delayMs: number) {
    const seen = { now: 0, max: 0 };
    blobs.onOpen = async (_item, content) => {
      seen.now += 1;
      seen.max = Math.max(seen.max, seen.now);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      seen.now -= 1;
      return Readable.from([content]);
    };
    return seen;
  }

  it("copies two small files at once", async () => {
    const blobs = new FakeBlobSource();
    for (const name of ["a", "b", "c", "d"]) blobs.add(`sales-files/${name}.pdf`, `bytes of ${name}`);
    const seen = overlapping(blobs, 40);
    const { store, deps } = setup({ blobs });

    const result = await runBackupTick(deps);

    expect(result.status).toBe("complete");
    expect(seen.max).toBe(2);
    expect(manifestOf(store, RUN1).blobs.count).toBe(4);
  });

  it("never holds two files in /tmp at once when together they pass the temp-bytes limit", async () => {
    const blobs = new FakeBlobSource();
    // Declared sizes of 160 MB each (the bytes do not match, so each copy fails its size check: only the overlap matters here).
    blobs.add("sales-files/big-1.mov", "x", { size: 160 * 1024 * 1024 });
    blobs.add("sales-files/big-2.mov", "y", { size: 160 * 1024 * 1024 });
    const seen = overlapping(blobs, 40);
    const { deps } = setup({ blobs });

    await runBackupTick(deps);

    expect(seen.max).toBe(1);
  });

  it("a copy phase that began late does not give the run up when its first files fail (M1)", async () => {
    const blobs = new FakeBlobSource();
    for (const name of ["a", "b", "c"]) blobs.add(`sales-files/${name}.pdf`, `bytes of ${name}`);
    blobs.onOpen = async () => {
      await new Promise((resolve) => setTimeout(resolve, 150));
      throw new Error("blob read failed");
    };
    const { deps } = setup({ blobs });
    expect((await runBackupTick(deps, { budgetMs: 0 })).status).toBe("in-progress"); // the database half first

    const result = await runBackupTick(deps, { budgetMs: 40_000, startedAt: Date.now() - 39_900 });

    expect(result.status).toBe("in-progress");
    expect(result.remaining).toBe(3);
  });

  it("an early copy phase whose every tried file fails still gives up and finishes partial", async () => {
    const blobs = new FakeBlobSource();
    for (const name of ["a", "b", "c"]) blobs.add(`sales-files/${name}.pdf`, `bytes of ${name}`);
    blobs.onOpen = async () => {
      await new Promise((resolve) => setTimeout(resolve, 150));
      throw new Error("blob read failed");
    };
    const { deps } = setup({ blobs });

    const result = await runBackupTick(deps, { budgetMs: 100 });

    expect(result.status).toBe("partial");
  });

  it("two plaintext blobs whose pool names collide in one tick get different names (M5)", async () => {
    const blobs = new FakeBlobSource();
    blobs.add("a/b.pdf", "first file", { etag: '"abcdef12-one"' });
    blobs.add("a__b.pdf", "second file", { etag: '"abcdef12-two"' });
    const { store, deps } = setup({ blobs });

    const result = await runBackupTick(deps);

    expect(result.status).toBe("complete");
    const entries = gunzipJson<BlobIndexEntry[]>(read(store, `daily/${RUN1}/blobs-index.json.gz`));
    expect(new Set(entries.map((e) => e.driveFileName)).size).toBe(2);
    for (const entry of entries) {
      expect(sha256Hex(read(store, `blobs/main/${entry.driveFileName}`))).toBe(entry.sha256);
    }
    expect((await verifyRun(store, RUN1, { masterKey: null, sampleBlobs: 10 })).problems).toEqual([]);
  });
});

describe("runBackupTick: finish (the day's last tick)", () => {
  function threeFiles() {
    const blobs = new FakeBlobSource();
    for (const name of ["a", "b", "c"]) blobs.add(`clients/acme/${name}.pdf`, `bytes of ${name}`);
    return blobs;
  }

  it("lists every file it could not copy as \"not copied yet\" and finalizes a partial, restorable run", async () => {
    const { store, deps } = setup({ blobs: threeFiles() });
    expect((await runBackupTick(deps, { budgetMs: 0 })).status).toBe("in-progress");

    const result = await runBackupTick(deps, { budgetMs: 0, finish: true });

    expect(result.status).toBe("partial");
    expect(result.skipped.map((s) => [s.pathname, s.reason])).toEqual(["a", "b", "c"].map((n) => [`clients/acme/${n}.pdf`, "not copied yet"]));
    const manifest = manifestOf(store, RUN1);
    expect(manifest.status).toBe("partial");
    expect(manifest.blobs.count).toBe(0);
    expect((await verifyRun(store, RUN1, { masterKey: null })).problems).toEqual([]);
    // Tomorrow's run reuses nothing it did not copy, and copies them then.
  });

  it("keeps what this tick did copy, and hides the names of the rest when keyed", async () => {
    const masterKey = randomBytes(32);
    const blobs = threeFiles();
    const { store, deps } = setup({ blobs, masterKey, tables: { teamMembers: rows(1, "member") } });
    expect((await runBackupTick(deps, { budgetMs: 0 })).status).toBe("in-progress");
    // Two copy at once and take longer than the budget, so the third is never tried.
    blobs.onOpen = async (_item, content) => {
      await new Promise((resolve) => setTimeout(resolve, 120));
      return Readable.from([content]);
    };

    const result = await runBackupTick(deps, { budgetMs: 50, finish: true });

    expect(result.status).toBe("partial");
    const manifest = manifestOf(store, RUN1);
    expect(manifest.blobs.count).toBe(2);
    expect(manifest.blobs.skipped).toEqual([{ pathname: expect.stringMatching(/^hidden:[0-9a-f]{16}$/), reason: "not copied yet" }]);
    expect(read(store, `daily/${RUN1}/manifest.json`).toString("utf8")).not.toContain("acme");
    expect((await verifyRun(store, RUN1, { masterKey, sampleBlobs: 10 })).problems).toEqual([]);
  });

  it("without finish, the same tick stays in progress as before", async () => {
    const { deps } = setup({ blobs: threeFiles() });
    expect((await runBackupTick(deps, { budgetMs: 0 })).status).toBe("in-progress");
    const result = await runBackupTick(deps, { budgetMs: 0 });
    expect(result).toMatchObject({ status: "in-progress", remaining: 3, skipped: [] });
  });
});

describe("runBackupTick: a locked pool file's sealed sha256", () => {
  it("is not trusted when the box, though bound to this file, holds a sha256 the keyed property does not match", async () => {
    const masterKey = randomBytes(32);
    const blobs = new FakeBlobSource();
    blobs.add("sales-files/a.pdf", "payload bytes");
    const { store, deps, clock } = setup({ blobs, masterKey });
    await runBackupTick(deps);
    const dataKey = openVaultKey(masterKey, manifestOf(store, RUN1).encryption as EncryptionInfo);
    const folder = await store.ensureFolder(await store.ensureFolder(store.rootId, "blobs"), "main");
    const [file] = await poolEntries(store, "main");
    const forged = sealSha(dataKey, "main", file.name, sha256Hex("something else"));
    await store.upload(folder, file.name, read(store, `blobs/main/${file.name}`), { appProperties: { ...file.appProperties, sha256Box: forged } });

    clock.now = DAY2;
    await runBackupTick(deps);

    expect(blobs.opened.get("sales-files/a.pdf")).toBe(2);
  });
});

describe("runBackupTick: a vault key file that is doubled or appears mid-tick (M2)", () => {
  it("stops, writing nothing, when the root holds two vault-key.json files that differ", async () => {
    const masterKey = randomBytes(32);
    const { store, deps, clock } = setup({ masterKey });
    await runBackupTick(deps);
    const other = JSON.parse(read(store, "vault-key.json").toString("utf8")) as { formatVersion: number; encryption: EncryptionInfo };
    addDuplicate(store, store.rootId, "vault-key.json", Buffer.from(JSON.stringify({ ...other, encryption: { ...other.encryption, keyId: "another-key" } })));
    const before = store.files().map((f) => `${f.path}:${f.md5}`);

    clock.now = DAY2;
    const error = await runBackupTick(deps).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(DuplicateVaultKeyError);
    expect((error as Error).message).toMatch(/more than one vault-key\.json/);
    expect(store.files().map((f) => `${f.path}:${f.md5}`)).toEqual(before);
  });

  it("uses a doubled vault-key.json whose copies are byte-identical as the one key, deleting neither", async () => {
    const masterKey = randomBytes(32);
    const blobs = new FakeBlobSource();
    blobs.add("sales-files/a.pdf", "alpha");
    const { store, deps, clock } = setup({ masterKey, blobs });
    await runBackupTick(deps);
    const keyBytes = read(store, "vault-key.json");
    addDuplicate(store, store.rootId, "vault-key.json", keyBytes);

    clock.now = DAY2;
    const result = await runBackupTick(deps);

    expect(result.status).toBe("complete");
    expect(store.files().filter((f) => f.path === "vault-key.json").map((f) => f.bytes.equals(keyBytes))).toEqual([true, true]);
    expect(manifestOf(store, RUN2).encryption).toEqual(manifestOf(store, RUN1).encryption);
    expect(blobs.opened.get("sales-files/a.pdf")).toBe(1); // the pool file is reused under the same key
    expect((await verifyRun(store, RUN2, { masterKey })).problems).toEqual([]);
  });

  describe("a doubled vault-key.json whose second copy cannot be read", () => {
    const failures: [string, (id: string) => Error][] = [
      ["a 403-like refusal", (id) => Object.assign(new Error(`The user does not have sufficient permissions for file ${id}.`), { code: 403, errors: [{ reason: "appNotAuthorizedToFile" }] })],
      ["a timeout", (id) => Object.assign(new Error(`ETIMEDOUT while downloading ${id}`), { code: "ETIMEDOUT" })],
      // The Google store's own error (names no file): kept as it is, so the alert still says Drive did not answer.
      ["the Google store's own error", () => Object.assign(new Error("Google Drive could not be reached (TimeoutError)."), { name: "DriveHttpError" })],
    ];
    for (const [label, makeError] of failures) {
      it(`fails closed on ${label}: writes nothing, says no key mismatch, names no file id`, async () => {
        const masterKey = randomBytes(32);
        const blobs = new FakeBlobSource();
        blobs.add("sales-files/a.pdf", "alpha");
        const { store, deps, clock } = setup({ masterKey, blobs });
        await runBackupTick(deps);
        addDuplicate(store, store.rootId, "vault-key.json", read(store, "vault-key.json"));
        const keyIds = (await store.list(store.rootId)).filter((e) => e.name === "vault-key.json").map((e) => e.id);
        expect(keyIds).toHaveLength(2);
        deps.store = new Proxy(store, {
          get(target, prop) {
            const value = Reflect.get(target, prop, target);
            if (prop === "download") {
              return (id: string) => (id === keyIds[1] ? Promise.reject(makeError(id)) : target.download(id));
            }
            return typeof value === "function" ? value.bind(target) : value;
          },
        }) as DriveStore;
        const before = store.files().map((f) => `${f.path}:${f.md5}`);

        clock.now = DAY2;
        const error = await runBackupTick(deps).catch((e: unknown) => e);

        expect(error).toBeInstanceOf(Error);
        expect(error).not.toBeInstanceOf(DuplicateVaultKeyError);
        expect((error as Error).message).not.toMatch(/more than one|not the same/);
        if (label.startsWith("the Google")) expect((error as Error).name).toBe("DriveHttpError");
        for (const id of keyIds) expect((error as Error).message).not.toContain(id);
        expect(store.files().map((f) => `${f.path}:${f.md5}`)).toEqual(before);
        expect(paths(store).some((p) => p.startsWith(`daily/${RUN2}`))).toBe(false);
      });
    }
  });

  it("does not write its new key when another vault-key.json appeared just before (another backup's key)", async () => {
    const memory = new MemoryDriveStore();
    const theirs = Buffer.from(JSON.stringify({ formatVersion: 1, note: "another backup's key" }));
    let rootLists = 0;
    const racing = new Proxy(memory, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target);
        if (prop === "list") {
          return async (folderId: string) => {
            if (folderId === target.rootId && ++rootLists === 2) await target.upload(target.rootId, "vault-key.json", theirs);
            return target.list(folderId);
          };
        }
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as DriveStore;
    const { deps } = setup({ store: memory, masterKey: randomBytes(32) });
    deps.store = racing;

    const error = await runBackupTick(deps).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(DriveIntegrityError);
    expect((error as Error).message).toMatch(/appeared/);
    expect(read(memory, "vault-key.json").equals(theirs)).toBe(true);
    expect(paths(memory).some((p) => p.startsWith("daily/"))).toBe(false);
  });
});
