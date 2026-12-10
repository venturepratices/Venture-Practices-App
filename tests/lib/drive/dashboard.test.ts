import { randomBytes } from "node:crypto";

import { describe, expect, it, vi } from "vitest";

import { driveFolderUrl, loadBackupDashboard, type BackupDashboard } from "@/lib/drive/dashboard";
import { probeMirror } from "@/lib/drive/dashboard-reads";
import { MemoryDriveStore } from "@/lib/drive/memory-store";
import type { DriveStore } from "@/lib/drive/types";

import { buildRun, putFile, rewriteManifest } from "./restore-fixtures";

// The loader must never build a real Google store in these tests: every store is handed in.
vi.mock("@/lib/drive/google-store", () => ({
  createGoogleDriveStore: () => {
    throw new Error("the dashboard test must not build a Google store");
  },
}));

const NOW = new Date("2026-12-03T12:00:00.000Z");
const DAY_MS = 24 * 60 * 60 * 1000;
const FAKE_PRIVATE_KEY = "-----BEGIN PRIVATE KEY-----\nFAKEKEYMATERIALFAKEKEYMATERIAL0123456789\n-----END PRIVATE KEY-----\n";
const FAKE_EMAIL = "vp-backup@fake-project.iam.gserviceaccount.com";
const FAKE_ACCOUNT = {
  type: "service_account",
  project_id: "fake-project-id-9f3a",
  private_key_id: "fakeprivatekeyid1234567890",
  private_key: FAKE_PRIVATE_KEY,
  client_email: FAKE_EMAIL,
  client_id: "123456789012345678901",
};
const FAKE_JSON = JSON.stringify(FAKE_ACCOUNT);
const DASHES = new RegExp(`[${String.fromCharCode(0x2013, 0x2014)}]`);

const JSON_VAR = "GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON";
const FOLDER_VAR = "GOOGLE_DRIVE_BACKUP_FOLDER_ID";

type Env = Record<string, string | undefined>;
const BASE_ENV: Env = { [JSON_VAR]: FAKE_JSON, [FOLDER_VAR]: "folder-main-123" };

function dayId(back: number): string {
  return new Date(NOW.getTime() - back * DAY_MS).toISOString().slice(0, 10);
}

/** Loads the dashboard for the given vault, narrowing to the "configured and readable" shape. */
async function loadData(primary: DriveStore, extra: { env?: Env; mirror?: DriveStore | null } = {}) {
  const result = await loadBackupDashboard(NOW, { env: { ...BASE_ENV, ...extra.env }, primary, mirror: extra.mirror ?? null });
  if (!result.configured || result.loadError !== null) throw new Error(`expected a readable vault, got ${JSON.stringify(result)}`);
  return result;
}

/** Adds `count` complete daily runs, newest dated `NOW`. Cheap: one table, plaintext unless `encrypt`. */
async function addDailies(store: MemoryDriveStore, count: number, opts: { encrypt?: boolean; masterKey?: Buffer; first?: number } = {}) {
  for (let i = opts.first ?? 0; i < (opts.first ?? 0) + count; i++) {
    await buildRun({
      store,
      runId: dayId(i),
      encrypt: opts.encrypt ?? false,
      masterKey: opts.masterKey,
      tables: { teamMembers: [{ id: `m-${i}` }] },
    });
  }
}

function verifiedJson(verifiedAt: string, over: Record<string, unknown> = {}): Buffer {
  return Buffer.from(JSON.stringify({ verifiedAt, ok: true, keyChecked: true, checked: 7, problemCount: 0, files: [], ...over }), "utf8");
}

describe("loadBackupDashboard when Drive is not set up", () => {
  it("names both missing variables and no email when nothing is set", async () => {
    const result = await loadBackupDashboard(NOW, { env: {} });
    expect(result).toEqual({ configured: false, missing: [JSON_VAR, FOLDER_VAR], serviceAccountEmail: null });
  });

  it("treats whitespace-only values as missing", async () => {
    const result = await loadBackupDashboard(NOW, { env: { [JSON_VAR]: "   ", [FOLDER_VAR]: "\n" } });
    expect(result).toMatchObject({ configured: false, missing: [JSON_VAR, FOLDER_VAR] });
  });

  it("names only the folder id when the key is set, and shows only the client_email of the key", async () => {
    const result = await loadBackupDashboard(NOW, { env: { [JSON_VAR]: FAKE_JSON } });
    expect(result).toEqual({ configured: false, missing: [FOLDER_VAR], serviceAccountEmail: FAKE_EMAIL });
    const text = JSON.stringify(result);
    for (const secret of ["FAKEKEYMATERIAL", "PRIVATE KEY", "fake-project-id-9f3a", "fakeprivatekeyid", "123456789012345678901"]) {
      expect(text).not.toContain(secret);
    }
  });

  it("reads the client_email from a base64 encoded key too", async () => {
    const result = await loadBackupDashboard(NOW, { env: { [JSON_VAR]: Buffer.from(FAKE_JSON).toString("base64") } });
    expect(result).toEqual({ configured: false, missing: [FOLDER_VAR], serviceAccountEmail: FAKE_EMAIL });
  });

  it("names only the key when just the folder id is set", async () => {
    const result = await loadBackupDashboard(NOW, { env: { [FOLDER_VAR]: "folder-main-123" } });
    expect(result).toEqual({ configured: false, missing: [JSON_VAR], serviceAccountEmail: null });
  });

  it("gives no email, and does not throw, when the key is not JSON, is an array, or has no client_email", async () => {
    for (const bad of ["{not json " + FAKE_PRIVATE_KEY, "[1,2,3]", JSON.stringify({ private_key: FAKE_PRIVATE_KEY }), JSON.stringify({ client_email: 42 })]) {
      const result = await loadBackupDashboard(NOW, { env: { [JSON_VAR]: bad } });
      expect(result).toEqual({ configured: false, missing: [FOLDER_VAR], serviceAccountEmail: null });
      expect(JSON.stringify(result)).not.toContain("FAKEKEYMATERIAL");
    }
  });

  it("answers with a fixed sentence, not an exception, when both are set but wrong", async () => {
    const result = await loadBackupDashboard(NOW, { env: { [JSON_VAR]: FAKE_JSON, [FOLDER_VAR]: "https://drive.google.com/drive/folders/abc" } });
    expect(result).toEqual({ configured: true, loadError: expect.any(String) });
    const text = JSON.stringify(result);
    expect(text).not.toContain("drive.google.com");
    expect(text).not.toContain("FAKEKEYMATERIAL");
  });
});

describe("loadBackupDashboard on a healthy vault", () => {
  async function healthyVault() {
    const store = new MemoryDriveStore({ canTrash: false });
    const mirror = new MemoryDriveStore();
    const masterKey = randomBytes(32);
    await addDailies(store, 31, { encrypt: true, masterKey });
    await buildRun({
      store,
      runId: dayId(0),
      encrypt: true,
      masterKey,
      tables: { teamMembers: [{ id: "a" }, { id: "b" }, { id: "c" }], clients: [{ id: "x" }] },
      blobs: [{ store: "main", pathname: "uploads/one.txt", bytes: Buffer.from("hello") }],
    });
    // Checked: the newest run fine, the third one with a failed check.
    await putFile(store, `daily/${dayId(0)}/verified.json`, verifiedJson("2026-12-03T09:31:00.000Z"));
    await putFile(store, `daily/${dayId(2)}/verified.json`, verifiedJson("2026-12-01T09:31:00.000Z", { ok: false, problemCount: 2 }));
    // A second copy of the two newest runs.
    await addDailies(mirror, 2, { encrypt: true, masterKey });
    await buildRun({ store, runId: "2026-10-01", folder: "monthly", encrypt: true, masterKey });
    await buildRun({ store, runId: "2026-11-01", folder: "monthly", encrypt: true, masterKey });
    await buildRun({ store: mirror, runId: "2026-11-01", folder: "monthly", encrypt: true, masterKey });
    return { store, mirror, masterKey };
  }

  const keyEnv = (key: Buffer): Env => ({ BACKUP_ENCRYPTION_KEY: key.toString("base64"), GOOGLE_DRIVE_MIRROR_FOLDER_ID: "folder-mirror-456" });

  it("lists the 30 newest daily runs with their facts", async () => {
    const { store, mirror, masterKey } = await healthyVault();
    const data = await loadData(store, { mirror, env: keyEnv(masterKey) });

    expect(data.rows).toHaveLength(30);
    expect(data.rows.map((r) => r.runId)).toEqual(Array.from({ length: 30 }, (_, i) => dayId(i)));
    expect(data.rows.every((r) => r.kind === "daily")).toBe(true);

    const [newest, second, third] = data.rows;
    expect(newest).toMatchObject({
      runId: dayId(0),
      ageDays: 0,
      status: "complete",
      tables: 2,
      records: 4,
      files: 1,
      skippedFiles: 0,
      locked: true,
      checkedAt: "2026-12-03T09:31:00.000Z",
      checkOk: true,
      onSecondCopy: true,
    });
    expect(newest.totalBytes).toBeGreaterThan(0);
    expect(newest.completedAt).toBe(`${dayId(0)}T06:04:30.000Z`);
    expect(second).toMatchObject({ runId: dayId(1), checkedAt: null, checkOk: null, onSecondCopy: true });
    expect(third).toMatchObject({ runId: dayId(2), checkedAt: "2026-12-01T09:31:00.000Z", checkOk: false, onSecondCopy: false });
  });

  it("lists the monthly copies, each with its own facts and second copy flag", async () => {
    const { store, mirror, masterKey } = await healthyVault();
    const data = await loadData(store, { mirror, env: keyEnv(masterKey) });
    expect(data.monthly.map((m) => m.runId)).toEqual(["2026-11", "2026-10"]);
    expect(data.monthly[0]).toMatchObject({ kind: "monthly", status: "complete", locked: true, onSecondCopy: true, tables: 2, records: 4 });
    expect(data.monthly[1].onSecondCopy).toBe(false);
  });

  it("counts every complete copy kept, not just the rows shown", async () => {
    const { store, mirror, masterKey } = await healthyVault();
    const data = await loadData(store, { mirror, env: keyEnv(masterKey) });
    expect(data.copiesKept).toEqual({ daily: 31, monthly: 2 });
    expect(data.lastCompleteAt).toBe(`${dayId(0)}T06:04:30.000Z`);
  });

  it("reports ok health, the layers it can see in place, and the watcher and the cleanup as unknown", async () => {
    const { store, mirror, masterKey } = await healthyVault();
    const data = await loadData(store, { mirror, env: keyEnv(masterKey) });
    expect(data.health).toEqual({ status: "ok", lastCompleteRunId: dayId(0), reasons: [] });
    expect(data.layers.map((l) => [l.id, l.state])).toEqual([
      ["locked", "on"],
      ["secondCopy", "on"],
      ["addOnly", "on"],
      ["checked", "on"],
      ["watcher", "unknown"],
      ["tidy", "unknown"], // add-only access: the cleanup is the guardian's, which the app cannot see
    ]);
    for (const layer of data.layers) {
      expect(layer.title.length).toBeGreaterThan(5);
      expect(layer.detail).toMatch(/\.$/);
    }
  });

  it("gives the vault, second vault and service account as set, and the key and practice database states", async () => {
    const { store, mirror, masterKey } = await healthyVault();
    const data = await loadData(store, { mirror, env: keyEnv(masterKey) });
    expect(data.where).toEqual({
      folderId: "folder-main-123",
      driveUrl: "https://drive.google.com/drive/folders/folder-main-123",
      mirrorFolderId: "folder-mirror-456",
      mirrorDriveUrl: "https://drive.google.com/drive/folders/folder-mirror-456",
      serviceAccountEmail: FAKE_EMAIL,
    });
    expect(data.encryptionKeyMissing).toBe(false);
    expect(data.scratchRestoreReady).toBe(false);
    expect(data.generatedAt).toBe(NOW.toISOString());
  });

  it("serializes to plain JSON with nothing secret in it", async () => {
    const { store, mirror, masterKey } = await healthyVault();
    const data = await loadData(store, { mirror, env: keyEnv(masterKey) });
    const text = JSON.stringify(data);
    expect(JSON.parse(text)).toEqual(data);
    expect(text).not.toContain(masterKey.toString("base64"));
    expect(text).not.toContain("FAKEKEYMATERIAL");
    expect(text).not.toContain("PRIVATE KEY");
    expect(text).not.toContain("uploads/one.txt");
  });

  it("uses no en dash or em dash in any sentence it produces", async () => {
    const { store, mirror, masterKey } = await healthyVault();
    const data = await loadData(store, { mirror, env: keyEnv(masterKey) });
    const sentences = [...data.layers.map((l) => l.title + l.detail), ...data.health.reasons];
    for (const text of sentences) expect(text).not.toMatch(DASHES);
  });

  it("looks up the check records with at most five reads at once", async () => {
    const store = new MemoryDriveStore();
    await addDailies(store, 12);
    for (let i = 0; i < 12; i++) await putFile(store, `daily/${dayId(i)}/verified.json`, verifiedJson("2026-12-02T09:30:00.000Z"));

    let inFlight = 0;
    let peak = 0;
    const slow = new Proxy(store, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target);
        if (prop !== "download") return typeof value === "function" ? value.bind(target) : value;
        return async (id: string) => {
          const bytes = await target.download(id);
          if (!bytes.toString("utf8").includes('"verifiedAt"')) return bytes;
          inFlight++;
          peak = Math.max(peak, inFlight);
          await new Promise((resolve) => setTimeout(resolve, 5));
          inFlight--;
          return bytes;
        };
      },
    }) as DriveStore;

    const data = await loadData(slow);
    expect(data.rows.filter((r) => r.checkedAt !== null)).toHaveLength(12);
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(5);
  });

  it("treats a check record it cannot read as not checked, and still loads", async () => {
    const store = new MemoryDriveStore();
    await addDailies(store, 3);
    await putFile(store, `daily/${dayId(0)}/verified.json`, verifiedJson("2026-12-03T09:31:00.000Z"));
    await putFile(store, `daily/${dayId(1)}/verified.json`, Buffer.from("{ not json"));
    await putFile(store, `daily/${dayId(2)}/verified.json`, verifiedJson("not a date"));

    const failing = new Proxy(store, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target);
        if (prop !== "download") return typeof value === "function" ? value.bind(target) : value;
        return async (id: string) => {
          const bytes = await target.download(id);
          if (bytes.toString("utf8").includes("2026-12-03T09:31")) throw new Error("drive said no https://x/upload?upload_id=SECRET");
          return bytes;
        };
      },
    }) as DriveStore;

    const data = await loadData(failing);
    expect(data.rows.map((r) => r.checkedAt)).toEqual([null, null, null]);
    expect(JSON.stringify(data)).not.toContain("SECRET");
  });
});

describe("loadBackupDashboard run statuses", () => {
  it("tells complete, partial, unfinished and unreadable apart, and surfaces the unreadable ones", async () => {
    const store = new MemoryDriveStore();
    await addDailies(store, 1); // dayId(0): complete
    const partial = await buildRun({ store, runId: dayId(1), encrypt: false, status: "partial" });
    await rewriteManifest(partial, (m) => {
      m.blobs.skipped = [{ pathname: "client-assets/secret-name.mp4", reason: "raw error text boom" }];
    });
    await buildRun({ store, runId: dayId(2), encrypt: false, skipManifest: true }); // unfinished: no manifest at all
    await buildRun({ store, runId: dayId(3), encrypt: false, skipManifest: true });
    await putFile(store, `daily/${dayId(3)}/manifest.json`, Buffer.from("this is not a manifest")); // unreadable
    await buildRun({ store, runId: "2026-09-01", folder: "monthly", encrypt: false, skipManifest: true });
    await putFile(store, "monthly/2026-09/manifest.json", Buffer.from("{}")); // an unreadable monthly copy

    const data = await loadData(store);
    expect(data.rows.map((r) => [r.runId, r.status])).toEqual([
      [dayId(0), "complete"],
      [dayId(1), "partial"],
      [dayId(2), "unfinished"],
      [dayId(3), "unreadable"],
    ]);
    expect(data.rows[1].skippedFiles).toBe(1);
    expect(data.rows[2]).toMatchObject({ locked: false, tables: 0, records: 0, files: 0, totalBytes: 0, completedAt: null });
    expect(data.keptUnreadable).toEqual([dayId(3), "2026-09"]);
    expect(data.monthly).toEqual([]);

    const text = JSON.stringify(data);
    expect(text).not.toContain("secret-name");
    expect(text).not.toContain("raw error text");
  });

  it("marks a run not locked when its manifest says encryption none", async () => {
    const store = new MemoryDriveStore();
    await addDailies(store, 1, { encrypt: false });
    const data = await loadData(store);
    expect(data.rows[0].locked).toBe(false);
  });

  it("does not count an unfinished run among the complete copies", async () => {
    const store = new MemoryDriveStore();
    await addDailies(store, 2);
    await buildRun({ store, runId: dayId(2), encrypt: false, skipManifest: true });
    const data = await loadData(store);
    expect(data.copiesKept).toEqual({ daily: 2, monthly: 0 });
    expect(data.health.lastCompleteRunId).toBe(dayId(0));
  });
});

describe("loadBackupDashboard protection layers", () => {
  const layer = (data: Awaited<ReturnType<typeof loadData>>, id: string) => data.layers.find((l) => l.id === id)!;

  it("locked: on only with a key set and the newest backup locked", async () => {
    const store = new MemoryDriveStore();
    const masterKey = randomBytes(32);
    await addDailies(store, 1, { encrypt: true, masterKey });
    const data = await loadData(store, { env: { BACKUP_ENCRYPTION_KEY: masterKey.toString("base64") } });
    expect(layer(data, "locked").state).toBe("on");
    expect(data.encryptionKeyMissing).toBe(false);
  });

  it("locked: does not claim a stolen copy is wholly unreadable, because the bookkeeping files are not locked", async () => {
    const store = new MemoryDriveStore();
    const masterKey = randomBytes(32);
    await addDailies(store, 1, { encrypt: true, masterKey });
    const detail = layer(await loadData(store, { env: { BACKUP_ENCRYPTION_KEY: masterKey.toString("base64") } }), "locked").detail;
    expect(detail).toBe(
      "Locked with a key only you hold. Without the key, the contents of a stolen copy cannot be read (a few bookkeeping files only list table names and row counts)."
    );
    expect(detail).not.toContain("is unreadable");
  });

  it("locked: off, and the key reported missing, when no key is set", async () => {
    const store = new MemoryDriveStore();
    await addDailies(store, 1, { encrypt: false });
    const data = await loadData(store);
    expect(layer(data, "locked").state).toBe("off");
    expect(data.encryptionKeyMissing).toBe(true);
    expect(data.health.reasons.join(" ")).toContain("not locked");
  });

  it("locked: off when the key is set but the newest backup was made before it", async () => {
    const store = new MemoryDriveStore();
    await addDailies(store, 1, { encrypt: false });
    const data = await loadData(store, { env: { BACKUP_ENCRYPTION_KEY: randomBytes(32).toString("base64") } });
    expect(layer(data, "locked").state).toBe("off");
    expect(data.encryptionKeyMissing).toBe(false);
  });

  it("locked: off, and not called missing, when the key is set but unusable; the key never appears", async () => {
    const store = new MemoryDriveStore();
    await addDailies(store, 1, { encrypt: true });
    const bad = "this-is-not-a-real-key-but-it-is-long-enough-to-notice";
    const data = await loadData(store, { env: { BACKUP_ENCRYPTION_KEY: bad } });
    expect(layer(data, "locked").state).toBe("off");
    expect(data.encryptionKeyMissing).toBe(false);
    expect(JSON.stringify(data)).not.toContain(bad);
  });

  it("locked: unknown while there is no finished backup to look at", async () => {
    const data = await loadData(new MemoryDriveStore(), { env: { BACKUP_ENCRYPTION_KEY: randomBytes(32).toString("base64") } });
    expect(layer(data, "locked").state).toBe("unknown");
    expect(data.rows).toEqual([]);
    expect(data.health.status).toBe("failing");
  });

  it("second copy: off when there is no second vault", async () => {
    const store = new MemoryDriveStore();
    await addDailies(store, 1);
    const data = await loadData(store);
    expect(layer(data, "secondCopy").state).toBe("off");
    expect(data.rows[0].onSecondCopy).toBe(false);
    expect(data.where.mirrorFolderId).toBeNull();
  });

  it("second copy: off, with the gap named, when the second vault is days behind", async () => {
    const store = new MemoryDriveStore();
    const mirror = new MemoryDriveStore();
    await addDailies(store, 5);
    await addDailies(mirror, 1, { first: 4 });
    const data = await loadData(store, { mirror, env: { GOOGLE_DRIVE_MIRROR_FOLDER_ID: "folder-mirror-456" } });
    expect(layer(data, "secondCopy").state).toBe("off");
    expect(layer(data, "secondCopy").detail).toContain("4 days behind");
    expect(data.health.reasons.join(" ")).toContain("second copy");
  });

  it("second copy: on, saying the newest backup is in the second account, only when it really is", async () => {
    const store = new MemoryDriveStore();
    const mirror = new MemoryDriveStore();
    await addDailies(store, 3);
    await addDailies(mirror, 3);
    const data = await loadData(store, { mirror, env: { GOOGLE_DRIVE_MIRROR_FOLDER_ID: "folder-mirror-456" } });
    expect(layer(data, "secondCopy")).toMatchObject({ state: "on", detail: "The newest backup is also in the second Google account." });
  });

  it("second copy: on but truthful when the second vault is one day behind, never claiming it has the newest", async () => {
    const store = new MemoryDriveStore();
    const mirror = new MemoryDriveStore();
    await addDailies(store, 3); // dayId(0), dayId(1), dayId(2)
    await addDailies(mirror, 2, { first: 1 }); // dayId(1), dayId(2): yesterday's run is the newest it has
    const data = await loadData(store, { mirror, env: { GOOGLE_DRIVE_MIRROR_FOLDER_ID: "folder-mirror-456" } });
    const second = layer(data, "secondCopy");
    expect(second.state).toBe("on");
    expect(second.detail).toBe(`The second copy has ${dayId(1)}, at most a day behind the newest backup.`);
    expect(second.detail).not.toContain("newest backup is also");
    expect(data.rows[0].onSecondCopy).toBe(false);
    expect(data.rows[1].onSecondCopy).toBe(true);
    expect(data.health.reasons.join(" ")).not.toContain("second copy");
  });

  it("second copy: unknown, not 'a day behind', when the second vault is AHEAD of the main one but lacks its newest backup", async () => {
    const store = new MemoryDriveStore();
    const mirror = new MemoryDriveStore();
    await addDailies(store, 2, { first: 1 }); // main: dayId(1), dayId(2)
    await addDailies(mirror, 1); // second vault: only dayId(0), a run the main vault no longer has
    const data = await loadData(store, { mirror, env: { GOOGLE_DRIVE_MIRROR_FOLDER_ID: "folder-mirror-456" } });
    const second = layer(data, "secondCopy");
    expect(second.state).toBe("unknown");
    expect(second.detail).toBe("The second copy holds a newer or different run, but not the newest backup of the main vault, so the app cannot say it is copied. Look at both vaults.");
    expect(second.detail).not.toContain("at most a day behind");
    expect(second.detail).not.toContain("newest backup is also");
    expect(data.rows.every((r) => !r.onSecondCopy)).toBe(true);
    expect(data.health.reasons.join(" ")).not.toContain("second copy");
  });

  it("second copy: off at two days behind", async () => {
    const store = new MemoryDriveStore();
    const mirror = new MemoryDriveStore();
    await addDailies(store, 4);
    await addDailies(mirror, 2, { first: 2 });
    const data = await loadData(store, { mirror, env: { GOOGLE_DRIVE_MIRROR_FOLDER_ID: "folder-mirror-456" } });
    expect(layer(data, "secondCopy").state).toBe("off");
    expect(layer(data, "secondCopy").detail).toContain("2 days behind");
  });

  it("second copy: off when the second vault is empty", async () => {
    const store = new MemoryDriveStore();
    await addDailies(store, 1);
    const data = await loadData(store, { mirror: new MemoryDriveStore() });
    expect(layer(data, "secondCopy").state).toBe("off");
  });

  it("second copy: unknown, and no false health warning, when the second vault cannot be read", async () => {
    const store = new MemoryDriveStore();
    const mirror = new MemoryDriveStore();
    await addDailies(store, 1, { encrypt: true });
    mirror.failNth("list", 1, new Error("mirror exploded with token ya29.FAKE_TOKEN_VALUE_FAKE_TOKEN"));
    const data = await loadData(store, { mirror, env: { BACKUP_ENCRYPTION_KEY: randomBytes(32).toString("base64") } });
    expect(layer(data, "secondCopy").state).toBe("unknown");
    expect(data.health.reasons.join(" ")).not.toContain("second copy");
    expect(JSON.stringify(data)).not.toContain("FAKE_TOKEN");
  });

  it("add-only: on without the right to trash, off with it", async () => {
    const addOnly = new MemoryDriveStore({ canTrash: false });
    const trashing = new MemoryDriveStore({ canTrash: true });
    await addDailies(addOnly, 1);
    await addDailies(trashing, 1);
    expect(layer(await loadData(addOnly), "addOnly").state).toBe("on");
    expect(layer(await loadData(trashing), "addOnly").state).toBe("off");
  });

  it("add-only: does not promise that nothing can be erased, because a changed file only keeps older versions for about 30 days", async () => {
    const store = new MemoryDriveStore({ canTrash: false });
    await addDailies(store, 1);
    const detail = layer(await loadData(store), "addOnly").detail;
    expect(detail).toBe("The app can add backups but cannot delete files. A file it changes keeps its older versions in Drive for about 30 days.");
    expect(detail).not.toMatch(/cannot erase|mistake/i);

    // The advice for an app that CAN delete makes no such promise either.
    const trashing = new MemoryDriveStore({ canTrash: true });
    await addDailies(trashing, 1);
    const off = layer(await loadData(trashing), "addOnly");
    expect(off.state).toBe("off");
    expect(off.detail).toBe("The app's Drive access can delete files. Share the Drive with the backup account as Contributor, so it can add backups but not delete files.");
  });

  it("add-only: unknown when the permission cannot be asked", async () => {
    const store = new MemoryDriveStore({ canTrash: false });
    await addDailies(store, 1);
    store.failNth("capabilities", 1, new Error("nope"));
    expect(layer(await loadData(store), "addOnly").state).toBe("unknown");
  });

  it("checked: off before any check, on after a good one, off after one that found problems", async () => {
    const store = new MemoryDriveStore();
    await addDailies(store, 2);
    expect(layer(await loadData(store), "checked").state).toBe("off");

    await putFile(store, `daily/${dayId(0)}/verified.json`, verifiedJson("2026-12-02T09:30:00.000Z", { checked: 214 }));
    const good = layer(await loadData(store), "checked");
    expect(good.state).toBe("on");
    expect(good.detail).toContain("214");

    await putFile(store, `daily/${dayId(0)}/verified.json`, verifiedJson("2026-12-02T09:30:00.000Z", { ok: false, problemCount: 3 }));
    expect(layer(await loadData(store), "checked").state).toBe("off");
  });

  it("checked: a record without keyChecked is not treated as opened with the key", async () => {
    const store = new MemoryDriveStore();
    await addDailies(store, 1);
    const record = { verifiedAt: "2026-12-02T09:30:00.000Z", ok: true, checked: 9, problemCount: 0, files: [] }; // no keyChecked field
    await putFile(store, `daily/${dayId(0)}/verified.json`, Buffer.from(JSON.stringify(record), "utf8"));
    const checked = layer(await loadData(store), "checked");
    expect(checked.state).toBe("on");
    expect(checked.detail).toContain("Only sizes and checksums were checked");

    await putFile(store, `daily/${dayId(0)}/verified.json`, verifiedJson("2026-12-02T09:30:00.000Z", { keyChecked: true }));
    expect(layer(await loadData(store), "checked").detail).not.toContain("Only sizes and checksums");
  });

  it("checked: off when the last check is more than 8 days old", async () => {
    const store = new MemoryDriveStore();
    await addDailies(store, 1);
    await putFile(store, `daily/${dayId(0)}/verified.json`, verifiedJson("2026-11-20T09:30:00.000Z"));
    const data = await loadData(store);
    expect(layer(data, "checked").state).toBe("off");
    expect(data.health.reasons.join(" ")).toContain("not been checked");
  });

  it("watcher: always unknown, and never claims the script is installed", async () => {
    const store = new MemoryDriveStore();
    await addDailies(store, 1);
    const watcher = layer(await loadData(store), "watcher");
    expect(watcher.state).toBe("unknown");
    expect(watcher.detail).not.toMatch(/is installed|is running|saw a backup/i);
  });

  it("tidy: on only when the app itself may clean up (it can trash), at 40 complete daily backups, off at 41", async () => {
    const forty = new MemoryDriveStore({ canTrash: true });
    await addDailies(forty, 40);
    const at40 = layer(await loadData(forty), "tidy");
    expect(at40.state).toBe("on");
    expect(at40.detail).toBe("Keeps the last 30 daily and 12 monthly copies. Never removes the newest 7.");

    const fortyOne = new MemoryDriveStore({ canTrash: true });
    await addDailies(fortyOne, 41);
    const at41 = layer(await loadData(fortyOne), "tidy");
    expect(at41.state).toBe("off");
    expect(at41.detail).toContain("41");
  });

  it("tidy: unknown, saying the guardian does it, when the app is add-only, however few backups there are", async () => {
    const store = new MemoryDriveStore({ canTrash: false });
    await addDailies(store, 3);
    const tidy = layer(await loadData(store), "tidy");
    expect(tidy.state).toBe("unknown");
    expect(tidy.detail).toBe("Cleanup is done by the guardian script, which the app cannot see.");
  });

  it("tidy: unknown when the app's permission cannot be asked", async () => {
    const store = new MemoryDriveStore({ canTrash: true });
    await addDailies(store, 3);
    store.failNth("capabilities", 1, new Error("nope"));
    expect(layer(await loadData(store), "tidy").state).toBe("unknown");
  });

  it("tidy: off at 41 complete daily backups even for an add-only app (that is evidence the cleanup is not running)", async () => {
    const store = new MemoryDriveStore({ canTrash: false });
    await addDailies(store, 41);
    const tidy = layer(await loadData(store), "tidy");
    expect(tidy.state).toBe("off");
    expect(tidy.detail).toContain("41");
  });
});

describe("loadBackupDashboard practice database", () => {
  const env = (scratch: string | undefined, live: string | undefined): Env => ({ BACKUP_SCRATCH_DATABASE_URL: scratch, DATABASE_URL: live });
  const live = "postgresql://user:livepass@ep-live-abc.us-east-2.aws.neon.tech/neondb";

  async function ready(extra: Env): Promise<boolean> {
    const store = new MemoryDriveStore();
    await addDailies(store, 1);
    return (await loadData(store, { env: extra })).scratchRestoreReady;
  }

  it("is ready with a different database, and not ready when unset, the same, or the same through the pooler", async () => {
    expect(await ready(env("postgresql://user:p@ep-scratch-xyz.us-east-2.aws.neon.tech/scratch", live))).toBe(true);
    expect(await ready(env(undefined, live))).toBe(false);
    expect(await ready(env(live, live))).toBe(false);
    expect(await ready(env("postgresql://user:other@ep-live-abc-pooler.us-east-2.aws.neon.tech/neondb", live))).toBe(false);
    expect(await ready(env("postgresql://user:p@ep-scratch-xyz.us-east-2.aws.neon.tech/scratch", undefined))).toBe(false);
  });

  it("is not ready when the live database is written with its host in capital letters", async () => {
    expect(await ready(env("postgresql://user:p@EP-LIVE-ABC.US-EAST-2.AWS.NEON.TECH/neondb", live))).toBe(false);
  });

  it("is ready for the live host under a different database name (a separate database on the same server)", async () => {
    expect(await ready(env("postgresql://user:p@ep-live-abc.us-east-2.aws.neon.tech/scratch", live))).toBe(true);
  });
});

describe("loadBackupDashboard when Google Drive fails", () => {
  it("answers with a fixed sentence that holds none of the error", async () => {
    const store = new MemoryDriveStore();
    await addDailies(store, 2);
    store.failNth("list", 1, new Error("Drive broke at https://www.googleapis.com/upload/drive/v3/files?upload_id=SECRETUPLOADID file-id-1AbCdEfGhIjKlMnOpQrStUvWx"));
    const result: BackupDashboard = await loadBackupDashboard(NOW, { env: BASE_ENV, primary: store, mirror: null });
    expect(result).toEqual({ configured: true, loadError: expect.any(String) });
    const text = JSON.stringify(result);
    for (const leak of ["SECRETUPLOADID", "googleapis", "file-id-1AbC", "Drive broke"]) expect(text).not.toContain(leak);
    expect((result as { loadError: string }).loadError).not.toMatch(DASHES);
  });
});

describe("loadBackupDashboard with a planted folder dated in the future", () => {
  const FUTURE_SENTENCE = "A backup folder is dated in the future. Someone may be tampering with the backup vault; look at it in Drive.";

  /** A vault with 5 real, locked, recently checked daily runs, then whatever `plant` adds. */
  async function plantedVault(plant: (store: MemoryDriveStore, masterKey: Buffer) => Promise<void>, realRuns = 5, first = 0) {
    const store = new MemoryDriveStore({ canTrash: false });
    const masterKey = randomBytes(32);
    await addDailies(store, realRuns, { encrypt: true, masterKey, first });
    await putFile(store, `daily/${dayId(first)}/verified.json`, verifiedJson(new Date(NOW.getTime() - 3 * 60 * 60 * 1000).toISOString()));
    await plant(store, masterKey);
    return { store, masterKey };
  }

  const variants: [string, (store: MemoryDriveStore, key: Buffer) => Promise<void>][] = [
    ["a complete daily run", async (store, key) => void (await buildRun({ store, runId: "2099-01-01", encrypt: true, masterKey: key }))],
    ["a daily run dated two days ahead", async (store, key) => void (await buildRun({ store, runId: dayId(-2), encrypt: true, masterKey: key }))],
    ["a complete monthly copy", async (store, key) => void (await buildRun({ store, runId: "2099-01-01", folder: "monthly", encrypt: true, masterKey: key }))],
    ["a monthly copy of next month", async (store, key) => void (await buildRun({ store, runId: "2027-01-01", folder: "monthly", encrypt: true, masterKey: key }))],
    ["an empty folder", async (store) => void (await store.ensureFolder(await store.ensureFolder(store.rootId, "daily"), "2099-01-01"))],
    ["a folder with an unreadable manifest", async (store) => void (await putFile(store, "daily/2099-01-01/manifest.json", Buffer.from("not json")))],
  ];

  it("is healthy without the planted folder (the control)", async () => {
    const { store } = await plantedVault(async () => {});
    const data = await loadData(store);
    expect(data.health).toEqual({ status: "ok", lastCompleteRunId: dayId(0), reasons: [] });
  });

  it.each(variants)("never shows a healthy banner when %s is planted", async (_label, plant) => {
    const { store } = await plantedVault(plant);
    const data = await loadData(store);

    expect(data.health.status).toBe("failing");
    expect(data.health.reasons).toEqual([FUTURE_SENTENCE]);
    expect(data.health.lastCompleteRunId).toBe(dayId(0));
    expect(JSON.stringify(data.health)).not.toMatch(/2099|2027/);
  });

  it("does not list the planted folder as a row, a monthly row, a copy kept or an unreadable folder", async () => {
    const { store } = await plantedVault(async (s, key) => {
      await buildRun({ store: s, runId: "2099-01-01", encrypt: true, masterKey: key });
      await buildRun({ store: s, runId: "2099-02-01", folder: "monthly", encrypt: true, masterKey: key });
      await putFile(s, "daily/2099-03-03/manifest.json", Buffer.from("not json"));
      await s.ensureFolder(await s.ensureFolder(s.rootId, "monthly"), "2099-04");
    });
    const data = await loadData(store);

    expect(data.rows.map((r) => r.runId)).toEqual([0, 1, 2, 3, 4].map(dayId));
    expect(data.monthly).toEqual([]);
    expect(data.copiesKept).toEqual({ daily: 5, monthly: 0 });
    expect(data.keptUnreadable).toEqual([]);
    expect(data.lastCompleteAt).toBe(`${dayId(0)}T06:04:30.000Z`);
  });

  it("does not let 35 planted folders crowd the real runs out of the 30 rows", async () => {
    const { store } = await plantedVault(
      async (s, key) => {
        for (let i = 1; i <= 35; i += 1) await buildRun({ store: s, runId: `2099-02-${String((i % 28) + 1).padStart(2, "0")}`, encrypt: true, masterKey: key, tables: { teamMembers: [{ id: `f-${i}` }] } });
      },
      31
    );
    const data = await loadData(store);
    expect(data.rows).toHaveLength(30);
    expect(data.rows[0].runId).toBe(dayId(0));
    expect(data.rows.every((r) => r.runId < "2099")).toBe(true);
    expect(data.copiesKept.daily).toBe(31);
  });

  it("still reports a dead real backup, with its own date, when a planted run is newer", async () => {
    const { store } = await plantedVault(
      async (s, key) => {
        await buildRun({ store: s, runId: "2099-01-01", encrypt: true, masterKey: key });
      },
      3,
      10
    );
    const data = await loadData(store);
    expect(data.health.status).toBe("failing");
    expect(data.health.lastCompleteRunId).toBe(dayId(10));
    expect(data.health.reasons[0]).toBe(FUTURE_SENTENCE);
    expect(data.health.reasons[1]).toContain(dayId(10));
    expect(data.lastCompleteAt).toBe(`${dayId(10)}T06:04:30.000Z`);
  });

  it("does not take a second vault that only holds a planted run as having the newest backup", async () => {
    const { store, masterKey } = await plantedVault(async () => {});
    const mirror = new MemoryDriveStore();
    await buildRun({ store: mirror, runId: "2099-01-01", encrypt: true, masterKey });
    const data = await loadData(store, { mirror, env: { BACKUP_ENCRYPTION_KEY: masterKey.toString("base64"), GOOGLE_DRIVE_MIRROR_FOLDER_ID: "folder-mirror-456" } });

    expect(data.health.reasons).toEqual(["The second copy of the backups has no complete backup yet."]);
    expect(data.layers.find((l) => l.id === "secondCopy")?.state).not.toBe("on");
    expect(data.rows.every((r) => !r.onSecondCopy)).toBe(true);
  });

  it("uses no dash in anything it says about the planted folder", async () => {
    const { store } = await plantedVault(variants[0][1]);
    expect(JSON.stringify(await loadData(store))).not.toMatch(DASHES);
  });
});

describe("probeMirror", () => {
  it("ignores a run dated in the future: it is neither the latest complete backup nor a copy held", async () => {
    const mirror = new MemoryDriveStore();
    await buildRun({ store: mirror, runId: dayId(1), encrypt: false });
    await buildRun({ store: mirror, runId: "2099-01-01", encrypt: false });
    await buildRun({ store: mirror, runId: "2099-02-01", folder: "monthly", encrypt: false });

    const probed = await probeMirror(mirror, NOW);

    expect(probed.fact).toEqual({ kind: "ok", latestCompleteRunId: dayId(1) });
    expect([...probed.complete]).toEqual([`daily:${dayId(1)}`]);
  });
});

describe("loadBackupDashboard with a manifest.json Drive will not hand over", () => {
  /** Makes `download` of the manifest.json of the daily run `runId` fail with `error`. */
  async function forbid(store: MemoryDriveStore, runId: string, error: Error) {
    const daily = (await store.list(store.rootId)).find((e) => e.name === "daily")!;
    const folder = (await store.list(daily.id)).find((e) => e.name === runId)!;
    const manifestId = (await store.list(folder.id)).find((e) => e.name === "manifest.json")!.id;
    const real = store.download.bind(store);
    vi.spyOn(store, "download").mockImplementation(async (id) => {
      if (id === manifestId) throw error;
      return real(id);
    });
  }
  const forbidden = () => Object.assign(new Error("Forbidden"), { code: 403 });

  it("shows the run as unreadable, lists it among the unreadable ones, and still loads", async () => {
    const store = new MemoryDriveStore({ canTrash: false });
    await addDailies(store, 5, { encrypt: false });
    await forbid(store, dayId(3), forbidden());

    const data = await loadData(store);

    expect(data.rows.map((r) => [r.runId, r.status === "unreadable"])).toEqual([
      [dayId(0), false],
      [dayId(1), false],
      [dayId(2), false],
      [dayId(3), true],
      [dayId(4), false],
    ]);
    expect(data.keptUnreadable).toEqual([dayId(3)]);
    expect(data.copiesKept.daily).toBe(4);
  });

  it("takes the run before as the newest backup when the newest one cannot be read", async () => {
    const store = new MemoryDriveStore({ canTrash: false });
    await addDailies(store, 4, { encrypt: false });
    await forbid(store, dayId(0), forbidden());

    const data = await loadData(store);

    expect(data.health.lastCompleteRunId).toBe(dayId(1));
    expect(data.rows[0]).toMatchObject({ runId: dayId(0), status: "unreadable" });
  });

  it("answers with the fixed Drive sentence, not an exception, when a read runs out of time", async () => {
    const store = new MemoryDriveStore({ canTrash: false });
    await addDailies(store, 3, { encrypt: false });
    await forbid(store, dayId(1), Object.assign(new Error("Google Drive did not start answering in time."), { code: "TimeoutError" }));

    const result = await loadBackupDashboard(NOW, { env: BASE_ENV, primary: store, mirror: null });

    expect(result).toEqual({ configured: true, loadError: expect.any(String) });
    expect(JSON.stringify(result)).not.toContain("did not start answering");
  });
});

describe("driveFolderUrl", () => {
  const BASE = "https://drive.google.com/drive/folders/";

  it.each(["1AbCdEfGhIjKlMnOpQrStUvWxYz0123456", "0AAbc_-defGHIjk", "folder-main-123", "a".repeat(10), "a".repeat(128)])(
    "builds the folder link for the real-looking id %s",
    (id) => {
      expect(driveFolderUrl(id)).toBe(`${BASE}${id}`);
    }
  );

  it.each([
    ["nothing", undefined],
    ["null", null],
    ["an empty string", ""],
    ["a short id", "abc123"],
    ["nine characters", "a".repeat(9)],
    ["129 characters", "a".repeat(129)],
    ["a path going up", "../../etc/passwd"],
    ["a path with a slash", "abcdefghij/klmno"],
    ["spaces", "abcdef ghijk"],
    ["a trailing space", "abcdefghijk "],
    ["a trailing newline", "abcdefghijk\n"],
    ["a double quote", 'abcdefghij"onmouseover='],
    ["a single quote", "abcdefghij'klmno"],
    ["an angle bracket", "abcdefghij<script>"],
    ["a javascript: address", "javascript:alert(1)"],
    ["a full link", "https://drive.google.com/drive/folders/1AbCdEfGhIjKlMnOpQrStUv"],
    ["a dot", "abcdefghij.klmno"],
    ["a question mark", "abcdefghij?x=1"],
    ["a hash", "abcdefghij#frag"],
    ["a percent sign", "abcdefghij%2e%2e"],
  ] as [string, string | null | undefined][])("gives no link for %s", (_label, id) => {
    expect(driveFolderUrl(id)).toBeNull();
  });
});

describe("loadBackupDashboard links to Google Drive", () => {
  const BASE = "https://drive.google.com/drive/folders/";

  /** MemoryDriveStore ids are "mem-1": too short to be a Drive id. A counter that starts high gives "mem-10000001" and up. */
  function withDriveSizedIds(store: MemoryDriveStore): MemoryDriveStore {
    (store as unknown as { nextId: number }).nextId = 10_000_001;
    return store;
  }

  /** The Drive id of the run folder `folder/runId`, read straight from the store. */
  async function folderIdOf(store: MemoryDriveStore, folder: "daily" | "monthly", runId: string): Promise<string> {
    const parent = (await store.list(store.rootId)).find((e) => e.name === folder)!;
    return (await store.list(parent.id)).find((e) => e.name === runId)!.id;
  }

  async function vault() {
    const store = withDriveSizedIds(new MemoryDriveStore({ canTrash: false }));
    const mirror = new MemoryDriveStore();
    await addDailies(store, 3, { encrypt: false });
    await buildRun({ store, runId: "2026-11-01", folder: "monthly", encrypt: false });
    await buildRun({ store, runId: "2026-10-01", folder: "monthly", encrypt: false });
    return { store, mirror };
  }

  it("gives every daily row and monthly copy a link to that backup's own folder", async () => {
    const { store, mirror } = await vault();
    const data = await loadData(store, { mirror });

    expect(data.rows).toHaveLength(3);
    for (const row of data.rows) expect(row.driveUrl).toBe(`${BASE}${await folderIdOf(store, "daily", row.runId)}`);
    expect(data.monthly.map((m) => m.runId)).toEqual(["2026-11", "2026-10"]);
    for (const row of data.monthly) expect(row.driveUrl).toBe(`${BASE}${await folderIdOf(store, "monthly", row.runId)}`);
    // Every link is different: each backup has its own folder.
    const urls = [...data.rows, ...data.monthly].map((r) => r.driveUrl);
    expect(new Set(urls).size).toBe(urls.length);
  });

  it("links unfinished and unreadable backups too, and partial ones", async () => {
    const store = withDriveSizedIds(new MemoryDriveStore({ canTrash: false }));
    await addDailies(store, 1);
    await buildRun({ store, runId: dayId(1), encrypt: false, status: "partial" });
    await buildRun({ store, runId: dayId(2), encrypt: false, skipManifest: true });
    await buildRun({ store, runId: dayId(3), encrypt: false, skipManifest: true });
    await putFile(store, `daily/${dayId(3)}/manifest.json`, Buffer.from("this is not a manifest"));

    const data = await loadData(store);

    expect(data.rows.map((r) => r.status)).toEqual(["complete", "partial", "unfinished", "unreadable"]);
    for (const row of data.rows) expect(row.driveUrl).toBe(`${BASE}${await folderIdOf(store, "daily", row.runId)}`);
  });

  it("gives the main vault link, and the second vault link only when a second vault is set", async () => {
    const { store, mirror } = await vault();
    const withMirror = await loadData(store, { mirror, env: { GOOGLE_DRIVE_MIRROR_FOLDER_ID: "folder-mirror-456" } });
    expect(withMirror.where.driveUrl).toBe(`${BASE}folder-main-123`);
    expect(withMirror.where.mirrorDriveUrl).toBe(`${BASE}folder-mirror-456`);

    const without = await loadData(store);
    expect(without.where.driveUrl).toBe(`${BASE}folder-main-123`);
    expect(without.where.mirrorFolderId).toBeNull();
    expect(without.where.mirrorDriveUrl).toBeNull();
  });

  it("gives no link, not a broken one, for a folder id that does not look like a Drive id", async () => {
    // The memory store's own ids ("mem-1") are too short: the control for "an odd id yields no link".
    const store = new MemoryDriveStore({ canTrash: false });
    await addDailies(store, 2);
    await buildRun({ store, runId: "2026-11-01", folder: "monthly", encrypt: false });
    const data = await loadData(store, { env: { [FOLDER_VAR]: "short", GOOGLE_DRIVE_MIRROR_FOLDER_ID: "abc" } });

    for (const row of [...data.rows, ...data.monthly]) expect(row.driveUrl).toBeNull();
    expect(data.where).toMatchObject({ folderId: "short", driveUrl: null, mirrorFolderId: "abc", mirrorDriveUrl: null });
  });

  it("puts nothing in the data but Drive folder links as URLs, and no key or key field", async () => {
    const { store, mirror } = await vault();
    const data = await loadData(store, { mirror, env: { GOOGLE_DRIVE_MIRROR_FOLDER_ID: "folder-mirror-456" } });
    const text = JSON.stringify(data);

    const urls = text.match(/https?:\/\/[^"\s\\]+/g) ?? [];
    expect(urls.length).toBeGreaterThan(0);
    for (const url of urls) expect(url).toMatch(/^https:\/\/drive\.google\.com\/drive\/folders\/[A-Za-z0-9_-]{10,128}$/);
    // Only the existing service account e-mail, as before: never the key or its other fields.
    expect(text).toContain(FAKE_EMAIL);
    for (const secret of ["client_email", "private_key", "PRIVATE KEY", "FAKEKEYMATERIAL", "fake-project-id-9f3a"]) {
      expect(text).not.toContain(secret);
    }
  });
});
