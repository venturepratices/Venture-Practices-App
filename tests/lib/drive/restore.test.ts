import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Readable } from "node:stream";

import { afterEach, describe, expect, it, vi } from "vitest";

import { WrongKeyError } from "@/lib/drive/crypto";
import { OMITTED_TABLES } from "@/lib/drive/format";
import { LocalFolderStore } from "@/lib/drive/local-folder-store";
import { MemoryDriveStore } from "@/lib/drive/memory-store";
import {
  BackupIntegrityError,
  EncryptionKeyRequiredError,
  FutureRunError,
  UnencryptedBackupError,
  loadSnapshot,
  readBlobIndex,
  resolveRun,
  restoreBlobs,
  verifyRun,
} from "@/lib/drive/restore";
import { CURRENT_SNAPSHOT_VERSION, SNAPSHOT_TABLE_KEYS } from "@/lib/restore-snapshot";

import {
  type Fixture,
  buildRun,
  addDuplicate,
  changeFile,
  flipByte,
  fullTables,
  readFile,
  rewriteBlobIndex,
  rewriteManifest,
} from "./restore-fixtures";

// Every run here is built by hand with the real crypto and format helpers; no real key is read from anywhere.

const PART_1 = "tables/teamMembers.part-0001.json.gz";
const PART_2 = "tables/teamMembers.part-0002.json.gz";
const CLIENTS_PART = "tables/clients.part-0001.json.gz";

const run = (f: Fixture) => resolveRun(f.store, f.runId);

/** A Blob store stand-in that records what is put and answers with a made-up URL. */
function fakeTarget(host = "https://new-store.example.test") {
  const stored: { pathname: string; bytes: Buffer; streamed: boolean }[] = [];
  const put = vi.fn(async (pathname: string, body: Buffer | Readable) => {
    const streamed = !Buffer.isBuffer(body);
    const bytes = Buffer.isBuffer(body) ? body : await readAll(body);
    stored.push({ pathname, bytes, streamed });
    return { url: `${host}/${pathname}` };
  });
  return { target: { put }, put, stored };
}

async function readAll(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk as Uint8Array));
  return Buffer.concat(chunks);
}

function fakePrisma(versions: { id: string; blobUrl: string | null }[]) {
  const updates: { where: { id: { in: string[] } }; data: { blobUrl: string } }[] = [];
  const prisma = {
    assetVersion: {
      findMany: vi.fn(async () => versions),
      updateMany: vi.fn(async (args: unknown) => {
        const update = args as (typeof updates)[number];
        updates.push(update);
        return { count: update.where.id.in.length };
      }),
    },
  };
  return { prisma, updates };
}

const BLOBS = [
  { store: "main" as const, pathname: "archive/notes.txt", bytes: Buffer.from("AAAA") },
  { store: "assets" as const, pathname: "assets/c1/logo.png", bytes: Buffer.from("BBBB") },
];

describe("resolveRun", () => {
  it("latest skips a newer folder that has no manifest", async () => {
    const store = new MemoryDriveStore();
    await buildRun({ store, runId: "2026-12-01", encrypt: false });
    await buildRun({ store, runId: "2026-12-02", encrypt: false });
    await buildRun({ store, runId: "2026-12-03", encrypt: false, skipManifest: true });

    const resolved = await resolveRun(store, "latest");
    expect(resolved.runId).toBe("2026-12-02");
    expect(resolved.manifest.runId).toBe("2026-12-02");
  });

  it("latest means the newest complete DAILY run, even when a monthly copy has a later date", async () => {
    const store = new MemoryDriveStore();
    await buildRun({ store, runId: "2026-11-30", encrypt: false });
    await buildRun({ store, runId: "2026-12-01", folder: "monthly", encrypt: false });

    const resolved = await resolveRun(store, "latest");
    expect(resolved.kind).toBe("daily");
    expect(resolved.runId).toBe("2026-11-30");
  });

  it("finds a daily run by its date and a monthly copy by its month", async () => {
    const store = new MemoryDriveStore();
    await buildRun({ store, runId: "2026-12-01", encrypt: false });
    await buildRun({ store, runId: "2026-12-02", encrypt: false });
    await buildRun({ store, runId: "2026-11-02", folder: "monthly", encrypt: false });

    expect((await resolveRun(store, "2026-12-01")).runId).toBe("2026-12-01");
    const monthly = await resolveRun(store, "2026-11");
    expect(monthly.kind).toBe("monthly");
    expect(monthly.manifest.runId).toBe("2026-11-02");
  });

  describe("a folder whose manifest names another run is not a finished backup", () => {
    it("latest passes over it and restores the newest honest night instead", async () => {
      const store = new MemoryDriveStore();
      await buildRun({ store, runId: "2026-12-01", encrypt: false });
      const newest = await buildRun({ store, runId: "2026-12-02", encrypt: false });
      await rewriteManifest(newest, (manifest) => {
        manifest.runId = "2026-11-20";
      });

      const resolved = await resolveRun(store, "latest");
      expect(resolved.runId).toBe("2026-12-01");
      expect(resolved.manifest.runId).toBe("2026-12-01");
    });

    it("says there is no complete backup when that was the only folder", async () => {
      const f = await buildRun({ runId: "2026-12-02", encrypt: false });
      await rewriteManifest(f, (manifest) => {
        manifest.runId = "2026-12-01";
      });
      await expect(resolveRun(f.store, "latest")).rejects.toThrow(/No complete daily backup/);
    });

    it("refuses a daily run asked for by date, as never finished", async () => {
      const f = await buildRun({ runId: "2026-12-02", encrypt: false });
      await rewriteManifest(f, (manifest) => {
        manifest.runId = "2026-12-01";
      });
      await expect(resolveRun(f.store, "2026-12-02")).rejects.toThrow(/never finished.*names another backup/);
    });

    it("refuses a monthly copy whose manifest is from another month, and accepts one from its own month", async () => {
      const f = await buildRun({ runId: "2026-11-02", folder: "monthly", encrypt: false });
      expect((await resolveRun(f.store, "2026-11")).manifest.runId).toBe("2026-11-02");

      await rewriteManifest(f, (manifest) => {
        manifest.runId = "2026-10-30";
      });
      await expect(resolveRun(f.store, "2026-11")).rejects.toThrow(/never finished/);
    });

    it("never copies anything from the manifest into the message", async () => {
      const f = await buildRun({ runId: "2026-12-02", encrypt: false });
      await rewriteManifest(f, (manifest) => {
        manifest.runId = "2026-12-01";
        manifest.commitSha = "secret-looking-sha";
      });
      for (const ref of ["latest", "2026-12-02"]) {
        const error = (await resolveRun(f.store, ref).catch((e: unknown) => e)) as Error;
        expect(error.message).not.toContain("secret-looking-sha");
        expect(error.message).not.toContain("2026-12-01");
      }
    });
  });

  describe("a run dated in the future", () => {
    // A made-up "today" far from the real one, so a test that ignored it would see different answers.
    const NOW = new Date("2026-01-10T10:00:00.000Z");

    it("is never latest: the newest real night wins over a planted 2099 one", async () => {
      const store = new MemoryDriveStore();
      await buildRun({ store, runId: "2026-12-01", encrypt: false });
      await buildRun({ store, runId: "2099-01-01", encrypt: false });
      expect((await resolveRun(store, "latest")).runId).toBe("2026-12-01");
    });

    it("leaves latest with nothing to restore when every run is dated in the future, and says why", async () => {
      const store = new MemoryDriveStore();
      await buildRun({ store, runId: "2099-01-01", encrypt: false });
      const error = (await resolveRun(store, "latest").catch((e: unknown) => e)) as Error;
      expect(error.message).toMatch(/No complete daily backup/);
      expect(error.message).toMatch(/1 dated in the future was ignored/);
      expect(error.message).toContain("--allow-future");
      // allowFuture is for a run named outright, never for latest.
      await expect(resolveRun(store, "latest", { allowFuture: true })).rejects.toThrow(/No complete daily backup/);
    });

    it("refuses a future date or month named outright, with a fixed message, unless allowFuture is given", async () => {
      const store = new MemoryDriveStore();
      await buildRun({ store, runId: "2099-01-01", encrypt: false });
      await buildRun({ store, runId: "2099-02-03", folder: "monthly", encrypt: false });

      for (const ref of ["2099-01-01", "2099-02"]) {
        const error = (await resolveRun(store, ref).catch((e: unknown) => e)) as Error;
        expect(error, ref).toBeInstanceOf(FutureRunError);
        expect(error.message).toContain(ref);
        expect(error.message).toContain("--allow-future");
        expect((await resolveRun(store, ref, { allowFuture: true })).runId).toBe(ref);
      }
    });

    it("tolerates tomorrow's date (clock skew) and refuses the day after", async () => {
      const store = new MemoryDriveStore();
      await buildRun({ store, runId: "2026-01-11", encrypt: false });
      await buildRun({ store, runId: "2026-01-12", encrypt: false });

      expect((await resolveRun(store, "2026-01-11", { now: NOW })).runId).toBe("2026-01-11");
      await expect(resolveRun(store, "2026-01-12", { now: NOW })).rejects.toBeInstanceOf(FutureRunError);
      expect((await resolveRun(store, "latest", { now: NOW })).runId).toBe("2026-01-11");
    });

    it("is not offered in the list of backups that exist", async () => {
      const store = new MemoryDriveStore();
      await buildRun({ store, runId: "2026-01-05", encrypt: false });
      await buildRun({ store, runId: "2099-01-01", encrypt: false });
      const error = (await resolveRun(store, "2026-01-06", { now: NOW }).catch((e: unknown) => e)) as Error;
      expect(error.message).toContain("2026-01-05");
      expect(error.message).not.toContain("2099-01-01");
    });
  });

  it("says which backups exist when the one asked for does not", async () => {
    const store = new MemoryDriveStore();
    await buildRun({ store, runId: "2026-12-01", encrypt: false });
    await expect(resolveRun(store, "2026-12-09")).rejects.toThrow(/no daily backup named 2026-12-09.*2026-12-01/);
  });

  it("explains that an unfinished run cannot be restored", async () => {
    const store = new MemoryDriveStore();
    await buildRun({ store, runId: "2026-12-03", encrypt: false, skipManifest: true });
    await expect(resolveRun(store, "2026-12-03")).rejects.toThrow(/never finished/);
  });

  it("refuses a name that is not latest, a date or a month", async () => {
    await expect(resolveRun(new MemoryDriveStore(), "yesterday")).rejects.toThrow(/latest/);
  });

  it("says so when the vault has no complete daily run at all", async () => {
    await expect(resolveRun(new MemoryDriveStore(), "latest")).rejects.toThrow(/No complete daily backup/);
  });
});

describe("a manifest must be whole: part names, row totals and the list of tables", () => {
  const current = () => buildRun({ snapshotVersion: CURRENT_SNAPSHOT_VERSION, tables: fullTables() });

  it("passes a backup of the current version that holds every table, with or without the key", async () => {
    const f = await current();
    expect(await verifyRun(f.store, f.runId, { masterKey: f.masterKey })).toMatchObject({ ok: true, problems: [] });
    expect(await verifyRun(f.store, f.runId, { masterKey: null })).toMatchObject({ ok: true, problems: [] });

    const { snapshot } = await loadSnapshot(f.store, await run(f), { masterKey: f.masterKey });
    expect(Object.keys(snapshot.tables)).toHaveLength(SNAPSHOT_TABLE_KEYS.length - OMITTED_TABLES.length);
    expect(snapshot.version).toBe(CURRENT_SNAPSHOT_VERSION);
    // A genuine empty table is what the writer makes of it: one part that holds no rows. It restores as empty.
    expect(f.manifest.tables.rocks.rows).toBe(0);
    expect(f.manifest.tables.rocks.parts).toHaveLength(1);
    expect(f.manifest.tables.rocks.parts[0].rows).toBe(0);
    expect(snapshot.tables.rocks).toEqual([]);
  });

  it("names a table that was dropped from the manifest, even without the key, and loads nothing", async () => {
    const f = await current();
    await rewriteManifest(f, (manifest) => {
      delete manifest.tables.clients;
      delete manifest.tables.rocks;
    });

    const report = await verifyRun(f.store, f.runId, { masterKey: null });
    expect(report.ok).toBe(false);
    expect(report.problems).toEqual([expect.stringMatching(/missing 2 tables.*clients.*rocks/)]);
    const error = (await loadSnapshot(f.store, await run(f), { masterKey: f.masterKey }).catch((e: unknown) => e)) as BackupIntegrityError;
    expect(error).toBeInstanceOf(BackupIntegrityError);
    expect(error.problems).toEqual(report.problems);
  });

  it("counts, without naming them, tables the manifest holds that this version does not know (a planted sessions table too)", async () => {
    const f = await current();
    await rewriteManifest(f, (manifest) => {
      manifest.tables.evilTable = { rows: 0, parts: [] };
      manifest.tables.sessions = { rows: 0, parts: [] };
    });

    const report = await verifyRun(f.store, f.runId, { masterKey: null });
    expect(report.ok).toBe(false);
    expect(report.problems).toEqual([expect.stringMatching(/lists 2 tables that this version of the restore tool does not know/)]);
    expect(report.problems.join("\n")).not.toContain("evilTable");
  });

  it("holds a backup newer than this tool to the same table list", async () => {
    const f = await buildRun({ snapshotVersion: CURRENT_SNAPSHOT_VERSION + 1 });
    const report = await verifyRun(f.store, f.runId, { masterKey: f.masterKey });
    expect(report.ok).toBe(false);
    expect(report.problems[0]).toMatch(/missing \d+ tables/);
  });

  it("still accepts a legitimate backup of an older version, which holds fewer tables", async () => {
    const f = await buildRun({ snapshotVersion: 2 });
    expect(Object.keys(f.manifest.tables)).toEqual(["teamMembers", "clients"]);
    expect(await verifyRun(f.store, f.runId, { masterKey: f.masterKey })).toMatchObject({ ok: true, problems: [] });
    const { snapshot } = await loadSnapshot(f.store, await run(f), { masterKey: f.masterKey });
    expect(snapshot.version).toBe(2);
  });

  it("catches a last part that was cut from the list while the table still says how many rows it has", async () => {
    const f = await buildRun();
    expect(f.manifest.tables.teamMembers.parts).toHaveLength(2);
    await rewriteManifest(f, (manifest) => {
      manifest.tables.teamMembers.parts.pop();
    });

    const noKey = await verifyRun(f.store, f.runId, { masterKey: null });
    expect(noKey.ok).toBe(false);
    expect(noKey.problems).toEqual(["Table teamMembers: its parts add up to 2 rows but the manifest says it has 3 rows"]);
    const withKey = await verifyRun(f.store, f.runId, { masterKey: f.masterKey });
    expect(withKey.ok).toBe(false);
    expect(withKey.problems[0]).toContain("add up to 2 rows");
    await expect(loadSnapshot(f.store, await run(f), { masterKey: f.masterKey })).rejects.toBeInstanceOf(BackupIntegrityError);
  });

  it("catches a changed row total in the table entry on its own", async () => {
    const f = await buildRun();
    await rewriteManifest(f, (manifest) => {
      manifest.tables.clients.rows = 5;
    });
    const report = await verifyRun(f.store, f.runId, { masterKey: null });
    expect(report.problems).toEqual(["Table clients: its parts add up to 1 row but the manifest says it has 5 rows"]);
  });

  it("catches a part list with a gap, naming the file that should be there", async () => {
    const f = await buildRun();
    await rewriteManifest(f, (manifest) => {
      manifest.tables.teamMembers.parts[1].file = "teamMembers.part-0003.json.gz";
    });
    const report = await verifyRun(f.store, f.runId, { masterKey: null });
    expect(report.ok).toBe(false);
    expect(report.problems).toContain("Table teamMembers: part 2 should be the file teamMembers.part-0002.json.gz, but the manifest names another file for it");
  });

  describe("a table with no part files, and a table name no file can have", () => {
    const ESC = String.fromCharCode(27);
    const NO_PARTS = (table: string) =>
      `Table ${table} has no part files in the manifest, but every table of a backup has at least one (a table with no rows has one empty part)`;

    it("refuses an entry with no parts at the current version, with a fixed message, with or without the key", async () => {
      const f = await current();
      await rewriteManifest(f, (manifest) => {
        manifest.tables.clientCredentials = { rows: 0, parts: [] };
      });

      for (const masterKey of [null, f.masterKey]) {
        const report = await verifyRun(f.store, f.runId, { masterKey });
        expect(report.ok).toBe(false);
        expect(report.problems).toEqual([NO_PARTS("clientCredentials")]);
      }
      const error = (await loadSnapshot(f.store, await run(f), { masterKey: f.masterKey }).catch((e: unknown) => e)) as BackupIntegrityError;
      expect(error).toBeInstanceOf(BackupIntegrityError);
      expect(error.problems).toEqual([NO_PARTS("clientCredentials")]);
    });

    it("refuses it at an older version too: the writer always wrote at least one part", async () => {
      const f = await buildRun();
      await rewriteManifest(f, (manifest) => {
        manifest.tables.clients = { rows: 0, parts: [] };
      });
      const report = await verifyRun(f.store, f.runId, { masterKey: f.masterKey });
      expect(report.problems).toEqual([NO_PARTS("clients")]);
      await expect(loadSnapshot(f.store, await run(f), { masterKey: f.masterKey })).rejects.toBeInstanceOf(BackupIntegrityError);
    });

    it("never repeats a table name that no file can have (an escape sequence, say), with or without parts, at any version", async () => {
      for (const version of [CURRENT_SNAPSHOT_VERSION, 2]) {
        const f = await buildRun({ snapshotVersion: version, tables: version === CURRENT_SNAPSHOT_VERSION ? fullTables() : undefined });
        const valid = version === CURRENT_SNAPSHOT_VERSION ? "rocks" : "clients";
        await rewriteManifest(f, (manifest) => {
          manifest.tables[`evil${ESC}[2Jname`] = { rows: 0, parts: [] };
          manifest.tables[`pwned${ESC}]0;title`] = { rows: 0, parts: [{ file: "x.json.gz", rows: 0, bytes: 1, sha256: "0".repeat(64) }] };
          // A valid table whose part is named with an escape sequence: the expected name is shown, the given one never read or echoed.
          manifest.tables[valid].parts[0].file = `part${ESC}[31m.json.gz`;
        });

        for (const masterKey of [null, f.masterKey]) {
          const report = await verifyRun(f.store, f.runId, { masterKey });
          const text = report.problems.join(" | ");
          expect(report.ok, String(version)).toBe(false);
          expect(text).toContain("2 tables with a name that no backup file can have");
          expect(text).toContain(`Table ${valid}: part 1 should be the file ${valid}.part-0001.json.gz`);
          expect(text).not.toContain(ESC);
          expect(text).not.toMatch(/evil|pwned/);
          expect(text).not.toContain("[31m");
        }
        const error = (await loadSnapshot(f.store, await run(f), { masterKey: f.masterKey }).catch((e: unknown) => e)) as Error;
        expect(error).toBeInstanceOf(BackupIntegrityError);
        expect(error.message).not.toContain(ESC);
        expect(error.message).not.toMatch(/evil|pwned/);
      }
    });
  });

  it("lists the first few missing tables and counts the rest", async () => {
    const f = await current();
    const dropped = Object.keys(f.manifest.tables).slice(0, 7);
    await rewriteManifest(f, (manifest) => {
      for (const table of dropped) delete manifest.tables[table];
    });
    const [problem] = (await verifyRun(f.store, f.runId, { masterKey: null })).problems;
    expect(problem).toContain("missing 7 tables");
    expect(problem).toContain(dropped[4]);
    expect(problem).not.toContain(dropped[5]);
    expect(problem).toContain("and 2 more");
  });

  it("reports a table name no backup file can have without echoing it, instead of throwing", async () => {
    const f = await buildRun();
    const resolved = await run(f);
    resolved.manifest.tables["../escape now"] = { rows: 0, parts: [{ file: "x.json.gz", rows: 0, bytes: 1, sha256: "0".repeat(64) }] };
    const report = await verifyRun(f.store, resolved, { masterKey: null });
    expect(report.ok).toBe(false);
    expect(report.problems).toContainEqual(expect.stringContaining("a name that no backup file can have"));
    expect(report.problems.join(" | ")).not.toContain("escape");
  });

  it("catches two parts that swapped names, even when every file is intact", async () => {
    const f = await buildRun();
    await rewriteManifest(f, (manifest) => {
      const [first, second] = manifest.tables.teamMembers.parts;
      [first.file, second.file] = [second.file, first.file];
    });
    const report = await verifyRun(f.store, f.runId, { masterKey: null });
    expect(report.ok).toBe(false);
    expect(report.problems.filter((p) => p.includes("should be the file"))).toHaveLength(2);
    await expect(loadSnapshot(f.store, await run(f), { masterKey: f.masterKey })).rejects.toBeInstanceOf(BackupIntegrityError);
  });
});

describe("verifyRun", () => {
  it("passes an intact encrypted run, opening every file with the key", async () => {
    const f = await buildRun();
    const report = await verifyRun(f.store, f.runId, { masterKey: f.masterKey });
    expect(report).toEqual({ ok: true, keyChecked: true, checked: 3, problems: [] });
  });

  it("without the key still checks the stored files, and says the contents were not opened", async () => {
    const f = await buildRun();
    const report = await verifyRun(f.store, f.runId, { masterKey: null });
    expect(report).toEqual({ ok: true, keyChecked: false, checked: 3, problems: [] });
  });

  it("without the key still catches a flipped byte, naming the file", async () => {
    const f = await buildRun();
    await changeFile(f.store, `${f.runPath}/${PART_1}`, (bytes) => flipByte(bytes, 3));

    const report = await verifyRun(f.store, f.runId, { masterKey: null });
    expect(report.ok).toBe(false);
    expect(report.keyChecked).toBe(false);
    expect(report.problems).toHaveLength(1);
    expect(report.problems[0]).toContain("teamMembers.part-0001.json.gz");
    expect(report.problems[0]).toMatch(/checksum/);
  });

  it("names a part that was deleted", async () => {
    const f = await buildRun();
    await changeFile(f.store, `${f.runPath}/${PART_2}`, () => null);

    const report = await verifyRun(f.store, f.runId, { masterKey: f.masterKey });
    expect(report.ok).toBe(false);
    expect(report.problems).toEqual([expect.stringContaining("teamMembers.part-0002.json.gz")]);
    expect(report.problems[0]).toMatch(/missing/);
  });

  it("notices a part that was cut short", async () => {
    const f = await buildRun();
    await changeFile(f.store, `${f.runPath}/${CLIENTS_PART}`, (bytes) => bytes.subarray(0, bytes.length - 4));

    const report = await verifyRun(f.store, f.runId, { masterKey: null });
    expect(report.ok).toBe(false);
    expect(report.problems[0]).toContain("clients.part-0001.json.gz");
    expect(report.problems[0]).toMatch(/bytes/);
  });

  it("lists every problem, not just the first", async () => {
    const f = await buildRun();
    await changeFile(f.store, `${f.runPath}/${PART_1}`, (bytes) => flipByte(bytes));
    await changeFile(f.store, `${f.runPath}/${CLIENTS_PART}`, () => null);

    const report = await verifyRun(f.store, f.runId, { masterKey: f.masterKey });
    expect(report.problems).toHaveLength(2);
    expect(report.problems.join("\n")).toContain("teamMembers.part-0001.json.gz");
    expect(report.problems.join("\n")).toContain("clients.part-0001.json.gz");
  });

  it("compares each part's row count with the manifest once the contents are open", async () => {
    const f = await buildRun();
    await rewriteManifest(f, (manifest) => {
      // A manifest that is consistent with itself, so only opening the file shows it is wrong.
      manifest.tables.clients.rows = 5;
      manifest.tables.clients.parts[0].rows = 5;
    });

    const withKey = await verifyRun(f.store, f.runId, { masterKey: f.masterKey });
    expect(withKey.ok).toBe(false);
    expect(withKey.problems[0]).toContain("clients");
    expect(withKey.problems[0]).toMatch(/1 row.*5 rows/);

    // Without the key the rows cannot be counted: the report says so instead of passing it off as checked.
    const withoutKey = await verifyRun(f.store, f.runId, { masterKey: null });
    expect(withoutKey.ok).toBe(true);
    expect(withoutKey.keyChecked).toBe(false);
  });

  it("compares a part's own row count too", async () => {
    const f = await buildRun({ encrypt: false });
    await rewriteManifest(f, (manifest) => {
      manifest.tables.teamMembers.parts[0].rows = 7;
      manifest.tables.teamMembers.rows = 8; // 7 + the other part's 1: the manifest agrees with itself, the file does not
    });

    const report = await verifyRun(f.store, f.runId, { masterKey: null });
    expect(report.ok).toBe(false);
    expect(report.problems[0]).toContain("teamMembers.part-0001.json.gz");
    expect(report.problems[0]).toMatch(/2 rows.*7 rows/);
  });

  it("opens a plaintext run fully without any key", async () => {
    const f = await buildRun({ encrypt: false });
    const report = await verifyRun(f.store, f.runId, { masterKey: null });
    expect(report).toEqual({ ok: true, keyChecked: true, checked: 3, problems: [] });
  });

  it("a part moved to another name fails its authentication check, even when the manifest was edited to match", async () => {
    const f = await buildRun();
    const first = readFile(f.store, `${f.runPath}/${PART_1}`);
    await changeFile(f.store, `${f.runPath}/${PART_2}`, () => first);
    await rewriteManifest(f, (manifest) => {
      const [one, two] = manifest.tables.teamMembers.parts;
      manifest.tables.teamMembers.parts[1] = { ...one, file: two.file, rows: two.rows };
    });

    const report = await verifyRun(f.store, f.runId, { masterKey: f.masterKey });
    expect(report.ok).toBe(false);
    expect(report.problems).toHaveLength(1);
    expect(report.problems[0]).toContain("teamMembers.part-0002.json.gz");
    expect(report.problems[0]).toContain("authentication check");
  });

  it("throws WrongKeyError for a key that does not open the vault, never a corruption report", async () => {
    const f = await buildRun();
    await expect(verifyRun(f.store, f.runId, { masterKey: randomBytes(32) })).rejects.toBeInstanceOf(WrongKeyError);
  });

  it("tells a damaged copy of the wrapped key from a wrong key", async () => {
    const f = await buildRun();
    await rewriteManifest(f, (manifest) => {
      if (manifest.encryption === "none") throw new Error("fixture is encrypted");
      const wrapped = Buffer.from(manifest.encryption.wrappedDataKey, "base64");
      manifest.encryption.wrappedDataKey = flipByte(wrapped).toString("base64");
    });

    const error = await verifyRun(f.store, f.runId, { masterKey: f.masterKey }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(WrongKeyError);
    expect((error as Error).message).toMatch(/right key/);
    expect((error as Error).message).toMatch(/damaged/);
    expect((error as Error).message).toMatch(/--run/);

    const wrong = await verifyRun(f.store, f.runId, { masterKey: randomBytes(32) }).catch((e: unknown) => e);
    expect((wrong as Error).message).not.toMatch(/damaged/);
  });

  it("turns a store that fails to hand over a file into a problem, not a crash", async () => {
    const f = await buildRun();
    const resolved = await run(f);
    f.store.failNth("download", 1, new Error("network down"));

    const report = await verifyRun(f.store, resolved, { masterKey: f.masterKey });
    expect(report.ok).toBe(false);
    expect(report.problems).toHaveLength(1);
    expect(report.problems[0]).toMatch(/could not be read/);
  });

  it("never puts key material in a report", async () => {
    const f = await buildRun();
    await changeFile(f.store, `${f.runPath}/${PART_1}`, (bytes) => flipByte(bytes));
    const text = JSON.stringify(await verifyRun(f.store, f.runId, { masterKey: f.masterKey }));
    for (const secret of [f.masterKey, f.dataKey]) {
      expect(text).not.toContain(secret.toString("base64"));
      expect(text).not.toContain(secret.toString("hex"));
    }
  });

  describe("blob index and pool files", () => {
    it("checks the stored blob index, and samples pool files only when asked", async () => {
      const f = await buildRun({ blobs: BLOBS });
      const none = await verifyRun(f.store, f.runId, { masterKey: f.masterKey });
      expect(none).toEqual({ ok: true, keyChecked: true, checked: 4, problems: [] });

      const sampled = await verifyRun(f.store, f.runId, { masterKey: f.masterKey, sampleBlobs: 5 });
      expect(sampled).toEqual({ ok: true, keyChecked: true, checked: 6, problems: [] });
    });

    it("leaves pool files bigger than sampleMaxBytes unread when sampling, and reads every size when it is not given", async () => {
      const small = { store: "main" as const, pathname: "archive/small.txt", bytes: Buffer.from("AAAA") };
      const large = { store: "assets" as const, pathname: "assets/c1/large.bin", bytes: randomBytes(2000) };
      const f = await buildRun({ blobs: [small, large] });
      const largeEntry = f.blobEntries.find((e) => e.pathname === large.pathname);
      if (!largeEntry) throw new Error("fixture has the large file");
      await changeFile(f.store, largeEntry.driveFileId, (bytes) => flipByte(bytes));

      // No limit (today's behavior): the damaged large file is found.
      const open = vi.spyOn(f.store, "openStream");
      const all = await verifyRun(f.store, f.runId, { masterKey: f.masterKey, sampleBlobs: 10 });
      expect(all.ok).toBe(false);
      expect(all.problems.join("\n")).toContain(largeEntry.driveFileName);
      expect(open).toHaveBeenCalledTimes(2);

      // A limit below its size: the large file is neither read nor counted, the small one still is.
      open.mockClear();
      const capped = await verifyRun(f.store, f.runId, { masterKey: f.masterKey, sampleBlobs: 10, sampleMaxBytes: 1999 });
      expect(capped).toEqual({ ok: true, keyChecked: true, checked: 5, problems: [] });
      expect(open).toHaveBeenCalledTimes(1);

      // A file exactly at the limit is still sampled.
      const exact = await verifyRun(f.store, f.runId, { masterKey: f.masterKey, sampleBlobs: 10, sampleMaxBytes: 2000 });
      expect(exact.ok).toBe(false);

      // The limit never turns sampling on by itself.
      open.mockClear();
      const off = await verifyRun(f.store, f.runId, { masterKey: f.masterKey, sampleMaxBytes: 1999 });
      expect(off.checked).toBe(4);
      expect(open).not.toHaveBeenCalled();
    });

    it("names a damaged blob index", async () => {
      const f = await buildRun({ blobs: BLOBS });
      await changeFile(f.store, `${f.runPath}/blobs-index.json.gz`, (bytes) => flipByte(bytes));
      const report = await verifyRun(f.store, f.runId, { masterKey: null });
      expect(report.ok).toBe(false);
      expect(report.problems[0]).toContain("blobs-index.json.gz");
    });

    it("finds a flipped pool file, a missing one, and one swapped for another", async () => {
      const f = await buildRun({ blobs: BLOBS });
      const [main, assets] = f.blobEntries;
      await changeFile(f.store, main.driveFileId, (bytes) => flipByte(bytes));
      await changeFile(f.store, assets.driveFileId, () => null);

      const report = await verifyRun(f.store, f.runId, { masterKey: f.masterKey, sampleBlobs: 10 });
      expect(report.ok).toBe(false);
      expect(report.problems).toHaveLength(2);
      expect(report.problems.join("\n")).toContain(main.driveFileName);
      expect(report.problems.join("\n")).toContain(assets.driveFileName);

      const g = await buildRun({ blobs: [BLOBS[0], { ...BLOBS[1], store: "main" as const }] });
      const [a, b] = g.blobEntries;
      const aBytes = readFile(g.store, a.driveFileId);
      const bBytes = readFile(g.store, b.driveFileId);
      await changeFile(g.store, a.driveFileId, () => bBytes);
      await changeFile(g.store, b.driveFileId, () => aBytes);
      const swapped = await verifyRun(g.store, g.runId, { masterKey: g.masterKey, sampleBlobs: 10 });
      expect(swapped.ok).toBe(false);
      expect(swapped.problems).toHaveLength(2);
      expect(swapped.problems[0]).toContain("authentication check");
    });

    it("checks the plaintext hash of a pooled file in a plaintext run", async () => {
      const f = await buildRun({ encrypt: false, blobs: BLOBS });
      await rewriteBlobIndex(f, (entries) => {
        entries[0].sha256 = "0".repeat(64);
      });
      const report = await verifyRun(f.store, f.runId, { masterKey: null, sampleBlobs: 10 });
      expect(report.ok).toBe(false);
      expect(report.problems).toHaveLength(1);
      expect(report.problems[0]).toContain(f.blobEntries[0].driveFileName);
      expect(report.problems[0]).toMatch(/checksum/);
    });

    it("turns a damaged nonce or tag in the index into a problem for that file, not a crash", async () => {
      const f = await buildRun({ blobs: BLOBS });
      await rewriteBlobIndex(f, (entries) => {
        entries[1].crypt = { nonce: "AAAA", tag: "AAAA" };
      });
      const report = await verifyRun(f.store, f.runId, { masterKey: f.masterKey, sampleBlobs: 10 });
      expect(report.ok).toBe(false);
      expect(report.problems).toHaveLength(1);
      expect(report.problems[0]).toContain(f.blobEntries[1].driveFileName);
    });
  });
});

describe("an unencrypted run when a master key is given", () => {
  it("loadSnapshot refuses it before reading any file: a vault meant to be locked must not trust a planted unlocked night", async () => {
    const f = await buildRun({ encrypt: false });
    const resolved = await run(f);
    const download = vi.spyOn(f.store, "download");

    const error = await loadSnapshot(f.store, resolved, { masterKey: f.masterKey }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(UnencryptedBackupError);
    expect(error).not.toBeInstanceOf(BackupIntegrityError);
    const message = (error as Error).message;
    expect(message).toMatch(/NOT encrypted/);
    expect(message).toMatch(/--allow-unencrypted/);
    expect(message).toMatch(/Nothing was changed/);
    // Fixed text: nothing from the manifest or the key.
    expect(message).not.toContain(f.masterKey.toString("base64"));
    expect(download).not.toHaveBeenCalled();
  });

  it("loadSnapshot loads it when told to (a night from before the key existed), and with no key at all", async () => {
    const f = await buildRun({ encrypt: false });
    const allowed = await loadSnapshot(f.store, await run(f), { masterKey: f.masterKey, allowUnencrypted: true });
    expect(allowed.snapshot.tables.clients).toHaveLength(1);
    const keyless = await loadSnapshot(f.store, await run(f), { masterKey: null });
    expect(keyless.snapshot.tables.clients).toHaveLength(1);
  });

  it("allowUnencrypted changes nothing for an encrypted run, which still needs its key", async () => {
    const f = await buildRun();
    const opened = await loadSnapshot(f.store, await run(f), { masterKey: f.masterKey, allowUnencrypted: true });
    expect(opened.snapshot.tables.clients).toHaveLength(1);
    await expect(loadSnapshot(f.store, await run(f), { masterKey: null, allowUnencrypted: true })).rejects.toBeInstanceOf(EncryptionKeyRequiredError);
  });

  it("restoreBlobs refuses it before putting anything, and works when told to", async () => {
    const f = await buildRun({ encrypt: false, blobs: BLOBS });
    const put = vi.fn(async () => ({ url: "https://new.example/x" }));

    await expect(restoreBlobs(f.store, await run(f), { main: { put }, assets: { put } }, { masterKey: f.masterKey })).rejects.toBeInstanceOf(UnencryptedBackupError);
    expect(put).not.toHaveBeenCalled();

    const outcome = await restoreBlobs(f.store, await run(f), { main: { put }, assets: { put } }, { masterKey: f.masterKey, allowUnencrypted: true });
    expect(outcome).toMatchObject({ put: 2, problems: [] });
    const keyless = await restoreBlobs(f.store, await run(f), { main: { put }, assets: { put } }, { masterKey: null });
    expect(keyless.put).toBe(2);
  });
});

describe("loadSnapshot", () => {
  it("returns the database as a snapshot: parts joined in order, timestamps kept as ISO text, counts from the manifest", async () => {
    const f = await buildRun();
    const { snapshot, report } = await loadSnapshot(f.store, await run(f), { masterKey: f.masterKey });

    expect(report).toEqual({ ok: true, keyChecked: true, checked: 3, problems: [] });
    expect(snapshot.version).toBe(2); // the fixture default: an older version, which may hold fewer tables
    expect(snapshot.createdAt).toBe("2026-12-03T06:04:30.000Z");
    expect(snapshot.counts).toEqual({ teamMembers: 3, clients: 1 });
    expect(snapshot.tables.teamMembers.map((row) => row.id)).toEqual(["tm1", "tm2", "tm3"]);
    // Not revived to Dates: Prisma reads DateTime strings itself, and a reviver would also change text and JSON that look like timestamps.
    expect(snapshot.tables.teamMembers[0].createdAt).toBe("2026-08-12T10:30:00.000Z");
    // The tables the Drive copy leaves out are simply absent.
    expect(snapshot.tables).not.toHaveProperty("sessions");
    expect(snapshot.tables).not.toHaveProperty("verificationTokens");
  });

  it("hands text and JSON values that only look like timestamps to the restore exactly as written", async () => {
    // A note that is just a timestamp is text: as a Date it makes Prisma refuse the whole restore.
    // A JSON value is data: "2026-01-01T08:00:00Z" must not come back as "2026-01-01T08:00:00.000Z".
    const tables = {
      clientNotes: [
        { id: "n1", body: "2026-12-03T10:00:00.000Z", createdAt: new Date("2026-08-12T10:30:00.000Z") },
        { id: "n2", body: "2026-12-03T10:00:00+02:00", createdAt: new Date("2026-08-13T10:30:00.000Z") },
      ],
      teamMembers: [{ id: "tm1", notificationPreferences: { quiet: { from: "2026-01-01T08:00:00Z", list: ["2026-01-01T08:00:00+01:00"] } } }],
    };
    const f = await buildRun({ tables });
    const { snapshot } = await loadSnapshot(f.store, await run(f), { masterKey: f.masterKey });
    expect(snapshot.tables.clientNotes.map((row) => row.body)).toEqual(["2026-12-03T10:00:00.000Z", "2026-12-03T10:00:00+02:00"]);
    expect(snapshot.tables.teamMembers[0].notificationPreferences).toEqual({ quiet: { from: "2026-01-01T08:00:00Z", list: ["2026-01-01T08:00:00+01:00"] } });
  });

  it("loads a plaintext run with no key", async () => {
    const f = await buildRun({ encrypt: false });
    const { snapshot } = await loadSnapshot(f.store, await run(f), { masterKey: null });
    expect(snapshot.tables.clients).toHaveLength(1);
  });

  it("refuses an encrypted run with no key, before reading any file, and names BACKUP_ENCRYPTION_KEY", async () => {
    const f = await buildRun();
    const resolved = await run(f);
    const download = vi.spyOn(f.store, "download");

    const error = await loadSnapshot(f.store, resolved, { masterKey: null }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(EncryptionKeyRequiredError);
    expect((error as Error).message).toContain("BACKUP_ENCRYPTION_KEY");
    expect(download).not.toHaveBeenCalled();
  });

  it("says wrong key, not corrupt, when the key does not open the vault", async () => {
    const f = await buildRun();
    const error = await loadSnapshot(f.store, await run(f), { masterKey: randomBytes(32) }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(WrongKeyError);
    expect(error).not.toBeInstanceOf(BackupIntegrityError);
  });

  it("says the key does not open this backup, to check the key and try another night, and never points at vault-key.json (the command cannot read it)", async () => {
    const f = await buildRun();
    await rewriteManifest(f, (manifest) => {
      if (manifest.encryption === "none") throw new Error("fixture is encrypted");
      manifest.encryption.wrapTag = flipByte(Buffer.from(manifest.encryption.wrapTag, "base64")).toString("base64");
    });

    const error = await loadSnapshot(f.store, await run(f), { masterKey: f.masterKey }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(WrongKeyError);
    expect(error).not.toBeInstanceOf(BackupIntegrityError);
    const message = (error as Error).message;
    expect(message).toMatch(/does not open this backup/);
    expect(message).toMatch(/looks like the right key.*damaged/);
    expect(message).toMatch(/BACKUP_ENCRYPTION_KEY \(or --key-file\).*another night with --run/);
    expect(message).toMatch(/every night fails.*cannot be read without the right key/);
    // The restore command reads the key out of manifest.json only: pointing at a copy of vault-key.json would be a dead end.
    expect(message).not.toMatch(/vault-key/);
    // Fixed text: no key bytes.
    expect(message).not.toContain(f.masterKey.toString("base64"));
  });

  it("throws BackupIntegrityError naming a flipped part, with no key needed to find it", async () => {
    const f = await buildRun();
    await changeFile(f.store, `${f.runPath}/${PART_1}`, (bytes) => flipByte(bytes, 5));

    const error = await loadSnapshot(f.store, await run(f), { masterKey: f.masterKey }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BackupIntegrityError);
    expect((error as Error).message).toContain("teamMembers.part-0001.json.gz");
    expect((error as BackupIntegrityError).problems).toHaveLength(1);
  });

  it("lists every problem in the message", async () => {
    const f = await buildRun();
    await changeFile(f.store, `${f.runPath}/${PART_1}`, (bytes) => flipByte(bytes));
    await changeFile(f.store, `${f.runPath}/${PART_2}`, () => null);

    const error = (await loadSnapshot(f.store, await run(f), { masterKey: f.masterKey }).catch((e: unknown) => e)) as BackupIntegrityError;
    expect(error.problems).toHaveLength(2);
    expect(error.message).toContain("teamMembers.part-0001.json.gz");
    expect(error.message).toContain("teamMembers.part-0002.json.gz");
  });

  it("throws BackupIntegrityError for a deleted part", async () => {
    const f = await buildRun();
    await changeFile(f.store, `${f.runPath}/${CLIENTS_PART}`, () => null);
    await expect(loadSnapshot(f.store, await run(f), { masterKey: f.masterKey })).rejects.toThrow(/clients\.part-0001\.json\.gz.*missing/);
  });

  it("throws BackupIntegrityError when the manifest's row count disagrees with the part", async () => {
    const f = await buildRun();
    await rewriteManifest(f, (manifest) => {
      manifest.tables.clients.rows = 9;
    });
    await expect(loadSnapshot(f.store, await run(f), { masterKey: f.masterKey })).rejects.toBeInstanceOf(BackupIntegrityError);
  });

  it("surfaces a part moved to another name as a failed authentication check", async () => {
    const f = await buildRun();
    const first = readFile(f.store, `${f.runPath}/${PART_1}`);
    await changeFile(f.store, `${f.runPath}/${PART_2}`, () => first);
    await rewriteManifest(f, (manifest) => {
      const [one, two] = manifest.tables.teamMembers.parts;
      manifest.tables.teamMembers.parts[1] = { ...one, file: two.file, rows: two.rows };
    });

    const error = (await loadSnapshot(f.store, await run(f), { masterKey: f.masterKey }).catch((e: unknown) => e)) as BackupIntegrityError;
    expect(error).toBeInstanceOf(BackupIntegrityError);
    expect(error.message).toContain("teamMembers.part-0002.json.gz");
    expect(error.message).toContain("authentication check");
    // A tag failure on one file is a damaged or swapped file, not the wrong key.
    expect(error).not.toBeInstanceOf(WrongKeyError);
  });

  it("does not let a damaged blob index stand in the way of restoring the database", async () => {
    const f = await buildRun({ blobs: BLOBS });
    await changeFile(f.store, `${f.runPath}/blobs-index.json.gz`, (bytes) => flipByte(bytes));
    const { snapshot } = await loadSnapshot(f.store, await run(f), { masterKey: f.masterKey });
    expect(snapshot.counts.teamMembers).toBe(3);
  });

  it("revives dates in table rows only: the blob index keeps its timestamps as text", async () => {
    const f = await buildRun({ blobs: BLOBS });
    const entries = await readBlobIndex(f.store, await run(f), { masterKey: f.masterKey });
    expect(entries).toHaveLength(2);
    expect(typeof entries[0].uploadedAt).toBe("string");
    expect(entries[0].uploadedAt).toBe("2026-11-30T12:00:00.000Z");
  });

  describe("from a downloaded folder", () => {
    const dirs: string[] = [];
    afterEach(async () => {
      await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
    });

    it("restores from a LocalFolderStore (no md5, ids are paths), and can tell a flipped byte there too", async () => {
      const f = await buildRun({ blobs: BLOBS });
      const dir = await mkdtemp(join(tmpdir(), "restore-folder-"));
      dirs.push(dir);
      for (const file of f.store.files()) {
        await mkdir(dirname(join(dir, file.path)), { recursive: true });
        await writeFile(join(dir, file.path), file.bytes);
      }

      const local = new LocalFolderStore(dir);
      const resolved = await resolveRun(local, "latest");
      const { snapshot } = await loadSnapshot(local, resolved, { masterKey: f.masterKey });
      expect(snapshot.counts).toEqual({ teamMembers: 3, clients: 1 });
      const verified = await verifyRun(local, resolved, { masterKey: f.masterKey, sampleBlobs: 10 });
      expect(verified).toEqual({ ok: true, keyChecked: true, checked: 6, problems: [] });

      await writeFile(join(dir, f.runPath, PART_1), flipByte(readFile(f.store, `${f.runPath}/${PART_1}`)));
      const damaged = await verifyRun(local, resolved, { masterKey: null });
      expect(damaged.ok).toBe(false);
      expect(damaged.problems[0]).toContain("teamMembers.part-0001.json.gz");
    });
  });
});

describe("several files with one name (a lost Drive answer can leave a copy behind)", () => {
  const ORDERS = ["good copy listed first", "damaged copy listed first"] as const;

  /** Leaves two files at `path`: the real bytes and a damaged copy of them, in the order asked for. */
  async function twoCopies(f: Fixture, path: string, order: (typeof ORDERS)[number], damage: (bytes: Buffer) => Buffer = (bytes) => flipByte(bytes, 3)) {
    const good = readFile(f.store, path);
    if (order === ORDERS[0]) {
      await addDuplicate(f.store, path, damage(good));
    } else {
      await changeFile(f.store, path, () => damage(good));
      await addDuplicate(f.store, path, good);
    }
    expect(f.store.files().filter((file) => file.path === path)).toHaveLength(2);
  }

  describe.each(ORDERS)("%s", (order) => {
    it("a table part: the copy that matches the manifest is the one read", async () => {
      const f = await buildRun();
      await twoCopies(f, `${f.runPath}/${PART_1}`, order);

      expect(await verifyRun(f.store, f.runId, { masterKey: f.masterKey })).toMatchObject({ ok: true, problems: [] });
      expect(await verifyRun(f.store, f.runId, { masterKey: null })).toMatchObject({ ok: true, problems: [] });
      const { snapshot } = await loadSnapshot(f.store, await run(f), { masterKey: f.masterKey });
      expect(snapshot.tables.teamMembers.map((row) => row.id)).toEqual(["tm1", "tm2", "tm3"]);
    });

    it("the blob index: the copy that matches the manifest is the one read", async () => {
      const f = await buildRun({ blobs: BLOBS });
      await twoCopies(f, `${f.runPath}/blobs-index.json.gz`, order);

      expect(await verifyRun(f.store, f.runId, { masterKey: f.masterKey })).toMatchObject({ ok: true, problems: [] });
      const entries = await readBlobIndex(f.store, await run(f), { masterKey: f.masterKey });
      expect(entries.map((e) => e.pathname)).toEqual(["archive/notes.txt", "assets/c1/logo.png"]);
    });

    it("a pooled file: the copy that opens and matches the index is the one restored, in memory", async () => {
      const f = await buildRun({ blobs: BLOBS });
      await twoCopies(f, `blobs/main/${f.blobEntries[0].driveFileName}`, order);

      const report = await verifyRun(f.store, f.runId, { masterKey: f.masterKey, sampleBlobs: 10 });
      expect(report).toMatchObject({ ok: true, problems: [] });
      const { target, stored } = fakeTarget();
      const outcome = await restoreBlobs(f.store, await run(f), { main: target, assets: target }, { masterKey: f.masterKey });
      expect(outcome).toMatchObject({ put: 2, problems: [] });
      expect(stored.find((s) => s.pathname === "archive/notes.txt")?.bytes.toString()).toBe("AAAA");
    });

    it("a pooled file: and when it is streamed because it is big", async () => {
      const f = await buildRun({ blobs: BLOBS });
      await twoCopies(f, `blobs/main/${f.blobEntries[0].driveFileName}`, order);

      const { target, stored } = fakeTarget();
      const outcome = await restoreBlobs(f.store, await run(f), { main: target, assets: target }, { masterKey: f.masterKey, bufferLimit: 1 });
      expect(outcome).toMatchObject({ put: 2, problems: [] });
      expect(stored.every((s) => s.streamed)).toBe(true);
      expect(stored.find((s) => s.pathname === "archive/notes.txt")?.bytes.toString()).toBe("AAAA");
    });
  });

  it("a copy of the wrong size is passed over without being trusted, whichever way round", async () => {
    for (const order of ORDERS) {
      const f = await buildRun({ blobs: BLOBS });
      await twoCopies(f, `blobs/main/${f.blobEntries[0].driveFileName}`, order, (bytes) => bytes.subarray(0, bytes.length - 1));
      const { target, stored } = fakeTarget();
      const opened = vi.spyOn(f.store, "openStream");
      const outcome = await restoreBlobs(f.store, await run(f), { main: target, assets: target }, { masterKey: f.masterKey, bufferLimit: 1 });
      expect(outcome, order).toMatchObject({ put: 2, problems: [] });
      expect(stored.find((s) => s.pathname === "archive/notes.txt")?.bytes.toString()).toBe("AAAA");
      // The size in the index settles which copy to stream, so no file is read twice to choose.
      expect(opened).toHaveBeenCalledTimes(2);
    }
  });

  it("reads the copy of a part whose size is right first, and only that one when it is good", async () => {
    for (const order of ORDERS) {
      const f = await buildRun();
      await twoCopies(f, `${f.runPath}/${PART_1}`, order, (bytes) => bytes.subarray(0, bytes.length - 1));
      const resolved = await run(f);
      const download = vi.spyOn(f.store, "download");
      const { snapshot } = await loadSnapshot(f.store, resolved, { masterKey: f.masterKey });
      expect(snapshot.tables.teamMembers).toHaveLength(3);
      // Three part files (two of teamMembers, one of clients) and no extra read for the cut-short copy.
      expect(download, order).toHaveBeenCalledTimes(3);
    }
  });

  it("a copy that cannot be read does not end the search: the next copy is tried", async () => {
    const f = await buildRun();
    await twoCopies(f, `${f.runPath}/${PART_1}`, "damaged copy listed first");
    const resolved = await run(f);
    // The first download from here on (the damaged copy of teamMembers part 1, listed first) fails.
    f.store.failNth("download", 1, new Error("connection reset"));
    const { snapshot } = await loadSnapshot(f.store, resolved, { masterKey: f.masterKey });
    expect(snapshot.tables.teamMembers.map((row) => row.id)).toEqual(["tm1", "tm2", "tm3"]);
  });

  it("a pooled file whose only copy is the wrong size is reported as cut short, never as missing", async () => {
    const f = await buildRun({ blobs: BLOBS });
    const pooled = `blobs/main/${f.blobEntries[0].driveFileName}`;
    await changeFile(f.store, pooled, (bytes) => bytes.subarray(0, bytes.length - 1));

    const report = await verifyRun(f.store, f.runId, { masterKey: f.masterKey, sampleBlobs: 10 });
    // Read as a stream, a locked file that lost a byte fails its authentication check before its size can be compared.
    expect(report.problems).toHaveLength(1);
    expect(report.problems[0]).toContain(f.blobEntries[0].driveFileName);
    expect(report.problems[0]).not.toMatch(/missing/);

    for (const bufferLimit of [undefined, 1]) {
      const { target } = fakeTarget();
      const outcome = await restoreBlobs(f.store, await run(f), { main: target, assets: target }, { masterKey: f.masterKey, bufferLimit });
      expect(outcome.problems, String(bufferLimit)).toHaveLength(1);
      expect(outcome.problems[0], String(bufferLimit)).not.toMatch(/missing/);
      // In memory the size is compared first.
      if (bufferLimit === undefined) expect(outcome.problems[0]).toMatch(/bytes but the blob index says 4/);
      expect(outcome.put).toBe(1);
    }
  });

  it("when no copy is good the problem is the damage, not a missing file, and nothing damaged is handed over", async () => {
    const f = await buildRun({ blobs: BLOBS });
    const pooled = `blobs/main/${f.blobEntries[0].driveFileName}`;
    await changeFile(f.store, pooled, (bytes) => flipByte(bytes, 1));
    await addDuplicate(f.store, pooled, flipByte(readFile(f.store, pooled), 2));
    const part = `${f.runPath}/${PART_1}`;
    await changeFile(f.store, part, (bytes) => flipByte(bytes, 1));
    await addDuplicate(f.store, part, flipByte(readFile(f.store, part), 2));

    const report = await verifyRun(f.store, f.runId, { masterKey: f.masterKey, sampleBlobs: 10 });
    expect(report.ok).toBe(false);
    expect(report.problems.some((p) => p.includes("teamMembers.part-0001.json.gz") && /checksum/.test(p))).toBe(true);
    expect(report.problems.some((p) => p.includes(f.blobEntries[0].driveFileName) && !/missing/.test(p))).toBe(true);
    expect(report.problems.join("\n")).not.toMatch(/missing from/);

    for (const bufferLimit of [undefined, 1]) {
      const { target, stored } = fakeTarget();
      const outcome = await restoreBlobs(f.store, await run(f), { main: target, assets: target }, { masterKey: f.masterKey, bufferLimit });
      expect(outcome.put, String(bufferLimit)).toBe(1);
      expect(outcome.problems, String(bufferLimit)).toHaveLength(1);
      expect(outcome.problems[0]).toContain(f.blobEntries[0].driveFileName);
      expect(stored.map((s) => s.pathname)).toEqual(["assets/c1/logo.png"]);
    }
  });
});

describe("what a pooled file's Drive properties say", () => {
  /** Sets the Drive properties of a pooled file without changing its bytes. */
  async function setProperties(f: Fixture, driveFileName: string, appProperties: Record<string, string>): Promise<void> {
    const blobs = (await f.store.list(f.store.rootId)).find((e) => e.isFolder && e.name === "blobs");
    const main = (await f.store.list((blobs as { id: string }).id)).find((e) => e.isFolder && e.name === "main");
    const folderId = (main as { id: string }).id;
    const file = (await f.store.list(folderId)).find((e) => e.name === driveFileName);
    await f.store.upload(folderId, driveFileName, await f.store.download((file as { id: string }).id), { appProperties });
  }

  it("are never trusted: wrong or keyed-looking ones do not stop a good file, and right-looking ones do not save a bad one", async () => {
    const f = await buildRun({ blobs: BLOBS });
    const [first] = f.blobEntries;

    // A keyed run's properties are keyed hashes and a sealed box, not the plaintext sha256 the old ones held.
    await setProperties(f, first.driveFileName, { sha256: "f".repeat(64), etag: "0".repeat(64), sha256Box: "bm90IHRoZSByZWFsIGJveA==" });
    const good = fakeTarget();
    expect(await restoreBlobs(f.store, await run(f), { main: good.target, assets: good.target }, { masterKey: f.masterKey })).toMatchObject({ put: 2, problems: [] });
    expect(await verifyRun(f.store, f.runId, { masterKey: f.masterKey, sampleBlobs: 10 })).toMatchObject({ ok: true, problems: [] });

    // Properties that claim the index's own sha256 do not make a damaged file pass: only the locked index and the tag decide.
    await changeFile(f.store, `blobs/main/${first.driveFileName}`, (bytes) => flipByte(bytes, 1));
    await setProperties(f, first.driveFileName, { sha256: first.sha256, etag: first.etag });
    const bad = fakeTarget();
    const outcome = await restoreBlobs(f.store, await run(f), { main: bad.target, assets: bad.target }, { masterKey: f.masterKey });
    expect(outcome.problems).toHaveLength(1);
    expect(bad.stored.map((s) => s.pathname)).toEqual(["assets/c1/logo.png"]);
  });
});

describe("free text from the backup never reaches a message raw", () => {
  const ESC = String.fromCharCode(27);
  const NAME_OTHER = "The manifest names a blob index file other than blobs-index.json.gz, so the blob index cannot be trusted";

  describe("the blob index file name in the manifest", () => {
    async function withIndexName(name: string) {
      const f = await buildRun({ blobs: BLOBS });
      await rewriteManifest(f, (manifest) => {
        if (manifest.blobs.index) manifest.blobs.index.file = name;
      });
      return f;
    }

    it("must be the name the writer always uses; any other is one fixed message, whatever it holds", async () => {
      for (const name of [`evil${ESC}[2Jindex.json.gz`, "other-index.json.gz", "../blobs-index.json.gz", "blobs-index.json.gz "]) {
        const f = await withIndexName(name);
        for (const masterKey of [null, f.masterKey]) {
          const report = await verifyRun(f.store, f.runId, { masterKey, sampleBlobs: 10 });
          expect(report.ok, JSON.stringify(name)).toBe(false);
          expect(report.problems).toEqual([NAME_OTHER]);
        }
        const error = (await readBlobIndex(f.store, await run(f), { masterKey: f.masterKey }).catch((e: unknown) => e)) as BackupIntegrityError;
        expect(error).toBeInstanceOf(BackupIntegrityError);
        expect(error.problems).toEqual([NAME_OTHER]);
        expect(error.message).not.toContain(ESC);
        expect(error.message).not.toContain("evil");
      }
    });

    it("stops the files from being restored but not the database, and nothing is put anywhere", async () => {
      const f = await withIndexName(`evil${ESC}[2Jindex.json.gz`);
      const { snapshot } = await loadSnapshot(f.store, await run(f), { masterKey: f.masterKey });
      expect(snapshot.tables.clients).toHaveLength(1);

      const { target, put } = fakeTarget();
      await expect(restoreBlobs(f.store, await run(f), { main: target, assets: target }, { masterKey: f.masterKey })).rejects.toBeInstanceOf(BackupIntegrityError);
      expect(put).not.toHaveBeenCalled();
    });

    it("names the real file in its other messages, never the one the manifest gives", async () => {
      const f = await buildRun({ blobs: BLOBS });
      await changeFile(f.store, `${f.runPath}/blobs-index.json.gz`, (bytes) => flipByte(bytes, 4));
      const report = await verifyRun(f.store, f.runId, { masterKey: f.masterKey });
      expect(report.problems[0]).toMatch(/^blobs-index\.json\.gz /);
    });
  });

  describe("a pooled file's name and pathname from an unlocked blob index", () => {
    it("have control characters replaced before they are printed, and still say which file", async () => {
      const f = await buildRun({ encrypt: false, blobs: BLOBS });
      await rewriteBlobIndex(f, (entries) => {
        // ESC, CR LF, the 8-bit escape introducer U+009B and a line separator U+2028: all must go.
        entries[0].pathname = `dir/a${ESC}[31mb\r\ntxt${String.fromCharCode(0x9b)}x${String.fromCharCode(0x2028)}y`;
        entries[0].driveFileName = `pool${ESC}[0mname`;
      });
      await changeFile(f.store, `blobs/main/${f.blobEntries[0].driveFileName}`, () => null);

      const report = await verifyRun(f.store, f.runId, { masterKey: null, sampleBlobs: 10 });
      expect(report.ok).toBe(false);
      const { target } = fakeTarget();
      const outcome = await restoreBlobs(f.store, await run(f), { main: target, assets: target }, { masterKey: null });

      for (const text of [report.problems.join("\n"), outcome.problems.join("\n")]) {
        expect(text).not.toContain(ESC);
        expect(text).not.toMatch(/[\r\u0000-\u0008\u000b-\u001f]/);
        expect(text).toContain("dir/a?[31mb??txt?x?y");
        expect(text).not.toMatch(/[\u0080-\u009f\u2028\u2029]/);
        expect(text).toContain("blobs/main/pool?[0mname");
        expect(text).toContain("is missing from the pool folder");
      }
    });

    it("are cut at a sensible length", async () => {
      const f = await buildRun({ encrypt: false, blobs: BLOBS });
      await rewriteBlobIndex(f, (entries) => {
        entries[0].pathname = `long/${"x".repeat(5000)}`;
      });
      await changeFile(f.store, `blobs/main/${f.blobEntries[0].driveFileName}`, () => null);
      const report = await verifyRun(f.store, f.runId, { masterKey: null, sampleBlobs: 10 });
      expect(report.problems[0].length).toBeLessThan(700);
      expect(report.problems[0]).toContain("...");
    });
  });
});

describe("restoreBlobs", () => {
  it("puts each file into its own store under its original path, with the decrypted bytes", async () => {
    const f = await buildRun({ blobs: BLOBS });
    const main = fakeTarget();
    const assets = fakeTarget();

    const result = await restoreBlobs(f.store, await run(f), { main: main.target, assets: assets.target }, { masterKey: f.masterKey });

    expect(result).toEqual({ put: 2, rewritten: 0, problems: [] });
    expect(main.stored).toEqual([{ pathname: "archive/notes.txt", bytes: Buffer.from("AAAA"), streamed: false }]);
    expect(assets.stored).toEqual([{ pathname: "assets/c1/logo.png", bytes: Buffer.from("BBBB"), streamed: false }]);
  });

  it("checks the hash BEFORE it puts: a file that fails is skipped and reported, the rest go on", async () => {
    const f = await buildRun({ encrypt: false, blobs: BLOBS });
    await rewriteBlobIndex(f, (entries) => {
      entries[0].sha256 = "0".repeat(64);
    });
    const main = fakeTarget();
    const assets = fakeTarget();

    const result = await restoreBlobs(f.store, await run(f), { main: main.target, assets: assets.target }, { masterKey: null });

    expect(main.put).not.toHaveBeenCalled();
    expect(assets.put).toHaveBeenCalledTimes(1);
    expect(result.put).toBe(1);
    expect(result.problems).toHaveLength(1);
    expect(result.problems[0]).toContain("archive/notes.txt");
    expect(result.problems[0]).toMatch(/checksum/);
  });

  it("does not put a file whose authentication check fails, even when it is swapped with another of the same size", async () => {
    const f = await buildRun({ blobs: [BLOBS[0], { ...BLOBS[1], store: "main" as const }] });
    const [a, b] = f.blobEntries;
    const aBytes = readFile(f.store, a.driveFileId);
    const bBytes = readFile(f.store, b.driveFileId);
    await changeFile(f.store, a.driveFileId, () => bBytes);
    await changeFile(f.store, b.driveFileId, () => aBytes);
    const main = fakeTarget();

    const result = await restoreBlobs(f.store, await run(f), { main: main.target }, { masterKey: f.masterKey });

    expect(main.put).not.toHaveBeenCalled();
    expect(result.put).toBe(0);
    expect(result.problems).toHaveLength(2);
    expect(result.problems[0]).toContain("authentication check");
  });

  it("reports a pooled file that is missing", async () => {
    const f = await buildRun({ blobs: BLOBS });
    await changeFile(f.store, f.blobEntries[0].driveFileId, () => null);
    const main = fakeTarget();
    const assets = fakeTarget();

    const result = await restoreBlobs(f.store, await run(f), { main: main.target, assets: assets.target }, { masterKey: f.masterKey });
    expect(result.put).toBe(1);
    expect(result.problems).toEqual([expect.stringContaining("archive/notes.txt")]);
  });

  it("carries on after a put fails, and reports it", async () => {
    const f = await buildRun({ blobs: BLOBS });
    const main = fakeTarget();
    main.put.mockRejectedValueOnce(new Error("store is full"));
    const assets = fakeTarget();

    const result = await restoreBlobs(f.store, await run(f), { main: main.target, assets: assets.target }, { masterKey: f.masterKey });
    expect(result.put).toBe(1);
    expect(result.problems).toHaveLength(1);
    expect(result.problems[0]).toContain("archive/notes.txt");
  });

  it("turns a damaged nonce or tag into a problem for that file, not a crash", async () => {
    const f = await buildRun({ blobs: BLOBS });
    await rewriteBlobIndex(f, (entries) => {
      entries[0].crypt = { nonce: "AAAA", tag: "AAAA" };
    });
    const main = fakeTarget();
    const assets = fakeTarget();

    const result = await restoreBlobs(f.store, await run(f), { main: main.target, assets: assets.target }, { masterKey: f.masterKey });
    expect(result.put).toBe(1);
    expect(result.problems).toEqual([expect.stringContaining("archive/notes.txt")]);
  });

  it("leaves out a store it has no target for", async () => {
    const f = await buildRun({ blobs: BLOBS });
    const main = fakeTarget();
    const result = await restoreBlobs(f.store, await run(f), { main: main.target }, { masterKey: f.masterKey });
    expect(result).toEqual({ put: 1, rewritten: 0, problems: [] });
  });

  it("does nothing for a run that has no blob index", async () => {
    const f = await buildRun();
    const main = fakeTarget();
    const result = await restoreBlobs(f.store, await run(f), { main: main.target }, { masterKey: f.masterKey });
    expect(result).toEqual({ put: 0, rewritten: 0, problems: [] });
    expect(main.put).not.toHaveBeenCalled();
  });

  it("needs the key for an encrypted run, and says wrong key for the wrong one", async () => {
    const f = await buildRun({ blobs: BLOBS });
    const main = fakeTarget();
    await expect(restoreBlobs(f.store, await run(f), { main: main.target }, { masterKey: null })).rejects.toBeInstanceOf(EncryptionKeyRequiredError);
    await expect(restoreBlobs(f.store, await run(f), { main: main.target }, { masterKey: randomBytes(32) })).rejects.toBeInstanceOf(WrongKeyError);
    expect(main.put).not.toHaveBeenCalled();
  });

  it("stops when the blob index itself is damaged, because there is nothing to trust", async () => {
    const f = await buildRun({ blobs: BLOBS });
    await changeFile(f.store, `${f.runPath}/blobs-index.json.gz`, (bytes) => flipByte(bytes));
    const main = fakeTarget();
    await expect(restoreBlobs(f.store, await run(f), { main: main.target }, { masterKey: f.masterKey })).rejects.toBeInstanceOf(BackupIntegrityError);
    expect(main.put).not.toHaveBeenCalled();
  });

  describe("rewriting asset links", () => {
    const OLD = "https://old-store.public.blob.vercel-storage.com";

    it("points each AssetVersion at the new URL when its path matches, and leaves the rest alone", async () => {
      const f = await buildRun({
        blobs: [
          { store: "assets", pathname: "assets/c1/logo.png", bytes: Buffer.from("BBBB") },
          { store: "assets", pathname: "assets/c1/my pic.png", bytes: Buffer.from("CCCC") },
          { store: "main", pathname: "archive/notes.txt", bytes: Buffer.from("AAAA") },
        ],
      });
      const { prisma, updates } = fakePrisma([
        { id: "v1", blobUrl: `${OLD}/assets/c1/logo.png` },
        { id: "v2", blobUrl: `${OLD}/assets/c1/logo.png` },
        { id: "v3", blobUrl: `${OLD}/assets/c1/my%20pic.png` },
        { id: "v4", blobUrl: `${OLD}/assets/c1/other.png` },
        { id: "v5", blobUrl: null },
        // A main store file is never rewritten, whatever an AssetVersion says.
        { id: "v6", blobUrl: `${OLD}/archive/notes.txt` },
      ]);
      const main = fakeTarget("https://new-main.example.test");
      const assets = fakeTarget("https://new-assets.example.test");

      const result = await restoreBlobs(f.store, await run(f), { main: main.target, assets: assets.target }, { masterKey: f.masterKey, prisma });

      expect(result).toEqual({ put: 3, rewritten: 3, problems: [] });
      expect(updates).toEqual([
        { where: { id: { in: ["v1", "v2"] } }, data: { blobUrl: "https://new-assets.example.test/assets/c1/logo.png" } },
        { where: { id: { in: ["v3"] } }, data: { blobUrl: "https://new-assets.example.test/assets/c1/my pic.png" } },
      ]);
    });

    it("reports links it could not update, and still counts the file as put", async () => {
      const f = await buildRun({ blobs: [BLOBS[1]] });
      const { prisma } = fakePrisma([]);
      prisma.assetVersion.findMany.mockRejectedValue(new Error("database is down"));
      const assets = fakeTarget();

      const result = await restoreBlobs(f.store, await run(f), { assets: assets.target }, { masterKey: f.masterKey, prisma });
      expect(result.put).toBe(1);
      expect(result.rewritten).toBe(0);
      expect(result.problems).toEqual([expect.stringMatching(/uploaded, but the asset links.*database is down/)]);
    });

    it("does not rewrite a link whose file failed verification", async () => {
      const f = await buildRun({ encrypt: false, blobs: [BLOBS[1]] });
      await rewriteBlobIndex(f, (entries) => {
        entries[0].sha256 = "0".repeat(64);
      });
      const { prisma, updates } = fakePrisma([{ id: "v1", blobUrl: `${OLD}/assets/c1/logo.png` }]);
      const assets = fakeTarget();

      const result = await restoreBlobs(f.store, await run(f), { assets: assets.target }, { masterKey: null, prisma });
      expect(result.rewritten).toBe(0);
      expect(updates).toEqual([]);
    });
  });

  describe("files above the buffer limit", () => {
    it("streams them, still decrypted and in full", async () => {
      const big = randomBytes(5000);
      const f = await buildRun({ blobs: [{ store: "main", pathname: "archive/big.bin", bytes: big }] });
      const main = fakeTarget();

      const result = await restoreBlobs(f.store, await run(f), { main: main.target }, { masterKey: f.masterKey, bufferLimit: 100 });

      expect(result).toEqual({ put: 1, rewritten: 0, problems: [] });
      expect(main.stored[0].streamed).toBe(true);
      expect(main.stored[0].bytes.equals(big)).toBe(true);
    });

    it("reports a streamed file whose hash turns out wrong, since it cannot be checked before it goes up", async () => {
      const f = await buildRun({ encrypt: false, blobs: [{ store: "main", pathname: "archive/big.bin", bytes: randomBytes(5000) }] });
      await rewriteBlobIndex(f, (entries) => {
        entries[0].sha256 = "0".repeat(64);
      });
      const main = fakeTarget();

      const result = await restoreBlobs(f.store, await run(f), { main: main.target }, { masterKey: null, bufferLimit: 100 });

      expect(main.put).toHaveBeenCalledTimes(1);
      expect(result.put).toBe(0);
      expect(result.problems).toHaveLength(1);
      expect(result.problems[0]).toContain("archive/big.bin");
      expect(result.problems[0]).toMatch(/checksum/);
    });

    it("reports a streamed encrypted file that fails its authentication check, not counting it as put", async () => {
      const f = await buildRun({ blobs: [{ store: "main", pathname: "archive/big.bin", bytes: randomBytes(5000) }] });
      await changeFile(f.store, f.blobEntries[0].driveFileId, (bytes) => flipByte(bytes, 10));
      const main = fakeTarget();

      const result = await restoreBlobs(f.store, await run(f), { main: main.target }, { masterKey: f.masterKey, bufferLimit: 100 });

      expect(result.put).toBe(0);
      expect(result.problems).toHaveLength(1);
      expect(result.problems[0]).toContain("archive/big.bin");
    });

    it("turns a damaged nonce or tag on a large file into a problem, not a crash", async () => {
      const f = await buildRun({ blobs: [{ store: "main", pathname: "archive/big.bin", bytes: randomBytes(5000) }] });
      await rewriteBlobIndex(f, (entries) => {
        entries[0].crypt = { nonce: "AAAA", tag: "AAAA" };
      });
      const main = fakeTarget();

      const result = await restoreBlobs(f.store, await run(f), { main: main.target }, { masterKey: f.masterKey, bufferLimit: 100 });
      expect(result.put).toBe(0);
      expect(result.problems).toHaveLength(1);
      expect(main.put).not.toHaveBeenCalled();
    });
  });
});

describe("a vault that holds several runs", () => {
  it("restores the run asked for, not a neighbour", async () => {
    const store = new MemoryDriveStore();
    const key = randomBytes(32);
    await buildRun({ store, masterKey: key, runId: "2026-12-01", tables: { clients: [{ id: "old" }] } });
    await buildRun({ store, masterKey: key, runId: "2026-12-02", tables: { clients: [{ id: "new" }] } });

    const older = await loadSnapshot(store, await resolveRun(store, "2026-12-01"), { masterKey: key });
    const latest = await loadSnapshot(store, await resolveRun(store, "latest"), { masterKey: key });
    expect(older.snapshot.tables.clients).toEqual([{ id: "old" }]);
    expect(latest.snapshot.tables.clients).toEqual([{ id: "new" }]);
  });
});
