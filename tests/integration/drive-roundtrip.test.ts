import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import type { PrismaClient } from "../../src/generated/prisma/client";
import { type BackupTickDeps, EncryptionKeyMissingError, VaultKeyMissingError, runBackupTick } from "@/lib/drive/backup-run";
import { VAULT_KEY_FILE, WrongKeyError, createVaultKey, openVaultKey, parseMasterKey } from "@/lib/drive/crypto";
import { MANIFEST_FILE, OMITTED_TABLES, dateKey, sha256Hex } from "@/lib/drive/format";
import { LocalFolderStore } from "@/lib/drive/local-folder-store";
import { MemoryDriveStore } from "@/lib/drive/memory-store";
import { mirrorTick } from "@/lib/drive/mirror";
import { dataKeyId, poolStoredName } from "@/lib/drive/pool-copy";
import {
  BackupIntegrityError,
  UnencryptedBackupError,
  assertSafeTarget,
  loadSnapshot,
  readBlobIndex,
  resolveRun,
  restoreBlobs,
  verifyRun,
} from "@/lib/drive/restore";
import { listRuns } from "@/lib/drive/runs";
import { KEEP_DAILY, MAX_TRASH_DAILY, NEWEST_DAILY_FLOOR, applyRetention, planRetention } from "@/lib/drive/retention";
import type { BlobIndexEntry, DriveStore, Manifest } from "@/lib/drive/types";
import type { DatabaseSnapshot } from "@/lib/backup";
import { CURRENT_SNAPSHOT_VERSION, SNAPSHOT_TABLE_KEYS, countTables, restoreSnapshot } from "@/lib/restore-snapshot";

import { BlobFixtureSource, type BlobFixture, buildBlobFixtures, makeBlobFixture, recordingTarget } from "./helpers/blob-fixtures";
import { TABLE_DELEGATES, compareTables, tableDigests } from "./helpers/compare";
import { type ScratchDatabase, createScratchClient, createScratchDatabase } from "./helpers/scratch-db";
import { type SeedFacts, seedSourceDatabase } from "./helpers/seed";
import { cloneStore, editManifest, fingerprint, flipByte, locate, readableIn, trashFile, writeStoreToDir } from "./helpers/stores";

/**
 * The proof that an encrypted Drive backup can really be restored: a real
 * Postgres source database, seeded with awkward data, is backed up with the
 * REAL createDatabaseSnapshot and runBackupTick into an in-memory Drive, and
 * then restored into brand new, really migrated databases through the real
 * loadSnapshot and restoreSnapshot. Every table is compared row by row.
 *
 * Gate: runs only when INTEGRATION_DATABASE_URL is set; without it this file is
 * skipped and prints nothing, so `npm test` stays fast and green.
 *
 * How to run it locally (no Docker needed), from the project root:
 *   npx prisma dev --detach --name vault-roundtrip
 *   npx prisma dev ls                      (shows the server's connection URL)
 *   INTEGRATION_DATABASE_URL="postgres://postgres:postgres@localhost:<port>/template1?sslmode=disable" \
 *     npx vitest run tests/integration/drive-roundtrip.test.ts
 *   npx prisma dev rm vault-roundtrip      (afterwards)
 * CI runs it against a postgres:16 service (see the restore-roundtrip job in .github/workflows/ci.yml).
 *
 * INTEGRATION_DATABASE_URL must be the admin URL of a THROWAWAY local server. Every
 * "database" the test uses is a uniquely named schema inside it (the one thing both a
 * real Postgres and Prisma's local server support), migrated with the REAL
 * `prisma migrate deploy`, and dropped at the end. No real credential is ever read.
 * Prisma's migrate takes a lock that is shared by the whole database, so two runs of this file
 * must not use the same server at the same time (start a second `prisma dev` server for a second run).
 */

const ADMIN_URL = process.env.INTEGRATION_DATABASE_URL;

const NOW = new Date("2026-12-03T06:00:00.000Z");
const RUN_ID = "2026-12-03";
const DAY_MS = 24 * 60 * 60 * 1000;
/**
 * The tick budget (40 s by default) also counts the database snapshot, so on a slow runner the default could
 * split one run over two ticks and make "the last upload" a different upload. A budget far above it keeps a run
 * in one tick. (The copy of a single file keeps its own 44 s cap from the start of the tick; that is code under test.)
 */
const ONE_TICK = { budgetMs: 120_000 };
/** Migrating a schema and reading every table takes a while on a slow machine; vitest's hook default is 10 seconds. */
const SLOW = 600_000;
/** Never connected to: only compared with the restore target, to prove the "same database as DATABASE_URL" refusal. */
const OTHER_LIVE_URL = "postgresql://live_user:live_pw@live-db.invalid:5432/live";

describe.skipIf(!ADMIN_URL)("encrypted Drive backup: real Postgres round trip", { timeout: 900_000 }, () => {
  let sourceDb: PrismaClient;
  let seed: SeedFacts;
  let blobs: ReturnType<typeof buildBlobFixtures>;
  let masterKey: Buffer;
  let wrongKey: Buffer;
  let createDatabaseSnapshot: (now?: Date) => Promise<DatabaseSnapshot>;
  let runCli: typeof import("../../scripts/restore-from-drive-backup").runCli;

  /** The main vault: one complete, encrypted run of the seeded database. */
  let mainStore: MemoryDriveStore;
  let mainUploaded = 0;
  /** Every table the backup covers (the manifest's keys), read once the vault exists. */
  let tableKeys: string[] = [];
  /** The first restored copy (assertion 2), made on first use and reused by the checks that need a populated target. */
  let restoredCopy: Promise<{ scratch: ScratchDatabase; db: PrismaClient; result: Awaited<ReturnType<typeof restoreSnapshot>> }> | null = null;

  const scratches: ScratchDatabase[] = [];
  const clients: PrismaClient[] = [];
  const tempDirs: string[] = [];

  async function newDatabase(): Promise<{ scratch: ScratchDatabase; db: PrismaClient }> {
    const scratch = await createScratchDatabase(ADMIN_URL as string);
    scratches.push(scratch);
    const db = createScratchClient(scratch.url);
    clients.push(db);
    return { scratch, db };
  }

  function backupDeps(store: DriveStore, key: Buffer | null, now: Date = NOW, blobSource = blobs.source): BackupTickDeps {
    return { store, snapshot: () => createDatabaseSnapshot(now), blobs: blobSource, commitSha: "0123abc", now: () => now, masterKey: key };
  }

  /**
   * Ticks until the run is no longer in progress. `uploaded` is the total over every tick of this call
   * (a tick reports only its own), so it is the number of uploads a whole run makes however it was split.
   */
  async function finishRun(deps: BackupTickDeps, opts: { runId?: string } = {}) {
    let result = await runBackupTick(deps, { ...ONE_TICK, ...opts });
    let uploaded = result.uploaded;
    for (let i = 0; i < 5 && result.status === "in-progress"; i++) {
      result = await runBackupTick(deps, { ...ONE_TICK, ...opts });
      uploaded += result.uploaded;
    }
    return { ...result, uploaded };
  }

  /** The real library path: resolve, check every file, open it, restore it into `db`. */
  async function restoreRows(store: DriveStore, ref: string, key: Buffer | null, db: PrismaClient) {
    const run = await resolveRun(store, ref);
    const { snapshot } = await loadSnapshot(store, run, { masterKey: key });
    const result = await restoreSnapshot(db, snapshot);
    return { run, result };
  }

  function restored() {
    restoredCopy ??= (async () => {
      const target = await newDatabase();
      const { result } = await restoreRows(mainStore, "latest", masterKey, target.db);
      return { ...target, result };
    })();
    return restoredCopy;
  }

  /**
   * Every table of `db` equals the source, apart from the two differences the restore is MEANT to make.
   * Exact for a brand new target: no migration trigger writes history rows (the only trigger raises on
   * update, delete and truncate), so a restore that adds or duplicates Sales history rows must show.
   * `populatedTarget` is only for a target that already held history (the log is never wiped, so it may
   * hold MORE rows than the backup: "at least the backup's rows" is then a correct restore).
   */
  async function expectSameAsSource(db: PrismaClient, opts: { populatedTarget?: boolean } = {}) {
    expect(tableKeys.length, "the comparison covers every table of the backup").toBeGreaterThan(70);
    const problems = await compareTables(sourceDb, db, tableKeys, {
      // Bot keys come back turned off and must be rotated before use.
      transformSource: { botTokens: (rows) => rows.map((row) => ({ ...row, enabled: false, mustRotate: true })) },
      ...(opts.populatedTarget ? { atLeast: ["salesAuditLogs"] } : {}),
    });
    expect(problems, problems.join("\n")).toEqual([]);
  }

  beforeAll(async () => {
    masterKey = parseMasterKey(randomBytes(32).toString("base64")) as Buffer;
    wrongKey = parseMasterKey(randomBytes(32).toString("base64")) as Buffer;

    // The source database: really migrated, then seeded through Prisma.
    sourceDb = (await newDatabase()).db;
    blobs = buildBlobFixtures();
    seed = await seedSourceDatabase(sourceDb, blobs);

    // createDatabaseSnapshot() reads the module-level prisma client: point it at the source database.
    vi.doMock("@/lib/prisma", () => ({ prisma: sourceDb }));
    ({ createDatabaseSnapshot } = await import("@/lib/backup"));
    ({ runCli } = await import("../../scripts/restore-from-drive-backup"));

    mainStore = new MemoryDriveStore();
    const result = await finishRun(backupDeps(mainStore, masterKey));
    expect(result.status).toBe("complete");
    mainUploaded = result.uploaded;
    tableKeys = Object.keys((await resolveRun(mainStore, "latest")).manifest.tables).sort();
  }, SLOW);

  afterAll(async () => {
    vi.doUnmock("@/lib/prisma");
    await Promise.allSettled(clients.map((client) => client.$disconnect()));
    await Promise.allSettled(scratches.map((scratch) => scratch.drop()));
    await Promise.allSettled(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
  }, SLOW);

  // -------------------------------------------------------------------------
  it("1. the manifest rows equal the live counts and nothing stored shows a table value", async () => {
    const run = await resolveRun(mainStore, "latest");
    const manifest = run.manifest;
    expect(manifest.status).toBe("complete");
    expect(manifest.encryption).not.toBe("none");
    expect(manifest.omittedTables).toEqual([...OMITTED_TABLES]);

    const live = await countTables(sourceDb);
    expect(tableKeys).toEqual(
      Object.keys(live)
        .filter((key) => !OMITTED_TABLES.includes(key))
        .sort()
    );
    // The restore holds a backup of the current version to exactly this table list; a real backup must meet it.
    expect(manifest.snapshotVersion).toBe(CURRENT_SNAPSHOT_VERSION);
    expect(tableKeys).toEqual(SNAPSHOT_TABLE_KEYS.filter((key) => !OMITTED_TABLES.includes(key)).sort());
    // The comparison helper knows every table the snapshot has (plus the two left out), and no other.
    expect([...tableKeys, ...OMITTED_TABLES].sort()).toEqual(Object.keys(TABLE_DELEGATES).sort());
    for (const [table, entry] of Object.entries(manifest.tables)) {
      expect(entry.rows, `manifest rows of ${table}`).toBe(live[table]);
      expect(
        entry.parts.reduce((sum, part) => sum + part.rows, 0),
        `part rows of ${table}`
      ).toBe(live[table]);
    }

    // The seed really covers the database: only the tables it declares unseeded are empty.
    const empty = tableKeys.filter((key) => live[key] === 0).sort();
    expect(empty).toEqual([...seed.unseededTables].sort());
    expect(live.sessions).toBeGreaterThan(0);
    expect(live.verificationTokens).toBeGreaterThan(0);
    expect(manifest.tables.sessions).toBeUndefined();
    expect(manifest.tables.verificationTokens).toBeUndefined();

    expect(manifest.blobs.count).toBe(blobs.items.length);
    expect(manifest.blobs.totalBytes).toBe(blobs.items.reduce((sum, f) => sum + f.bytes.length, 0));
    expect(manifest.blobs.skipped).toEqual([]);

    // The check that follows can see a value when one is there (a plaintext part would show it).
    expect(readableIn(gzipSync(JSON.stringify([{ email: seed.secretNeedles[0] }])), seed.secretNeedles[0])).toBe(true);

    // No stored file, the manifest and the key file included, shows a real table value or a key.
    const files = mainStore.files();
    expect(files.length).toBeGreaterThan(80);
    const dataKey = openVaultKey(masterKey, manifest.encryption as Exclude<typeof manifest.encryption, "none">);
    const secrets = [...seed.secretNeedles, masterKey.toString("base64"), dataKey.toString("base64")];
    for (const file of files) {
      for (const needle of secrets) expect(readableIn(file.bytes, needle), `${file.path} shows "${needle.slice(0, 12)}..."`).toBe(false);
    }

    // Every table part and the blob index are locked, and so is every file in the pool.
    for (const entry of Object.values(manifest.tables).flatMap((t) => t.parts)) expect(entry.crypt).toBeDefined();
    expect(manifest.blobs.index?.crypt).toBeDefined();
    const index = await readBlobIndex(mainStore, run, { masterKey });
    expect(index).toHaveLength(blobs.items.length);
    for (const entry of index) {
      expect(entry.driveFileName.endsWith(`.${dataKeyId(dataKey)}.enc`), entry.driveFileName).toBe(true);
      expect(entry.crypt).toBeDefined();
      const stored = mainStore.files().find((f) => f.path === `blobs/${entry.store}/${entry.driveFileName}`);
      expect(stored, entry.driveFileName).toBeDefined();
      expect(stored?.size).toBe(entry.size);
      const original = blobs.byPathname(entry.pathname);
      expect(entry.sha256).toBe(original.sha256);
      if (original.bytes.length >= 64) expect(stored?.bytes.includes(original.bytes.subarray(0, 64))).toBe(false);
    }
  });

  // -------------------------------------------------------------------------
  it("2. every table of a brand new database restored from the vault equals the source", async () => {
    const copy = await restored();

    expect(copy.result.mismatches).toEqual([]);
    expect(copy.result.warnings.join(" ")).toMatch(/Bot keys were restored turned off/);

    await expectSameAsSource(copy.db);

    // The two expected differences, asserted on their own.
    const sourceTokens = await sourceDb.botToken.findMany();
    expect(sourceTokens.length).toBeGreaterThan(0);
    expect(sourceTokens.every((t) => t.enabled && !t.mustRotate)).toBe(true);
    const restoredTokens = await copy.db.botToken.findMany();
    expect(restoredTokens).toHaveLength(sourceTokens.length);
    expect(restoredTokens.every((t) => t.enabled === false && t.mustRotate === true)).toBe(true);

    expect(await sourceDb.session.count(), "source sessions").toBeGreaterThan(0);
    expect(await copy.db.session.count(), "restored sessions").toBe(0);
    expect(await sourceDb.verificationToken.count(), "source verification tokens").toBeGreaterThan(0);
    expect(await copy.db.verificationToken.count(), "restored verification tokens").toBe(0);
  });

  // -------------------------------------------------------------------------
  it("3. restoreBlobs gives byte-identical files and rewrites the asset links", async () => {
    const copy = await restored();
    const run = await resolveRun(mainStore, "latest");
    const main = recordingTarget("main");
    const assets = recordingTarget("assets");

    const result = await restoreBlobs(mainStore, run, { main: main.target, assets: assets.target }, { masterKey, prisma: copy.db });
    expect(result.problems).toEqual([]);
    expect(result.put).toBe(blobs.items.length);

    for (const fixture of blobs.items) {
      const target = fixture.item.store === "main" ? main : assets;
      const received = target.received.get(fixture.item.pathname);
      expect(received, `${fixture.item.store}/${fixture.item.pathname} was put`).toBeDefined();
      expect(received?.length).toBe(fixture.bytes.length);
      expect(sha256Hex(received as Buffer)).toBe(fixture.sha256);
    }
    // The empty file and the one byte file made it too.
    expect(main.received.get(blobs.paths.empty)?.length).toBe(0);
    expect(main.received.get(blobs.paths.one)?.length).toBe(1);

    // The asset version that pointed at the old store now points at the new one; the link to nothing is untouched.
    expect(result.rewritten).toBe(1);
    const versions = await copy.db.assetVersion.findMany({ orderBy: { id: "asc" } });
    const linked = versions.filter((v) => v.blobUrl !== null);
    expect(linked.map((v) => v.blobUrl)).toEqual([assets.urlFor(blobs.paths.asset)]);
    expect(versions.some((v) => v.blobUrl === null && v.externalUrl !== null)).toBe(true);

    // Sales files point at a pathname, not a URL: every one of them is a file the restore put back.
    const salesFiles = await copy.db.salesFile.findMany();
    expect(salesFiles.length).toBeGreaterThanOrEqual(3);
    for (const file of salesFiles) {
      expect(main.received.has(file.blobPathname), file.blobPathname).toBe(true);
      expect(sha256Hex(main.received.get(file.blobPathname) as Buffer)).toBe(file.sha256);
    }
  });

  // -------------------------------------------------------------------------
  it("4. a backup killed part way has no manifest, cannot be restored, and resumes to a restorable run", async () => {
    // Killed on the 10th upload (inside the table parts).
    const store = new MemoryDriveStore();
    store.failNth("upload", 10, new Error("simulated crash on the 10th upload"));
    const deps = backupDeps(store, masterKey);
    await expect(runBackupTick(deps, ONE_TICK)).rejects.toThrow("simulated crash on the 10th upload");

    const afterCrash = store.files().map((f) => f.path);
    expect(afterCrash.some((p) => p === `daily/${RUN_ID}/${MANIFEST_FILE}`)).toBe(false);
    expect(afterCrash.some((p) => p.startsWith(`daily/${RUN_ID}/tables/`))).toBe(true); // real work was left behind
    await expect(resolveRun(store, "latest")).rejects.toThrow(/No complete daily backup/);
    await expect(resolveRun(store, RUN_ID)).rejects.toThrow(/never finished/);

    const resumed = await finishRun(deps);
    expect(resumed.status).toBe("complete");
    const target = await newDatabase();
    const { result } = await restoreRows(store, "latest", masterKey, target.db);
    expect(result.mismatches).toEqual([]);
    await expectSameAsSource(target.db);

    // Killed on the very last upload: the manifest. Everything else is there, and it still counts as unfinished.
    const lastWords = new MemoryDriveStore();
    lastWords.failNth("upload", mainUploaded, new Error("simulated crash while writing the manifest"));
    const lastDeps = backupDeps(lastWords, masterKey);
    await expect(runBackupTick(lastDeps, ONE_TICK)).rejects.toThrow("simulated crash while writing the manifest");
    expect(lastWords.files().some((f) => f.path.endsWith(`/${MANIFEST_FILE}`))).toBe(false);
    expect(lastWords.files().some((f) => f.path.endsWith("/blobs-index.json.gz"))).toBe(true);
    await expect(resolveRun(lastWords, "latest")).rejects.toThrow(/No complete daily backup/);
    const finished = await finishRun(lastDeps);
    expect(finished.status).toBe("complete");
    expect(finished.uploaded).toBeLessThan(mainUploaded);
    const verified = await verifyRun(lastWords, "latest", { masterKey, sampleBlobs: 10 });
    expect(verified.problems).toEqual([]);
    expect(verified.ok && verified.keyChecked).toBe(true);
  });

  // -------------------------------------------------------------------------
  it("5. the run copied to a folder on disk and read through LocalFolderStore restores identically", async () => {
    const dir = await mkdtemp(join(tmpdir(), "vault-roundtrip-"));
    tempDirs.push(dir);
    await writeStoreToDir(mainStore, dir);
    const local = new LocalFolderStore(dir);

    const report = await verifyRun(local, "latest", { masterKey, sampleBlobs: 10 });
    expect(report.problems).toEqual([]);
    expect(report.ok && report.keyChecked).toBe(true);

    const target = await newDatabase();
    const { result } = await restoreRows(local, "latest", masterKey, target.db);
    expect(result.mismatches).toEqual([]);
    await expectSameAsSource(target.db);

    const received = recordingTarget("main");
    const assets = recordingTarget("assets");
    const run = await resolveRun(local, "latest");
    const blobsResult = await restoreBlobs(local, run, { main: received.target, assets: assets.target }, { masterKey });
    expect(blobsResult.problems).toEqual([]);
    for (const fixture of blobs.items) {
      const got = (fixture.item.store === "main" ? received : assets).received.get(fixture.item.pathname);
      expect(sha256Hex(got as Buffer)).toBe(fixture.sha256);
    }
  });

  // -------------------------------------------------------------------------
  it("6. the second vault written by mirrorTick restores identically on its own", async () => {
    // A second vault that already holds a different vault key is refused before anything is copied.
    const stranger = new MemoryDriveStore();
    await stranger.upload(stranger.rootId, VAULT_KEY_FILE, Buffer.from(JSON.stringify({ formatVersion: 1, encryption: createVaultKey(wrongKey).encryption })));
    await expect(mirrorTick({ primary: mainStore, secondary: stranger, now: () => NOW })).rejects.toThrow(/different vault key/);
    expect(stranger.files().map((f) => f.path)).toEqual([VAULT_KEY_FILE]);

    const second = new MemoryDriveStore();
    const first = await mirrorTick({ primary: mainStore, secondary: second, now: () => NOW });
    expect(first.status).toBe("complete");
    expect(first.runId).toBe(RUN_ID);
    expect((await mirrorTick({ primary: mainStore, secondary: second, now: () => NOW })).status).toBe("nothing-to-do");

    // Byte for byte the same vault.
    expect(await fingerprint(second)).toEqual(await fingerprint(mainStore));

    // From here on only the second vault is used.
    const target = await newDatabase();
    const { result } = await restoreRows(second, "latest", masterKey, target.db);
    expect(result.mismatches).toEqual([]);
    await expectSameAsSource(target.db);

    const run = await resolveRun(second, "latest");
    const main = recordingTarget("main");
    const assets = recordingTarget("assets");
    const blobsResult = await restoreBlobs(second, run, { main: main.target, assets: assets.target }, { masterKey });
    expect(blobsResult.problems).toEqual([]);
    for (const fixture of blobs.items) {
      expect(sha256Hex(((fixture.item.store === "main" ? main : assets).received.get(fixture.item.pathname)) as Buffer)).toBe(fixture.sha256);
    }
  });

  // -------------------------------------------------------------------------
  it("7. a changed byte is caught by the checksum without the key, by the tag even when re-hashed, and a wrong key is called wrong", async () => {
    const store = await cloneStore(mainStore);
    const part = `daily/${RUN_ID}/tables/teamMembers.part-0001.json.gz`;

    // Control: the untouched copy passes both ways.
    expect((await verifyRun(store, RUN_ID, { masterKey: null })).ok).toBe(true);
    expect((await verifyRun(store, RUN_ID, { masterKey })).ok).toBe(true);

    const tampered = await flipByte(store, part, 7);
    const noKey = await verifyRun(store, RUN_ID, { masterKey: null });
    expect(noKey.ok).toBe(false);
    expect(noKey.keyChecked).toBe(false);
    expect(noKey.problems.join("\n")).toMatch(/teamMembers\.part-0001\.json\.gz does not match its checksum/);

    // The attacker also rewrites the manifest's sha256: the checksum passes, the authentication tag does not.
    await editManifest(store, RUN_ID, (m) => {
      m.tables.teamMembers.parts[0].sha256 = sha256Hex(tampered);
    });
    expect((await verifyRun(store, RUN_ID, { masterKey: null })).ok).toBe(true);
    const withKey = await verifyRun(store, RUN_ID, { masterKey });
    expect(withKey.ok).toBe(false);
    expect(withKey.keyChecked).toBe(true);
    expect(withKey.problems.join("\n")).toMatch(/teamMembers\.part-0001\.json\.gz.*authentication check/);
    const run = await resolveRun(store, RUN_ID);
    await expect(loadSnapshot(store, run, { masterKey })).rejects.toThrow(BackupIntegrityError);

    // A swapped file fails too. The attacker puts the clients part where the teamMembers part was and copies
    // that part's size, checksum, nonce and tag into the manifest, so only the file's place in the vault
    // (bound into the encryption) can give it away.
    const swapped = await cloneStore(mainStore);
    const donor = await locate(swapped, `daily/${RUN_ID}/tables/clients.part-0001.json.gz`);
    const donorBytes = await swapped.download(donor.entry.id);
    await editManifest(swapped, RUN_ID, (m) => {
      const { bytes, sha256, crypt } = m.tables.clients.parts[0];
      Object.assign(m.tables.teamMembers.parts[0], { bytes, sha256, crypt });
    });
    const slot = await locate(swapped, part);
    await swapped.upload(slot.folderId, slot.entry.name, donorBytes);
    expect((await verifyRun(swapped, RUN_ID, { masterKey: null })).ok, "the swap passes every check that needs no key").toBe(true);
    const swappedReport = await verifyRun(swapped, RUN_ID, { masterKey });
    expect(swappedReport.ok).toBe(false);
    expect(swappedReport.problems.join("\n")).toMatch(/teamMembers\.part-0001\.json\.gz.*authentication check/);

    // The wrong key is reported as a wrong key, never as damage.
    const clean = await cloneStore(mainStore);
    await expect(verifyRun(clean, RUN_ID, { masterKey: wrongKey })).rejects.toThrow(WrongKeyError);
    await expect(verifyRun(clean, RUN_ID, { masterKey: wrongKey })).rejects.toThrow(/does not open this vault/);
    const cleanRun = await resolveRun(clean, RUN_ID);
    await expect(loadSnapshot(clean, cleanRun, { masterKey: wrongKey })).rejects.toThrow(WrongKeyError);
    await expect(loadSnapshot(clean, cleanRun, { masterKey: null })).rejects.toThrow(/needs the key/);

    // A changed byte in a pooled file: the restore reports it and never hands the bad bytes to the new store.
    const poolStore = await cloneStore(mainStore);
    const index = await readBlobIndex(poolStore, await resolveRun(poolStore, RUN_ID), { masterKey });
    const big = index.find((e) => e.pathname === blobs.paths.big) as BlobIndexEntry;
    await flipByte(poolStore, `blobs/main/${big.driveFileName}`, 1_500_000);
    const main = recordingTarget("main");
    const assets = recordingTarget("assets");
    const outcome = await restoreBlobs(poolStore, await resolveRun(poolStore, RUN_ID), { main: main.target, assets: assets.target }, { masterKey });
    expect(outcome.put).toBe(blobs.items.length - 1);
    expect(outcome.problems).toHaveLength(1);
    expect(outcome.problems[0]).toContain(blobs.paths.big);
    expect(main.received.has(blobs.paths.big)).toBe(false);
  });

  // -------------------------------------------------------------------------
  it("8. the restore refuses the live database and a populated target, before any delete", async () => {
    const store = mainStore;
    const populated = await restored();
    const targetUrl = populated.scratch.url;
    const env = { RESTORE_DATABASE_URL: targetUrl, DATABASE_URL: OTHER_LIVE_URL, BACKUP_ENCRYPTION_KEY: masterKey.toString("base64") };
    const lines = { out: [] as string[], err: [] as string[], clients: 0 };
    const cli = async (args: string[], overrides: Record<string, string> = {}) => {
      lines.out.length = 0;
      lines.err.length = 0;
      lines.clients = 0;
      const code = await runCli(args, { ...env, ...overrides }, {
        ask: null, // never wait for a person at the keyboard
        createStore: async () => store,
        createClient: (url) => {
          lines.clients += 1;
          const db = createScratchClient(url);
          clients.push(db);
          return db;
        },
        out: (line) => lines.out.push(line),
        err: (line) => lines.err.push(line),
      });
      return { code, text: [...lines.out, ...lines.err].join("\n"), clients: lines.clients };
    };

    // Library: the same URL is the live database, whatever else is allowed.
    expect(() => assertSafeTarget(targetUrl, targetUrl, 0, true)).toThrow(/live database/);
    expect(() => assertSafeTarget(targetUrl, OTHER_LIVE_URL, 1, false)).toThrow(/already holds data/);
    expect(() => assertSafeTarget(targetUrl, OTHER_LIVE_URL, 0, false)).not.toThrow();

    const before = await tableDigests(populated.db, tableKeys);
    expect(Object.keys(before).length).toBeGreaterThan(70);
    expect(await populated.db.teamMember.count()).toBeGreaterThan(0);

    // CLI, same database as DATABASE_URL: refused before a connection is even opened.
    const sameAsLive = await cli(["--allow-wipe"], { DATABASE_URL: targetUrl });
    expect(sameAsLive.code).toBe(1);
    expect(sameAsLive.text).toMatch(/live database/);
    expect(sameAsLive.clients).toBe(0);
    expect(await tableDigests(populated.db, tableKeys)).toEqual(before);

    // A populated target without --allow-wipe: refused in normal and in dry-run mode, nothing deleted.
    for (const args of [[], ["--dry-run"]]) {
      const refused = await cli(args);
      expect(refused.code, refused.text).toBe(1);
      expect(refused.text).toMatch(/already holds data/);
      expect(refused.text).toMatch(/--allow-wipe/);
      expect(await tableDigests(populated.db, tableKeys)).toEqual(before);
    }

    // --allow-wipe alone is not enough on a populated target: the host must be named, and the wrong one is refused.
    const host = new URL(targetUrl).hostname;
    const unconfirmed = await cli(["--dry-run", "--allow-wipe"]);
    expect(unconfirmed.code, unconfirmed.text).toBe(1);
    expect(unconfirmed.text).toMatch(/would ERASE every table[\s\S]*--confirm-host/);
    const wrongHost = await cli(["--dry-run", "--allow-wipe", `--confirm-host=${host}.example.com`]);
    expect(wrongHost.code, wrongHost.text).toBe(1);
    expect(wrongHost.text).toMatch(/not the host of RESTORE_DATABASE_URL/);
    expect(wrongHost.clients).toBe(0);
    expect(await tableDigests(populated.db, tableKeys)).toEqual(before);

    // With --allow-wipe and the host named, the same populated target is erased and refilled, and ends up equal to the source again
    // (this also proves the wipe copes with the Sales history lock and every foreign key on real Postgres).
    const wiped = await cli(["--dry-run", "--allow-wipe", "--confirm-host", host]);
    expect(wiped.code, wiped.text).toBe(0);
    expect(wiped.text).toMatch(/SCRATCH RESTORE VERIFIED/);
    expect(wiped.text).not.toContain(targetUrl);
    await expectSameAsSource(populated.db, { populatedTarget: true });
  });

  // -------------------------------------------------------------------------
  it("9. a key added later: the plaintext run still restores, the keyed run is locked and restores identically", async () => {
    const store = new MemoryDriveStore();
    const dayOne = new Date("2026-12-01T06:00:00.000Z");
    const dayTwo = new Date("2026-12-02T06:00:00.000Z");

    const plain = await finishRun(backupDeps(store, null, dayOne));
    expect(plain).toMatchObject({ status: "complete", encrypted: false, runId: "2026-12-01" });
    expect(store.files().some((f) => f.name === VAULT_KEY_FILE)).toBe(false);
    const plainPool = store.files().filter((f) => f.path.startsWith("blobs/")).map((f) => f.path);
    expect(plainPool).toHaveLength(blobs.items.length);
    expect(plainPool.every((p) => !p.endsWith(".enc"))).toBe(true);
    // Control for the readable-text check: the plaintext run really does show a table value.
    const plainPart = store.files().find((f) => f.path === `daily/2026-12-01/tables/teamMembers.part-0001.json.gz`);
    expect(readableIn((plainPart as { bytes: Buffer }).bytes, seed.secretNeedles[0])).toBe(true);

    const keyed = await finishRun(backupDeps(store, masterKey, dayTwo));
    expect(keyed).toMatchObject({ status: "complete", encrypted: true, runId: "2026-12-02" });

    // The pool now holds both: the old plaintext files, and a new locked copy of each under .<dataKeyId>.enc.
    const keyedRun = await resolveRun(store, "2026-12-02");
    const dataKey = openVaultKey(masterKey, keyedRun.manifest.encryption as Exclude<typeof keyedRun.manifest.encryption, "none">);
    const suffix = `.${dataKeyId(dataKey)}.enc`;
    const poolNow = store.files().filter((f) => f.path.startsWith("blobs/")).map((f) => f.path);
    expect(poolNow).toHaveLength(blobs.items.length * 2);
    for (const path of plainPool) expect(poolNow).toContain(path);
    expect(poolNow.filter((p) => p.endsWith(suffix))).toHaveLength(blobs.items.length);

    // The plaintext run is untouched and still restores byte-identical files (no key needed).
    const plainRun = await resolveRun(store, "2026-12-01");
    expect(plainRun.manifest.encryption).toBe("none");
    // Once the vault has a key, a plaintext night is refused unless the operator says it is the one they want.
    const refusedTarget = recordingTarget("main");
    await expect(restoreBlobs(store, plainRun, { main: refusedTarget.target }, { masterKey })).rejects.toThrow(UnencryptedBackupError);
    expect(refusedTarget.received.size).toBe(0);
    for (const key of [null, masterKey]) {
      const main = recordingTarget("main");
      const assets = recordingTarget("assets");
      const outcome = await restoreBlobs(store, plainRun, { main: main.target, assets: assets.target }, { masterKey: key, allowUnencrypted: true });
      expect(outcome.problems).toEqual([]);
      expect(outcome.put).toBe(blobs.items.length);
      for (const fixture of blobs.items) {
        expect(sha256Hex((fixture.item.store === "main" ? main : assets).received.get(fixture.item.pathname) as Buffer)).toBe(fixture.sha256);
      }
    }

    // The keyed run restores identical rows and identical files.
    const target = await newDatabase();
    const { result } = await restoreRows(store, "2026-12-02", masterKey, target.db);
    expect(result.mismatches).toEqual([]);
    await expectSameAsSource(target.db);
    const main = recordingTarget("main");
    const assets = recordingTarget("assets");
    const outcome = await restoreBlobs(store, keyedRun, { main: main.target, assets: assets.target }, { masterKey });
    expect(outcome.problems).toEqual([]);
    for (const fixture of blobs.items) {
      expect(sha256Hex((fixture.item.store === "main" ? main : assets).received.get(fixture.item.pathname) as Buffer)).toBe(fixture.sha256);
    }

    // No file of the keyed run (its folder, its pool files, the key file) is readable plaintext.
    const keyedFiles = store
      .files()
      .filter((f) => f.path.startsWith("daily/2026-12-02/") || f.path.endsWith(suffix) || f.path === VAULT_KEY_FILE);
    expect(keyedFiles.length).toBeGreaterThan(80);
    for (const file of keyedFiles) {
      for (const needle of [...seed.secretNeedles, masterKey.toString("base64"), dataKey.toString("base64")]) {
        expect(readableIn(file.bytes, needle), `${file.path} shows "${needle.slice(0, 12)}..."`).toBe(false);
      }
    }
  });

  // -------------------------------------------------------------------------
  it("10. a locked vault fails closed: a missing key file, a wrong key or no key stops the run and writes nothing", async () => {
    const base = await cloneStore(mainStore);
    const nextDay = { runId: "2026-12-04" };

    // vault-key.json gone while locked pool files exist: a new key would strand them.
    const noKeyFile = await cloneStore(base);
    await trashFile(noKeyFile, VAULT_KEY_FILE);
    expect(noKeyFile.files().some((f) => f.name === VAULT_KEY_FILE)).toBe(false);
    const beforeMissing = await fingerprint(noKeyFile);
    await expect(runBackupTick(backupDeps(noKeyFile, masterKey, new Date("2026-12-04T06:00:00.000Z")), nextDay)).rejects.toThrow(VaultKeyMissingError);
    await expect(runBackupTick(backupDeps(noKeyFile, null, new Date("2026-12-04T06:00:00.000Z")), nextDay)).rejects.toThrow(VaultKeyMissingError);
    expect(await fingerprint(noKeyFile)).toEqual(beforeMissing);

    // A wrong master key: WrongKeyError, nothing written.
    const wrong = await cloneStore(base);
    const beforeWrong = await fingerprint(wrong);
    await expect(runBackupTick(backupDeps(wrong, wrongKey, new Date("2026-12-04T06:00:00.000Z")), nextDay)).rejects.toThrow(WrongKeyError);
    expect(await fingerprint(wrong)).toEqual(beforeWrong);

    // No key at all, with a vault key file present: never a plaintext run in a locked vault.
    const unkeyed = await cloneStore(base);
    const beforeUnkeyed = await fingerprint(unkeyed);
    await expect(runBackupTick(backupDeps(unkeyed, null, new Date("2026-12-04T06:00:00.000Z")), nextDay)).rejects.toThrow(EncryptionKeyMissingError);
    expect(await fingerprint(unkeyed)).toEqual(beforeUnkeyed);

    // Control: the right key on the same vault goes through and is still locked.
    const fine = await finishRun(backupDeps(base, masterKey, new Date("2026-12-04T06:00:00.000Z")), nextDay);
    expect(fine).toMatchObject({ status: "complete", encrypted: true });
  });

  // -------------------------------------------------------------------------
  it("11. retention trashes only the oldest runs, only in guarded batches, and what stays still restores", async () => {
    const start = Date.UTC(2099, 0, 1); // far in the future, so the pool files written now are "old" to retention
    const dayOf = (i: number) => new Date(start + i * DAY_MS);
    const idOf = (i: number) => dateKey(dayOf(i));
    const rolling = new BlobFixtureSource();
    const shared = makeBlobFixture("main", "rolling/shared.bin", randomBytes(2048));
    const dailyFile = (i: number) => makeBlobFixture("main", `rolling/day-${i}.bin`, randomBytes(512 + i));
    const dailyFixtures = new Map<number, BlobFixture>();
    // One-table snapshots that claim an older snapshot version (2): the restore holds a backup of the current version to the full table list.
    const tiny = (i: number) => async () =>
      ({ version: 2, createdAt: dayOf(i).toISOString(), counts: { teamMembers: 1 }, tables: { teamMembers: [{ id: `m-${i}`, name: `Member ${i}` }] } }) as unknown as DatabaseSnapshot;
    const addRun = async (store: MemoryDriveStore, i: number) => {
      const fixture = dailyFixtures.get(i) ?? dailyFile(i);
      dailyFixtures.set(i, fixture);
      rolling.set([shared, fixture]);
      const result = await runBackupTick({ store, snapshot: tiny(i), blobs: rolling, commitSha: null, now: () => dayOf(i), masterKey });
      expect(result.status).toBe("complete");
    };
    const completeIds = async (store: MemoryDriveStore, now: Date) =>
      (await listRuns(store, now)).filter((r) => r.kind === "daily" && r.complete).map((r) => r.runId).sort();

    // The pure plan never lets the newest seven go, even if the setting says keep none.
    const planned = planRetention({ daily: Array.from({ length: 40 }, (_, i) => ({ id: idOf(i), complete: true, ageDays: 39 - i })), monthly: [], nowMs: dayOf(39).getTime(), keepDaily: 0 });
    expect(planned.deleteDaily).toHaveLength(40 - NEWEST_DAILY_FLOOR);
    for (let i = 40 - NEWEST_DAILY_FLOOR; i < 40; i++) expect(planned.deleteDaily).not.toContain(idOf(i));

    // (a) 40 complete runs at once: the plan (the oldest 10) is bigger than one pass may do, so NOTHING is trashed.
    const big = new MemoryDriveStore();
    for (let i = 0; i < 40; i++) await addRun(big, i);
    const beforeBig = await fingerprint(big);
    const refused = await applyRetention(big, dayOf(39));
    expect(refused).toMatchObject({ skipped: "guard-tripped", trashedDaily: [], trashedMonthly: [], trashedPool: 0 });
    expect(await fingerprint(big)).toEqual(beforeBig);

    // (b) The same history, retention run after every second day: each pass trashes exactly 2, oldest first.
    const store = new MemoryDriveStore();
    const trashedInOrder: string[] = [];
    for (let i = 0; i < 40; i++) {
      await addRun(store, i);
      if (i >= KEEP_DAILY + 1 && i % 2 === 1) {
        const pass = await applyRetention(store, dayOf(i));
        expect(pass.skipped, `pass at day ${i}`).toBeNull();
        expect(pass.trashedDaily).toHaveLength(MAX_TRASH_DAILY);
        trashedInOrder.push(...[...pass.trashedDaily].sort());
        // The newest seven are never touched.
        const present = await completeIds(store, dayOf(i));
        for (let k = i - (NEWEST_DAILY_FLOOR - 1); k <= i; k++) expect(present, `day ${k} after the pass at day ${i}`).toContain(idOf(k));
      }
    }
    expect(trashedInOrder).toEqual(Array.from({ length: 10 }, (_, i) => idOf(i)));
    expect(await completeIds(store, dayOf(39))).toEqual(Array.from({ length: 30 }, (_, i) => idOf(i + 10)));

    // The pool followed: files only the trashed runs used are gone, every retained run's files are there and restore.
    // Each vault makes its own data key, which is part of the name of every locked pool file.
    const poolNamer = async (vault: MemoryDriveStore) => {
      // These runs are dated 2099 on purpose (see above), so naming one outright needs allowFuture.
      const key = openVaultKey(masterKey, (await resolveRun(vault, idOf(39), { allowFuture: true })).manifest.encryption as Exclude<Manifest["encryption"], "none">);
      return (fixture: BlobFixture) => poolStoredName(fixture.item, key);
    };
    const poolNameOf = await poolNamer(store);
    const poolNames = store.files().filter((f) => f.path.startsWith("blobs/main/")).map((f) => f.name).sort();
    expect(poolNames).toEqual(
      [shared, ...Array.from({ length: 30 }, (_, i) => dailyFixtures.get(i + 10) as BlobFixture)].map(poolNameOf).sort()
    );
    for (let i = 10; i < 40; i++) {
      const run = await resolveRun(store, idOf(i), { allowFuture: true });
      const report = await verifyRun(store, run, { masterKey, sampleBlobs: 10 });
      expect(report.problems, idOf(i)).toEqual([]);
      const main = recordingTarget("main");
      const outcome = await restoreBlobs(store, run, { main: main.target }, { masterKey });
      expect(outcome.problems, idOf(i)).toEqual([]);
      expect(sha256Hex(main.received.get("rolling/shared.bin") as Buffer)).toBe(shared.sha256);
      expect(sha256Hex(main.received.get(`rolling/day-${i}.bin`) as Buffer)).toBe((dailyFixtures.get(i) as BlobFixture).sha256);
    }

    // (c) A run whose manifest.json is there but unreadable is kept (it is not "unfinished"), and so are its pool files;
    // an old run with no manifest at all IS unfinished and goes. An unreferenced old pool file goes too.
    const mixed = new MemoryDriveStore();
    for (let i = 10; i < 40; i++) await addRun(mixed, i);
    for (const i of [2, 4]) await addRun(mixed, i); // 2: will be damaged, 4: will lose its manifest
    const damaged = await locate(mixed, `daily/${idOf(2)}/${MANIFEST_FILE}`);
    await mixed.upload(damaged.folderId, MANIFEST_FILE, Buffer.from('{"formatVersion": 1, "this is": "not a manifest"}'));
    const damagedBytes = await mixed.download((await locate(mixed, `daily/${idOf(2)}/${MANIFEST_FILE}`)).entry.id);
    await trashFile(mixed, `daily/${idOf(4)}/${MANIFEST_FILE}`);
    const orphanFolder = await mixed.ensureFolder(await mixed.ensureFolder(mixed.rootId, "blobs"), "main");
    await mixed.upload(orphanFolder, "rolling__orphan__00000000", Buffer.from("nobody lists me"));
    const mixedNameOf = await poolNamer(mixed);
    const onlyInDamaged = mixedNameOf(dailyFixtures.get(2) as BlobFixture);
    const onlyInUnfinished = mixedNameOf(dailyFixtures.get(4) as BlobFixture);
    expect(mixed.files().some((f) => f.name === onlyInUnfinished)).toBe(true);
    expect(mixed.files().some((f) => f.name === onlyInDamaged)).toBe(true);

    const mixedPass = await applyRetention(mixed, dayOf(39));
    expect(mixedPass.skipped).toBeNull();
    expect(mixedPass.keptUnreadable).toEqual([idOf(2)]);
    expect(mixedPass.trashedDaily).toEqual([idOf(4)]);
    expect(mixedPass.trashedPool).toBe(2); // the orphan, and the pool file only the trashed run used
    const afterMixed = mixed.files();
    expect(afterMixed.some((f) => f.path.startsWith(`daily/${idOf(2)}/`))).toBe(true);
    expect(afterMixed.some((f) => f.name === "rolling__orphan__00000000")).toBe(false);
    expect(afterMixed.some((f) => f.name === onlyInDamaged), "the damaged run's own pool file stays").toBe(true);
    expect(afterMixed.some((f) => f.name === onlyInUnfinished), "the unfinished run's own pool file goes with it").toBe(false);
    expect(Buffer.from(afterMixed.find((f) => f.path === `daily/${idOf(2)}/${MANIFEST_FILE}`)?.bytes as Buffer).equals(damagedBytes)).toBe(true);
    expect(afterMixed.some((f) => f.path.startsWith(`daily/${idOf(4)}/`))).toBe(false);
  });
});
