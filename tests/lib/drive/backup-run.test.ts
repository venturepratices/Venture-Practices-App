import { randomBytes } from "node:crypto";
import { readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { Readable } from "node:stream";

import { afterEach, describe, expect, it, vi } from "vitest";

// The real createDatabaseSnapshot() is used in one test below, with prisma
// answering every findMany with no rows. The Blob SDK is never reached.
vi.mock("@/lib/prisma", () => ({
  prisma: new Proxy({}, { get: () => ({ findMany: async () => [] }) }),
}));
vi.mock("@vercel/blob", () => ({ put: vi.fn(), list: vi.fn(), del: vi.fn() }));

import {
  DriveAccessError,
  EncryptionKeyMissingError,
  MAX_BLOB_BYTES,
  README_FILE,
  WrongKeyError,
  runBackupTick,
  type BackupTickDeps,
} from "@/lib/drive/backup-run";
import {
  TamperedError,
  aadBlobIndex,
  aadPart,
  aadPoolFile,
  decryptBuffer,
  keyIdOf,
  openVaultKey,
  parseVaultKeyFile,
} from "@/lib/drive/crypto";
import { OMITTED_TABLES, gunzipJson, gzipJson, parseManifest, poolFileName, sha256Hex } from "@/lib/drive/format";
import { MemoryDriveStore } from "@/lib/drive/memory-store";
import type { BlobIndexEntry, EncryptionInfo, Manifest } from "@/lib/drive/types";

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
      snapshotVersion: 3,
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
    expect(file.appProperties).toEqual({ sha256: sha256Hex("alpha bytes"), etag: pdf.etag });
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

  it("skips a 600 MB file without ever opening it", async () => {
    const blobs = new FakeBlobSource();
    blobs.add("videos/huge.mov", "tiny stand-in", { size: 600 * 1024 * 1024 });
    const { deps } = setup({ blobs });

    const result = await runBackupTick(deps);

    expect(MAX_BLOB_BYTES).toBe(500 * 1024 * 1024);
    expect(result.status).toBe("partial");
    expect(result.skipped).toEqual([{ pathname: "videos/huge.mov", reason: expect.stringMatching(/500 MB/) }]);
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
    const blobs = new FakeBlobSource();
    for (const name of ["a", "b", "c"]) blobs.add(`sales-files/${name}.pdf`, `content ${name}`);
    blobs.onOpen = async () => {
      await new Promise((resolve) => setTimeout(resolve, 300));
      throw new Error("slow failure");
    };
    const { store, deps } = setup({ blobs });

    const result = await runBackupTick(deps, { budgetMs: 500 });

    expect(result.status).toBe("partial");
    expect(result.skipped.map((s) => s.pathname).sort()).toEqual(["sales-files/a.pdf", "sales-files/b.pdf", "sales-files/c.pdf"]);
    expect(result.skipped.filter((s) => /not copied/.test(s.reason))).toHaveLength(2);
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

  it("copies a file again when only the end of its etag changed, so the pool file name stays the same", async () => {
    const blobs = new FakeBlobSource();
    blobs.add("sales-files/a.pdf", "version one!!", { etag: '"abcdef12-first"' });
    const { store, deps, clock } = setup({ blobs });
    await runBackupTick(deps);
    const [before] = await poolEntries(store, "main");

    blobs.replace("sales-files/a.pdf", "version two!!", '"abcdef12-second"');
    clock.now = DAY2;
    await runBackupTick(deps);

    const after = await poolEntries(store, "main");
    expect(after.map((e) => e.name)).toEqual([before.name]);
    expect(after[0].appProperties.etag).toBe('"abcdef12-second"');
    expect(read(store, `blobs/main/${before.name}`).toString("utf8")).toBe("version two!!");
    expect(blobs.opened.get("sales-files/a.pdf")).toBe(2);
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

describe("runBackupTick: Drive refusing the writes", () => {
  it("turns a storage quota or permission error into plain English about Shared Drives and Contributor", async () => {
    const { store, deps } = setup();
    const quota = Object.assign(new Error("The user's Drive storage quota has been exceeded."), {
      code: 403,
      errors: [{ reason: "storageQuotaExceeded" }],
    });
    store.failNth("upload", 1, quota);

    const error = await runBackupTick(deps).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(DriveAccessError);
    expect((error as Error).message).toMatch(/Shared Drive/);
    expect((error as Error).message).toMatch(/Contributor/);
    expect((error as Error).cause).toBe(quota);
    expect(paths(store)).toEqual([]);
  });

  it("does not turn a rate-limit 403 into a permissions message", async () => {
    const { store, deps } = setup();
    store.failNth("upload", 1, Object.assign(new Error("Rate Limit Exceeded"), { code: 403, errors: [{ reason: "userRateLimitExceeded" }] }));
    const error = await runBackupTick(deps).catch((e: unknown) => e);
    expect(error).not.toBeInstanceOf(DriveAccessError);
    expect((error as Error).message).toBe("Rate Limit Exceeded");
  });

  it("stops the whole run on a permission error in a pool upload instead of skipping every file", async () => {
    const blobs = new FakeBlobSource();
    blobs.add("sales-files/a.pdf", "alpha");
    blobs.add("sales-files/b.pdf", "bravo");
    const { store, deps } = setup({ blobs });
    store.failNth("upload", 5, Object.assign(new Error("forbidden"), { code: 403, errors: [{ reason: "forbidden" }] }));

    await expect(runBackupTick(deps)).rejects.toBeInstanceOf(DriveAccessError);
    expect(paths(store)).not.toContain(`daily/${RUN1}/manifest.json`);
  });

  it("refuses a file Drive says it stored with a different checksum", async () => {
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

    await expect(runBackupTick(deps)).rejects.toThrow(/incorrectly/);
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
      const name = poolFileName(item);
      const stored = read(store, `blobs/${item.store}/${name}`);
      const entry = entries.find((e) => e.pathname === item.pathname)!;
      expect(stored.toString("utf8")).not.toBe(content);
      expect(stored.length).toBe(content.length);
      expect(entry.crypt).toBeDefined();
      expect(entry.sha256).toBe(sha256Hex(content));
      expect(decryptBuffer(dataKey, stored, entry.crypt!, aadPoolFile(item.store, name)).toString("utf8")).toBe(content);
    }
  });

  it("keeps the nonce, tag and plaintext hash in the pool file's properties, each short enough for Drive", async () => {
    const masterKey = randomBytes(32);
    const blobs = new FakeBlobSource();
    const pdf = blobs.add("sales-files/a.pdf", "payload bytes");
    const { store, deps } = setup({ blobs, masterKey });
    await runBackupTick(deps);

    const [file] = await poolEntries(store, "main");
    expect(Object.keys(file.appProperties).sort()).toEqual(["etag", "nonce", "sha256", "tag"]);
    expect(file.appProperties.sha256).toBe(sha256Hex("payload bytes"));
    expect(file.appProperties.etag).toBe(pdf.etag);
    for (const [key, value] of Object.entries(file.appProperties)) expect(Buffer.byteLength(key) + Buffer.byteLength(value)).toBeLessThan(124);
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
    const stored = read(store, `blobs/main/${poolFileName(first)}`);

    expect(() => decryptBuffer(dataKey, stored, firstEntry.crypt!, aadPoolFile("main", poolFileName(second)))).toThrow(TamperedError);
    expect(() => decryptBuffer(dataKey, stored, firstEntry.crypt!, aadPoolFile("assets", poolFileName(first)))).toThrow(TamperedError);
    expect(() => decryptBuffer(dataKey, stored, firstEntry.crypt!, aadPoolFile("main", poolFileName(first)))).not.toThrow();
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
