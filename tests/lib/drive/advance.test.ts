import { randomBytes } from "node:crypto";

import { beforeEach, describe, expect, it, vi } from "vitest";

import type { AdvanceDeps, AdvanceResult } from "@/lib/drive/advance";
import { wantsNextLink } from "@/lib/drive/chain";
import { DatabaseHalfTooSlowError, DuplicateVaultKeyError, EncryptionKeyMissingError, StaleTablePartError, VaultKeyMissingError, type TickResult } from "@/lib/drive/backup-run";
import { TamperedError, VaultKeyFileError, WrongKeyError } from "@/lib/drive/crypto";
import { DriveAccessError, DriveIntegrityError } from "@/lib/drive/errors";
import { ManifestError } from "@/lib/drive/format";
import { dateKey } from "@/lib/drive/format";
import { MemoryDriveStore } from "@/lib/drive/memory-store";
import { LEASE_SETTLE_MS, LOCK_FILE } from "@/lib/drive/tick-lease";
import type { DriveStore, Manifest } from "@/lib/drive/types";

import { FakeBlobSource, defaultTables, fakeSnapshot } from "./backup-fixtures";
import { makeManifest } from "./fixtures";

// advanceBackup is the one step of the Drive backup: the tick lease, one backup
// slice, then (only once the run is finished) tidy-up, the second vault, the
// read-back check and the health check. Everything it calls is replaced here
// by a recording fake, so the tests can say in which ORDER things happen, and
// the stores are real in-memory stores so the lease is real.

const m = vi.hoisted(() => ({
  calls: [] as string[],
  runBackupTick: vi.fn(),
  applyRetention: vi.fn(),
  promoteMonthly: vi.fn(),
  mirrorTick: vi.fn(),
  assessHealth: vi.fn(),
  verifyRun: vi.fn(),
  createGoogleDriveStore: vi.fn(),
  createBlobSource: vi.fn(),
  createDatabaseSnapshot: vi.fn(),
}));

vi.mock("@/lib/drive/backup-run", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/drive/backup-run")>()),
  runBackupTick: m.runBackupTick,
}));
vi.mock("@/lib/drive/retention", () => ({ applyRetention: m.applyRetention, promoteMonthly: m.promoteMonthly }));
vi.mock("@/lib/drive/mirror", () => ({ mirrorTick: m.mirrorTick }));
vi.mock("@/lib/drive/health", () => ({ assessHealth: m.assessHealth }));
vi.mock("@/lib/drive/restore", () => ({ verifyRun: m.verifyRun }));
vi.mock("@/lib/drive/google-store", () => ({ createGoogleDriveStore: m.createGoogleDriveStore }));
vi.mock("@/lib/drive/blob-source", () => ({ createBlobSource: m.createBlobSource }));
vi.mock("@/lib/backup", () => ({ createDatabaseSnapshot: m.createDatabaseSnapshot }));
vi.mock("@/lib/drive/alerts", () => ({ alertAdmins: vi.fn() }));

const { advanceBackup } = await import("@/lib/drive/advance");

const RUN = "2026-12-03";
const NOW = new Date("2026-12-03T03:30:00Z");
const MASTER_KEY = randomBytes(32);
const MASTER_KEY_B64 = MASTER_KEY.toString("base64");

type Alert = { title: string; lines: string[] };
type Env = Record<string, string | undefined>;

/** Wraps a memory store so the lease writes, the writability probe and every other upload show up in `m.calls`. */
function logged(store: MemoryDriveStore): DriveStore {
  return new Proxy(store, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target) as unknown;
      if (typeof value !== "function") return value;
      if (prop === "upload") {
        return (folderId: string, name: string, body: Buffer, opts?: unknown) => {
          if (name === LOCK_FILE) m.calls.push(JSON.parse(body.toString("utf8")).releasedAt === undefined ? "lock:acquire" : "lock:release");
          else m.calls.push(`upload:${name}`);
          return (value as (...args: unknown[]) => unknown).call(target, folderId, name, body, opts);
        };
      }
      if (prop === "checkWritable") {
        return () => {
          m.calls.push("checkWritable");
          return (value as () => unknown).call(target);
        };
      }
      return (value as (...args: unknown[]) => unknown).bind(target);
    },
  }) as unknown as DriveStore;
}

type Rig = {
  first: MemoryDriveStore;
  second: MemoryDriveStore | null;
  deps: AdvanceDeps;
  alerts: Alert[];
  clock: { t: number };
  /** The waits the lease asked for (the fake sleep does not really wait, nor move the clock). */
  sleeps: number[];
};

function rig(opts: { mirror?: boolean; env?: Env } = {}): Rig {
  const first = new MemoryDriveStore();
  const second = opts.mirror ? new MemoryDriveStore() : null;
  const primary = logged(first);
  const mirror = second ? logged(second) : null;
  nameOf.set(primary, "first");
  if (mirror) nameOf.set(mirror, "second");

  const alerts: Alert[] = [];
  const clock = { t: NOW.getTime() };
  const sleeps: number[] = [];
  const deps: AdvanceDeps = {
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    primary,
    mirror,
    blobs: new FakeBlobSource(),
    snapshot: async () => fakeSnapshot({}),
    now: () => new Date(clock.t),
    alert: async (message) => {
      alerts.push(message);
    },
    holder: "holder-1",
    env: opts.env ?? { BACKUP_ENCRYPTION_KEY: MASTER_KEY_B64, VERCEL_GIT_COMMIT_SHA: "abc1234" },
  };
  return { first, second, deps, alerts, clock, sleeps };
}

const nameOf = new Map<unknown, string>();

const tickResult = (over: Partial<TickResult> = {}): TickResult => ({
  runId: RUN,
  status: "complete",
  uploaded: 3,
  remaining: 0,
  skipped: [],
  encrypted: true,
  ...over,
});

const quietRetention = { trashedDaily: [], trashedMonthly: [], trashedPool: 0, skipped: null, keptUnreadable: [], futureRuns: [] as string[] };
const okHealth = { status: "ok", lastCompleteRunId: RUN, reasons: [] };
const okReport = { ok: true, keyChecked: true, checked: 9, problems: [] };

async function seedRun(
  store: MemoryDriveStore,
  runId: string,
  files: Record<string, string> = {},
  manifest: Partial<Manifest> = {}
): Promise<string> {
  const daily = await store.ensureFolder(store.rootId, "daily");
  const folder = await store.ensureFolder(daily, runId);
  await store.upload(folder, "manifest.json", Buffer.from(JSON.stringify(makeManifest({ runId, ...manifest }))));
  for (const [name, text] of Object.entries(files)) await store.upload(folder, name, Buffer.from(text));
  return folder;
}

async function seedLock(store: MemoryDriveStore, runId: string, lock: unknown): Promise<void> {
  const daily = await store.ensureFolder(store.rootId, "daily");
  const folder = await store.ensureFolder(daily, runId);
  await store.upload(folder, LOCK_FILE, Buffer.from(typeof lock === "string" ? lock : JSON.stringify(lock)));
}

async function readLock(store: MemoryDriveStore, runId: string): Promise<Record<string, unknown> | null> {
  const file = store.files().find((f) => f.path === `daily/${runId}/${LOCK_FILE}`);
  return file ? (JSON.parse(file.bytes.toString("utf8")) as Record<string, unknown>) : null;
}

function readFile(store: MemoryDriveStore, path: string): Record<string, unknown> | null {
  const file = store.files().find((f) => f.path === path);
  return file ? (JSON.parse(file.bytes.toString("utf8")) as Record<string, unknown>) : null;
}

function asResult(value: unknown): AdvanceResult {
  expect(value).toHaveProperty("runId");
  return value as AdvanceResult;
}

beforeEach(() => {
  m.calls.length = 0;
  nameOf.clear();
  for (const mock of Object.values(m)) if (typeof mock === "function" && "mockReset" in mock) (mock as ReturnType<typeof vi.fn>).mockReset();

  m.runBackupTick.mockImplementation(async (_deps: unknown, opts: { runId: string }) => {
    m.calls.push("tick");
    return tickResult({ runId: opts.runId });
  });
  m.promoteMonthly.mockImplementation(async (store: DriveStore) => {
    m.calls.push(`promote:${nameOf.get(store)}`);
    return true;
  });
  m.applyRetention.mockImplementation(async (store: DriveStore) => {
    m.calls.push(`retention:${nameOf.get(store)}`);
    return quietRetention;
  });
  m.mirrorTick.mockImplementation(async () => {
    m.calls.push("mirror");
    return { runId: RUN, status: "complete", copied: 4, remaining: 0 };
  });
  m.assessHealth.mockImplementation(() => {
    m.calls.push("health");
    return okHealth;
  });
  m.verifyRun.mockImplementation(async () => {
    m.calls.push("verify");
    return okReport;
  });
  m.createBlobSource.mockReturnValue(new FakeBlobSource());
  m.createDatabaseSnapshot.mockResolvedValue(fakeSnapshot({}));
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

describe("advanceBackup: configuration", () => {
  it("does nothing and does not alert when Drive is not configured (primary null)", async () => {
    const { deps, alerts } = rig();
    expect(await advanceBackup({ chain: 0, verify: false }, { ...deps, primary: null })).toEqual({ skipped: "drive-not-configured" });
    expect(m.runBackupTick).not.toHaveBeenCalled();
    expect(alerts).toEqual([]);
  });

  it("is not configured when the environment has neither Drive variable", async () => {
    const { deps } = rig();
    const { primary: _primary, ...rest } = deps;
    void _primary;
    expect(await advanceBackup({ chain: 0, verify: false }, { ...rest, env: {} })).toEqual({ skipped: "drive-not-configured" });
    expect(m.createGoogleDriveStore).not.toHaveBeenCalled();
  });

  it("builds the first vault, the Blob source and the snapshot from the environment when none are passed in", async () => {
    const store = new MemoryDriveStore();
    const blobs = new FakeBlobSource();
    m.createGoogleDriveStore.mockReturnValue(logged(store));
    m.createBlobSource.mockReturnValue(blobs);
    m.runBackupTick.mockImplementation(async (tickDeps: { snapshot: () => Promise<unknown> }, opts: { runId: string }) => {
      await tickDeps.snapshot();
      return tickResult({ runId: opts.runId, status: "in-progress", remaining: 5 });
    });
    const env: Env = {
      GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON: JSON.stringify({ client_email: "bot@example.iam.gserviceaccount.com", private_key: "FAKE-KEY" }),
      GOOGLE_DRIVE_BACKUP_FOLDER_ID: "folder-main",
    };
    const { deps } = rig({ env });
    const { primary: _p, mirror: _m, blobs: _b, snapshot: _s, ...rest } = deps;
    void [_p, _m, _b, _s];

    await advanceBackup({ chain: 0, verify: false }, rest);

    expect(m.createGoogleDriveStore).toHaveBeenCalledTimes(1);
    expect(m.createGoogleDriveStore.mock.calls[0][0]).toMatchObject({ folderId: "folder-main", impersonate: null });
    expect(m.createBlobSource).toHaveBeenCalledWith(env);
    expect(m.runBackupTick.mock.calls[0][0].blobs).toBe(blobs);
    expect(m.createDatabaseSnapshot).toHaveBeenCalledTimes(1);
  });

  it("builds the second vault from the mirror variables, reusing the first key", async () => {
    const first = logged(new MemoryDriveStore());
    const second = logged(new MemoryDriveStore());
    nameOf.set(first, "first");
    nameOf.set(second, "second");
    m.createGoogleDriveStore.mockReturnValueOnce(first).mockReturnValueOnce(second);
    const env: Env = {
      GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON: JSON.stringify({ client_email: "bot@example.iam.gserviceaccount.com", private_key: "FAKE-KEY" }),
      GOOGLE_DRIVE_BACKUP_FOLDER_ID: "folder-main",
      GOOGLE_DRIVE_MIRROR_FOLDER_ID: "folder-mirror",
    };
    const { deps } = rig({ env });
    const { primary: _p, mirror: _m, ...rest } = deps;
    void [_p, _m];

    await advanceBackup({ chain: 0, verify: false }, rest);

    expect(m.createGoogleDriveStore).toHaveBeenCalledTimes(2);
    expect(m.createGoogleDriveStore.mock.calls[1][0]).toMatchObject({ folderId: "folder-mirror" });
    expect(m.createGoogleDriveStore.mock.calls[1][0].credentials.client_email).toBe("bot@example.iam.gserviceaccount.com");
    expect(m.mirrorTick.mock.calls[0][0].secondary).toBe(second);
  });

  it("refuses a mirror that points at the same folder as the first vault: alerts once, backs up anyway", async () => {
    const first = logged(new MemoryDriveStore());
    m.createGoogleDriveStore.mockReturnValue(first);
    const env: Env = {
      GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON: JSON.stringify({ client_email: "bot@example.iam.gserviceaccount.com", private_key: "FAKE-KEY" }),
      GOOGLE_DRIVE_BACKUP_FOLDER_ID: "same-folder",
      GOOGLE_DRIVE_MIRROR_FOLDER_ID: "same-folder",
    };
    const { deps, alerts } = rig({ env });
    const { primary: _p, mirror: _m, ...rest } = deps;
    void [_p, _m];

    const result = asResult(await advanceBackup({ chain: 0, verify: false }, rest));

    expect(m.mirrorTick).not.toHaveBeenCalled();
    expect(alerts).toHaveLength(1);
    expect(alerts[0].lines.join(" ")).toMatch(/second vault/i);
    expect(result.mirror).toMatchObject({ status: "failed" });
    expect(result.status).toBe("complete");
  });

  it("passes the parsed master key, the commit sha and the run id to the tick", async () => {
    const { deps } = rig();
    await advanceBackup({ chain: 0, verify: false }, deps);
    const [tickDeps, opts] = m.runBackupTick.mock.calls[0];
    expect(tickDeps.masterKey.equals(MASTER_KEY)).toBe(true);
    expect(tickDeps.commitSha).toBe("abc1234");
    expect(tickDeps.store).toBe(deps.primary);
    expect(tickDeps.now()).toEqual(NOW);
    expect(opts).toEqual({ runId: RUN, startedAt: expect.any(Number), finish: false });
  });

  it("passes a null master key and a null commit sha when the variables are not set", async () => {
    const { deps } = rig({ env: {} });
    await advanceBackup({ chain: 0, verify: false }, deps);
    const [tickDeps] = m.runBackupTick.mock.calls[0];
    expect(tickDeps.masterKey).toBeNull();
    expect(tickDeps.commitSha).toBeNull();
  });

  it("alerts and rethrows for a BACKUP_ENCRYPTION_KEY that is not a key, never printing it", async () => {
    const { deps, alerts } = rig({ env: { BACKUP_ENCRYPTION_KEY: "not-a-real-key-ZZZ" } });
    await expect(advanceBackup({ chain: 0, verify: false }, deps)).rejects.toThrow();
    expect(m.runBackupTick).not.toHaveBeenCalled();
    expect(alerts).toHaveLength(1);
    expect(JSON.stringify(alerts)).toContain("BACKUP_ENCRYPTION_KEY");
    expect(JSON.stringify(alerts)).not.toContain("not-a-real-key-ZZZ");
  });

  it("refuses a run id that is not a real date", async () => {
    const { deps } = rig();
    await expect(advanceBackup({ chain: 1, verify: false, runId: "2026-13-45" }, deps)).rejects.toBeInstanceOf(RangeError);
    expect(m.runBackupTick).not.toHaveBeenCalled();
  });
});

describe("advanceBackup: the tick lease", () => {
  it("skips the tick and writes nothing when another tick holds a fresh lease", async () => {
    const { deps, first, alerts, clock } = rig();
    await seedLock(first, RUN, { startedAt: clock.t - 30_000, holder: "someone-else" });
    m.calls.length = 0;

    const result = await advanceBackup({ chain: 0, verify: false }, deps);

    expect(result).toEqual({ skipped: "tick-in-progress" });
    expect(m.runBackupTick).not.toHaveBeenCalled();
    expect(m.calls).toEqual([]); // no lock write, no writability probe, nothing
    expect(await readLock(first, RUN)).toEqual({ startedAt: clock.t - 30_000, holder: "someone-else" });
    expect(alerts).toEqual([]);
  });

  it("takes over a lease that is 90 seconds old or older", async () => {
    const { deps, first, clock } = rig();
    await seedLock(first, RUN, { startedAt: clock.t - 90_000, holder: "crashed" });
    const result = await advanceBackup({ chain: 0, verify: false }, deps);
    expect(asResult(result).status).toBe("complete");
    expect(m.runBackupTick).toHaveBeenCalledTimes(1);
  });

  it("treats a lease that is 89 seconds old as still held", async () => {
    const { deps, first, clock } = rig();
    await seedLock(first, RUN, { startedAt: clock.t - 89_000, holder: "busy" });
    expect(await advanceBackup({ chain: 0, verify: false }, deps)).toEqual({ skipped: "tick-in-progress" });
  });

  it("goes ahead when the last tick released its lease a moment ago", async () => {
    const { deps, first, clock } = rig();
    await seedLock(first, RUN, { startedAt: 0, holder: "previous", releasedAt: clock.t - 1_000 });
    expect(asResult(await advanceBackup({ chain: 0, verify: false }, deps)).status).toBe("complete");
  });

  it("goes ahead when the lock file is unreadable or has no usable time, and when its time is far in the future", async () => {
    for (const lock of ["not json at all {", JSON.stringify({ holder: "x" }), JSON.stringify({ startedAt: "yesterday" }), { startedAt: NOW.getTime() + 600_000, holder: "skewed" }]) {
      m.runBackupTick.mockClear();
      const { deps, first } = rig();
      await seedLock(first, RUN, lock);
      expect(asResult(await advanceBackup({ chain: 0, verify: false }, deps)).status).toBe("complete");
      expect(m.runBackupTick).toHaveBeenCalledTimes(1);
    }
  });

  it("writes the lease before the tick and releases it last, after the tidy-up, the mirror and the health check", async () => {
    const { deps, first } = rig({ mirror: true });
    await advanceBackup({ chain: 0, verify: false }, deps);
    expect(m.calls).toEqual([
      "lock:acquire",
      "checkWritable",
      "tick",
      "promote:first",
      "retention:first",
      "mirror",
      "promote:second",
      "retention:second",
      "health",
      "lock:release",
    ]);
    expect(await readLock(first, RUN)).toEqual({ startedAt: 0, holder: "holder-1", releasedAt: NOW.getTime() });
  });

  it("stamps the lease with the time and the holder", async () => {
    const { deps, first } = rig();
    let seenDuringTick: Record<string, unknown> | null = null;
    m.runBackupTick.mockImplementation(async (_d: unknown, opts: { runId: string }) => {
      seenDuringTick = await readLock(first, RUN);
      return tickResult({ runId: opts.runId, status: "in-progress" });
    });
    await advanceBackup({ chain: 0, verify: false }, deps);
    expect(seenDuringTick).toEqual({ startedAt: NOW.getTime(), holder: "holder-1" });
  });

  it("releases the lease when the tick throws, and still throws", async () => {
    const { deps, first } = rig();
    m.runBackupTick.mockRejectedValue(new Error("Drive fell over"));
    await expect(advanceBackup({ chain: 0, verify: false }, deps)).rejects.toThrow("Drive fell over");
    expect(m.calls.at(-1)).toBe("lock:release");
    expect((await readLock(first, RUN))?.releasedAt).toBe(NOW.getTime());
  });

  it("releases the lease when the writability check throws, and the tick never runs", async () => {
    const { deps, first } = rig();
    first.failNth("checkWritable", 1, new Error("read only"));
    await expect(advanceBackup({ chain: 0, verify: false }, deps)).rejects.toThrow("read only");
    expect(m.runBackupTick).not.toHaveBeenCalled();
    expect((await readLock(first, RUN))?.releasedAt).toBe(NOW.getTime());
  });

  it("does not hide the real error when the lease cannot be released", async () => {
    const { deps, first } = rig();
    m.runBackupTick.mockImplementation(async () => {
      first.failNth("upload", 1, new Error("Drive went away while releasing"));
      throw new Error("the real problem");
    });
    await expect(advanceBackup({ chain: 0, verify: false }, deps)).rejects.toThrow("the real problem");
  });

  it("keeps the lease in the run folder of the pinned run, not today's", async () => {
    const { deps, first } = rig();
    await advanceBackup({ chain: 2, verify: false, runId: "2026-12-02" }, deps);
    expect(m.runBackupTick.mock.calls[0][1]).toMatchObject({ runId: "2026-12-02" });
    expect(await readLock(first, "2026-12-02")).toMatchObject({ releasedAt: NOW.getTime() });
    expect(await readLock(first, RUN)).toBeNull();
  });
});

describe("advanceBackup: what happens after the tick", () => {
  it("runs the tidy-up, the mirror and the health check only after a finished tick, in order, inside the lease", async () => {
    const { deps } = rig({ mirror: true });
    const result = asResult(await advanceBackup({ chain: 0, verify: false }, deps));
    expect(result.status).toBe("complete");
    const tick = m.calls.indexOf("tick");
    const release = m.calls.indexOf("lock:release");
    const after = ["promote:first", "retention:first", "mirror", "promote:second", "retention:second", "health"].map((c) => m.calls.indexOf(c));
    expect(after.every((i) => i > tick && i < release)).toBe(true);
    expect([...after].sort((a, b) => a - b)).toEqual(after);
  });

  it("does none of it when the tick is not finished (more slices to come)", async () => {
    const { deps, alerts } = rig({ mirror: true });
    m.runBackupTick.mockResolvedValue(tickResult({ status: "in-progress", remaining: 12, uploaded: 40 }));
    const result = asResult(await advanceBackup({ chain: 0, verify: true }, deps));
    expect(result).toMatchObject({ status: "in-progress", remaining: 12, uploaded: 40, retention: null, mirror: null, health: null, tidyDeferred: false });
    expect(m.promoteMonthly).not.toHaveBeenCalled();
    expect(m.applyRetention).not.toHaveBeenCalled();
    expect(m.mirrorTick).not.toHaveBeenCalled();
    expect(m.verifyRun).not.toHaveBeenCalled();
    expect(m.assessHealth).not.toHaveBeenCalled();
    expect(alerts).toEqual([]);
  });

  it("treats a partial run like a complete one", async () => {
    const { deps } = rig();
    m.runBackupTick.mockResolvedValue(tickResult({ status: "partial", skipped: [{ pathname: "a.pdf", reason: "too big" }] }));
    const result = asResult(await advanceBackup({ chain: 0, verify: false }, deps));
    expect(result.status).toBe("partial");
    expect(m.promoteMonthly).toHaveBeenCalledWith(deps.primary, RUN);
    expect(m.applyRetention).toHaveBeenCalledTimes(1);
    expect(m.assessHealth).toHaveBeenCalledTimes(1);
  });

  it("promotes and tidies the first vault with the run id and the current time", async () => {
    const { deps } = rig();
    await advanceBackup({ chain: 0, verify: false }, deps);
    expect(m.promoteMonthly).toHaveBeenCalledWith(deps.primary, RUN);
    expect(m.applyRetention).toHaveBeenCalledWith(deps.primary, NOW);
  });

  it("does not touch a second vault that is not configured", async () => {
    const { deps } = rig();
    const result = asResult(await advanceBackup({ chain: 0, verify: false }, deps));
    expect(m.mirrorTick).not.toHaveBeenCalled();
    expect(result.mirror).toBeNull();
    expect(m.assessHealth.mock.calls[0][2]).not.toHaveProperty("mirror");
  });

  it("promotes and tidies the second vault once the mirror has the run (complete or nothing to do), not while it is behind", async () => {
    for (const [status, expected] of [["complete", true], ["nothing-to-do", true], ["in-progress", false]] as const) {
      m.calls.length = 0;
      m.mirrorTick.mockResolvedValue({ runId: RUN, status, copied: 1, remaining: status === "in-progress" ? 7 : 0 });
      const { deps } = rig({ mirror: true });
      const result = asResult(await advanceBackup({ chain: 0, verify: false }, deps));
      expect(m.calls.includes("promote:second")).toBe(expected);
      expect(m.calls.includes("retention:second")).toBe(expected);
      expect(result.mirror).toMatchObject({ status });
    }
  });

  it("gives the mirror a time budget that fits what is left of the minute", async () => {
    const { deps, clock } = rig({ mirror: true });
    m.runBackupTick.mockImplementation(async (_d: unknown, opts: { runId: string }) => {
      clock.t += 18_000;
      return tickResult({ runId: opts.runId });
    });
    await advanceBackup({ chain: 0, verify: false }, deps);
    const [mirrorDeps, mirrorOpts] = m.mirrorTick.mock.calls[0];
    expect(mirrorDeps.primary).toBe(deps.primary);
    expect(mirrorDeps.secondary).toBe(deps.mirror);
    expect(mirrorDeps.now()).toBeInstanceOf(Date);
    expect(mirrorOpts.budgetMs).toBe(32_000);
  });

  it("uses at most the normal 40 seconds for the mirror when the tick was quick", async () => {
    const { deps } = rig({ mirror: true });
    await advanceBackup({ chain: 0, verify: false }, deps);
    expect(m.mirrorTick.mock.calls[0][1].budgetMs).toBe(40_000);
  });

  it("puts the mirror off to the next link when the minute is nearly spent, and says it has not started (remaining -1)", async () => {
    const { deps, first, clock } = rig({ mirror: true });
    await seedRun(first, RUN);
    m.verifyRun.mockImplementation(async () => {
      clock.t += 46_000;
      return okReport;
    });
    const result = asResult(await advanceBackup({ chain: 0, verify: true }, deps));
    expect(m.mirrorTick).not.toHaveBeenCalled();
    expect(result.mirror).toEqual({ status: "in-progress", copied: 0, remaining: -1 });
  });

  it("on a later link of the chain that only finds the run already done, just carries the mirror on", async () => {
    const { deps } = rig({ mirror: true });
    m.runBackupTick.mockResolvedValue(tickResult({ uploaded: 0 }));
    m.mirrorTick.mockImplementation(async () => {
      m.calls.push("mirror");
      return { runId: RUN, status: "in-progress", copied: 4, remaining: 9 };
    });
    const result = asResult(await advanceBackup({ chain: 3, verify: false, runId: RUN }, deps));
    expect(m.calls).toEqual(["lock:acquire", "checkWritable", "mirror", "lock:release"]);
    expect(result).toMatchObject({ retention: null, health: null, mirror: { status: "in-progress" }, tidyDeferred: false });
  });

  it("on that kind of link, once the second vault has just finished, also runs the health check (and not the main vault's tidy-up again)", async () => {
    const { deps } = rig({ mirror: true });
    m.runBackupTick.mockResolvedValue(tickResult({ uploaded: 0 }));
    const result = asResult(await advanceBackup({ chain: 3, verify: false, runId: RUN }, deps));
    expect(m.calls).toEqual(["lock:acquire", "checkWritable", "mirror", "promote:second", "retention:second", "health", "lock:release"]);
    expect(result).toMatchObject({ retention: null, mirror: { status: "complete" }, health: { status: "ok" }, tidyDeferred: false });
    expect(m.calls).not.toContain("promote:first");
    expect(m.calls).not.toContain("retention:first");
  });

  it("puts that health check off to a tidy link when the second vault finished with too little time left, without even listing the vault for it", async () => {
    const { deps, first, clock } = rig({ mirror: true });
    const list = vi.spyOn(first, "list");
    m.runBackupTick.mockResolvedValue(tickResult({ uploaded: 0 }));
    m.mirrorTick.mockImplementation(async () => {
      m.calls.push("mirror");
      clock.t += 44_000;
      return { runId: RUN, status: "complete", copied: 9, remaining: 0 };
    });
    m.applyRetention.mockImplementation(async (store: DriveStore) => {
      m.calls.push(`retention:${nameOf.get(store)}`);
      if (nameOf.get(store) === "second") clock.t += 4_000;
      return quietRetention;
    });
    const result = asResult(await advanceBackup({ chain: 3, verify: false, runId: RUN }, deps));
    expect(m.calls).toContain("retention:second");
    expect(m.calls).not.toContain("health");
    expect(list).not.toHaveBeenCalledWith(first.rootId); // listing the vault root is what the health check starts with
    expect(result).toMatchObject({ health: null, tidyDeferred: true });
  });

  it("does the full tidy-up on the link that finished the run, and on a fresh start even when the run was already done", async () => {
    for (const [chain, uploaded] of [[3, 1], [0, 0]] as const) {
      m.calls.length = 0;
      m.runBackupTick.mockResolvedValue(tickResult({ uploaded }));
      const { deps } = rig({ mirror: true });
      await advanceBackup({ chain, verify: false, runId: RUN }, deps);
      expect(m.calls).toContain("promote:first");
      expect(m.calls).toContain("retention:first");
      expect(m.calls).toContain("health");
    }
  });
});

describe("advanceBackup: tidy-up alerts", () => {
  it("alerts when the cleanup is refused by the mass-deletion guard", async () => {
    const { deps, alerts } = rig();
    m.applyRetention.mockResolvedValue({ ...quietRetention, skipped: "guard-tripped" });
    await advanceBackup({ chain: 0, verify: false }, deps);
    expect(alerts).toHaveLength(1);
    expect(alerts[0].lines.join(" ")).toMatch(/refused/i);
  });

  it("alerts when the pool cleanup is skipped because a kept backup's file list is unreadable", async () => {
    const { deps, alerts } = rig();
    m.applyRetention.mockResolvedValue({ ...quietRetention, skipped: "pool-unreadable" });
    await advanceBackup({ chain: 0, verify: false }, deps);
    expect(alerts).toHaveLength(1);
    expect(alerts[0].lines.join(" ")).toMatch(/file list/i);
  });

  it("alerts when backup folders were kept because their manifest could not be read", async () => {
    const { deps, alerts } = rig();
    m.applyRetention.mockResolvedValue({ ...quietRetention, keptUnreadable: ["2026-10-01", "2026-10"] });
    await advanceBackup({ chain: 0, verify: false }, deps);
    expect(alerts).toHaveLength(1);
    expect(alerts[0].lines.join(" ")).toMatch(/2 backup folders/);
    expect(alerts[0].lines.join(" ")).not.toContain("2026-10-01");
  });

  it("does not alert when the app's role cannot trash (the guardian does that) or when nothing was held back", async () => {
    for (const skipped of ["no-permission", null] as const) {
      const { deps, alerts } = rig();
      m.applyRetention.mockResolvedValue({ ...quietRetention, skipped });
      await advanceBackup({ chain: 0, verify: false }, deps);
      expect(alerts).toEqual([]);
    }
  });

  it("alerts once when the monthly copy throws, and still runs the cleanup and the health check", async () => {
    const { deps, alerts } = rig();
    m.promoteMonthly.mockRejectedValue(new Error("SECRET-PROMOTE-FAILURE-TEXT"));
    const result = asResult(await advanceBackup({ chain: 0, verify: false }, deps));
    expect(result.status).toBe("complete");
    expect(alerts).toHaveLength(1);
    expect(JSON.stringify(alerts)).not.toContain("SECRET-PROMOTE-FAILURE-TEXT");
    expect(m.calls).toContain("retention:first");
    expect(m.calls).toContain("health");
  });

  it("alerts once when the cleanup throws, and carries on to the health check without failing", async () => {
    const { deps, alerts } = rig();
    m.applyRetention.mockRejectedValue(new Error("SECRET-STORE-FAILURE-TEXT"));
    const result = asResult(await advanceBackup({ chain: 0, verify: false }, deps));
    expect(result.retention).toBeNull();
    expect(result.status).toBe("complete");
    expect(alerts).toHaveLength(1);
    expect(JSON.stringify(alerts)).not.toContain("SECRET-STORE-FAILURE-TEXT");
    expect(m.calls).toContain("health");
  });

  it("alerts for the second vault's cleanup in the same way", async () => {
    const { deps, alerts } = rig({ mirror: true });
    m.applyRetention.mockImplementation(async (store: DriveStore) => (nameOf.get(store) === "second" ? { ...quietRetention, skipped: "guard-tripped" } : quietRetention));
    await advanceBackup({ chain: 0, verify: false }, deps);
    expect(alerts).toHaveLength(1);
    expect(alerts[0].lines.join(" ")).toMatch(/second/i);
  });

  it("summarises the cleanup with counts and no run ids", async () => {
    const { deps } = rig();
    m.applyRetention.mockResolvedValue({ trashedDaily: ["2026-10-01"], trashedMonthly: [], trashedPool: 12, skipped: null, keptUnreadable: [], futureRuns: [] });
    const result = asResult(await advanceBackup({ chain: 0, verify: false }, deps));
    expect(result.retention).toEqual({ trashedDaily: 1, trashedMonthly: 0, trashedPool: 12, skipped: null, keptUnreadable: 0 });
  });
});

describe("advanceBackup: the second vault", () => {
  it("does not fail when the mirror throws: alerts once, says so in the result, and still runs the health check", async () => {
    const { deps, alerts } = rig({ mirror: true });
    m.mirrorTick.mockRejectedValue(new Error("SECRET-MIRROR-FAILURE-TEXT"));
    const result = asResult(await advanceBackup({ chain: 0, verify: false }, deps));
    expect(result.status).toBe("complete");
    expect(result.mirror).toEqual({ status: "failed", copied: 0, remaining: 0 });
    expect(alerts).toHaveLength(1);
    expect(alerts[0].lines.join(" ")).toMatch(/second/i);
    expect(JSON.stringify(alerts)).not.toContain("SECRET-MIRROR-FAILURE-TEXT");
    expect(m.calls).toContain("health");
    expect(m.calls.at(-1)).toBe("lock:release");
  });

  it("alerts once, and still tidies the second vault, when the monthly copy in it fails", async () => {
    const { deps, alerts } = rig({ mirror: true });
    m.promoteMonthly.mockImplementation(async (store: DriveStore) => {
      if (nameOf.get(store) === "second") throw new Error("SECRET-COPY-FAILURE-TEXT");
      return true;
    });
    const result = asResult(await advanceBackup({ chain: 0, verify: false }, deps));
    expect(alerts).toHaveLength(1);
    expect(JSON.stringify(alerts)).not.toContain("SECRET-COPY-FAILURE-TEXT");
    expect(result.mirror).toMatchObject({ status: "complete" });
    expect(m.calls).toContain("retention:second");
  });

  it("tells the health check about the second vault's newest complete run", async () => {
    const { deps, second } = rig({ mirror: true });
    await seedRun(second!, "2026-12-01");
    await seedRun(second!, "2026-11-30");
    await advanceBackup({ chain: 0, verify: false }, deps);
    expect(m.assessHealth.mock.calls[0][2]).toMatchObject({ mirror: { configured: true, latestCompleteRunId: "2026-12-01" } });
  });

  it("tells the health check the second vault has no complete run when it has none", async () => {
    const { deps } = rig({ mirror: true });
    await advanceBackup({ chain: 0, verify: false }, deps);
    expect(m.assessHealth.mock.calls[0][2]).toMatchObject({ mirror: { configured: true, latestCompleteRunId: null } });
  });
});

describe("advanceBackup: health", () => {
  it("passes lastVerifiedAt as null (not undefined) when no verified.json exists anywhere", async () => {
    const { deps, first } = rig();
    await seedRun(first, RUN);
    await advanceBackup({ chain: 0, verify: false }, deps);
    const extra = m.assessHealth.mock.calls[0][2];
    expect(extra).toHaveProperty("lastVerifiedAt");
    expect(extra.lastVerifiedAt).toBeNull();
  });

  it("passes the verifiedAt of the newest complete run folder", async () => {
    const { deps, first } = rig();
    await seedRun(first, RUN, { "verified.json": JSON.stringify({ verifiedAt: "2026-12-03T01:00:00.000Z", ok: true }) });
    await seedRun(first, "2026-12-02", { "verified.json": JSON.stringify({ verifiedAt: "2026-12-02T09:31:00.000Z", ok: true }) });
    await advanceBackup({ chain: 0, verify: false }, deps);
    expect(m.assessHealth.mock.calls[0][2].lastVerifiedAt).toBe("2026-12-03T01:00:00.000Z");
  });

  it("falls back to an older run's verified.json when today's run has not been checked yet (the 03:30 pass)", async () => {
    const { deps, first } = rig();
    await seedRun(first, RUN);
    await seedRun(first, "2026-12-02", { "verified.json": JSON.stringify({ verifiedAt: "2026-12-02T09:31:00.000Z", ok: true }) });
    await advanceBackup({ chain: 0, verify: false }, deps);
    expect(m.assessHealth.mock.calls[0][2].lastVerifiedAt).toBe("2026-12-02T09:31:00.000Z");
  });

  it("ignores a verified.json that is damaged or has no usable date", async () => {
    const { deps, first } = rig();
    await seedRun(first, RUN, { "verified.json": "{ not json" });
    await seedRun(first, "2026-12-02", { "verified.json": JSON.stringify({ verifiedAt: "last tuesday" }) });
    await advanceBackup({ chain: 0, verify: false }, deps);
    expect(m.assessHealth.mock.calls[0][2].lastVerifiedAt).toBeNull();
  });

  it("assesses the runs the first vault holds, at the current time", async () => {
    const { deps, first } = rig();
    await seedRun(first, RUN);
    await advanceBackup({ chain: 0, verify: false }, deps);
    const [runs, now] = m.assessHealth.mock.calls[0];
    expect(runs.map((r: { runId: string }) => r.runId)).toEqual([RUN]);
    expect(now).toEqual(NOW);
  });

  it("alerts when the health is failing or only a warning, with the health reasons", async () => {
    for (const status of ["failing", "warning"] as const) {
      const { deps, alerts } = rig();
      m.assessHealth.mockReturnValue({ status, lastCompleteRunId: RUN, reasons: ["Reason one.", "Reason two."] });
      const result = asResult(await advanceBackup({ chain: 0, verify: false }, deps));
      expect(alerts).toHaveLength(1);
      expect(alerts[0].lines).toEqual(expect.arrayContaining(["Reason one.", "Reason two."]));
      expect(result.health).toEqual({ status, reasons: ["Reason one.", "Reason two."] });
    }
  });

  it("does not alert when the health is ok", async () => {
    const { deps, alerts } = rig();
    const result = asResult(await advanceBackup({ chain: 0, verify: false }, deps));
    expect(alerts).toEqual([]);
    expect(result.health).toEqual({ status: "ok", reasons: [] });
  });
});

describe("advanceBackup: the read-back check (the 09:30 pass)", () => {
  it("reads the newest run back with the master key and five sampled files, and writes verified.json into its folder", async () => {
    const { deps, first, alerts } = rig();
    await seedRun(first, RUN);
    m.verifyRun.mockResolvedValue({ ok: true, keyChecked: true, checked: 9, problems: [] });

    await advanceBackup({ chain: 0, verify: true }, deps);

    expect(m.verifyRun).toHaveBeenCalledTimes(1);
    const [store, ref, opts] = m.verifyRun.mock.calls[0];
    expect(store).toBe(deps.primary);
    expect(ref).toBe(RUN); // the run it will describe, never "latest"
    expect(opts.masterKey.equals(MASTER_KEY)).toBe(true);
    expect(opts.sampleBlobs).toBe(5);
    expect(readFile(first, `daily/${RUN}/verified.json`)).toEqual({
      verifiedAt: NOW.toISOString(),
      ok: true,
      keyChecked: true,
      checked: 9,
      problemCount: 0,
      files: [],
    });
    expect(alerts).toEqual([]);
  });

  it("checks, and writes verified.json for, the newest COMPLETE run, by its id, when a newer run is unfinished", async () => {
    const { deps, first } = rig();
    await seedRun(first, "2026-12-02");
    const daily = await first.ensureFolder(first.rootId, "daily");
    await first.upload(await first.ensureFolder(daily, RUN), "tables-in-progress.txt", Buffer.from("x"));
    await advanceBackup({ chain: 0, verify: true }, deps);
    expect(m.verifyRun.mock.calls[0][1]).toBe("2026-12-02");
    expect(readFile(first, "daily/2026-12-02/verified.json")).toMatchObject({ ok: true });
    expect(readFile(first, `daily/${RUN}/verified.json`)).toBeNull();
  });

  it("reads nothing back when the vault has no complete run to describe", async () => {
    const { deps, alerts } = rig();
    await advanceBackup({ chain: 0, verify: true }, deps);
    expect(m.verifyRun).not.toHaveBeenCalled();
    expect(alerts).toEqual([]);
  });

  it("writes verified.json BEFORE the health check, so the check sees the fresh date", async () => {
    const { deps, first } = rig();
    await seedRun(first, RUN);
    await advanceBackup({ chain: 0, verify: true }, deps);
    expect(m.calls.indexOf("upload:verified.json")).toBeGreaterThan(m.calls.indexOf("verify"));
    expect(m.calls.indexOf("upload:verified.json")).toBeLessThan(m.calls.indexOf("health"));
    expect(m.assessHealth.mock.calls[0][2].lastVerifiedAt).toBe(NOW.toISOString());
  });

  it("does not read anything back when verify is false", async () => {
    const { deps, first } = rig();
    await seedRun(first, RUN);
    await advanceBackup({ chain: 0, verify: false }, deps);
    expect(m.verifyRun).not.toHaveBeenCalled();
    expect(m.calls).not.toContain("upload:verified.json");
  });

  it("records only the known file names of a failed check, never a problem's own text, and alerts without it", async () => {
    const { deps, first, alerts } = rig();
    const manifest = makeManifest({
      runId: RUN,
      tables: { tasks: { rows: 1, parts: [{ file: "tasks.part-0001.json.gz", rows: 1, bytes: 10, sha256: "a".repeat(64) }] } },
    });
    await seedRun(first, RUN, {}, { tables: manifest.tables });
    m.verifyRun.mockResolvedValue({
      ok: false,
      keyChecked: true,
      checked: 9,
      problems: [
        "tasks.part-0001.json.gz is damaged (upload_id=SECRET https://x)",
        "blobs/main/clients__contract.pdf__ab12cd34 (clients/contract.pdf) could not be read (https://www.googleapis.com/upload?upload_id=SECRET2)",
      ],
    });

    await advanceBackup({ chain: 0, verify: true }, deps);

    const record = readFile(first, `daily/${RUN}/verified.json`);
    expect(record).toEqual({
      verifiedAt: NOW.toISOString(),
      ok: false,
      keyChecked: true,
      checked: 9,
      problemCount: 2,
      files: ["tables/tasks.part-0001.json.gz"],
    });
    const stored = first.files().find((f) => f.path === `daily/${RUN}/verified.json`)!.bytes.toString("utf8");
    for (const text of [stored, JSON.stringify(alerts)]) {
      expect(text).not.toContain("SECRET");
      expect(text).not.toContain("https");
      expect(text).not.toContain("upload_id");
      expect(text).not.toContain("contract.pdf");
    }
    expect(alerts).toHaveLength(1);
    expect(alerts[0].lines.join(" ")).toContain("2 problems in the latest backup");
    expect(alerts[0].lines.join(" ")).toContain("tables/tasks.part-0001.json.gz");
    expect(alerts[0].lines.join(" ")).toMatch(/Backups page or the command line/);
  });

  it("recognises the manifest and the blob index by name, lists each file once, and keeps at most 20 of them", async () => {
    const { deps, first, alerts } = rig();
    const tables = Object.fromEntries(
      Array.from({ length: 30 }, (_, i) => [`table${i}`, { rows: 1, parts: [{ file: `table${i}.part-0001.json.gz`, rows: 1, bytes: 10, sha256: "a".repeat(64) }] }])
    );
    await seedRun(first, RUN, {}, { tables });
    m.verifyRun.mockResolvedValue({
      ok: false,
      keyChecked: true,
      checked: 40,
      problems: [
        "manifest.json is missing",
        "blobs-index.json.gz does not match its checksum",
        "blobs-index.json.gz could not be unzipped",
        ...Array.from({ length: 30 }, (_, i) => `table${i}.part-0001.json.gz is damaged`),
        "table3.part-0001.json.gz is also too short",
      ],
    });

    await advanceBackup({ chain: 0, verify: true }, deps);

    const files = readFile(first, `daily/${RUN}/verified.json`)!.files as string[];
    expect(files).toHaveLength(20);
    expect(new Set(files).size).toBe(20);
    expect(files.slice(0, 2)).toEqual(["manifest.json", "blobs-index.json.gz"]);
    expect(readFile(first, `daily/${RUN}/verified.json`)).toMatchObject({ problemCount: 34 });
    // The alert names at most 5 files.
    expect(alerts[0].lines.join(" ").match(/table\d+\.part|manifest\.json|blobs-index/g)!.length).toBeLessThanOrEqual(5);
  });

  it("names no file when no problem mentions a known file, and still counts them", async () => {
    const { deps, first } = rig();
    await seedRun(first, RUN);
    m.verifyRun.mockResolvedValue({ ok: false, keyChecked: true, checked: 3, problems: ["blobs/main/x__ab12cd34 (clients/x.pdf) is missing from the pool folder"] });
    await advanceBackup({ chain: 0, verify: true }, deps);
    expect(readFile(first, `daily/${RUN}/verified.json`)).toMatchObject({ problemCount: 1, files: [] });
  });

  it("alerts when the contents could not be opened although a key is configured", async () => {
    const { deps, first, alerts } = rig();
    await seedRun(first, RUN);
    m.verifyRun.mockResolvedValue({ ok: true, keyChecked: false, checked: 9, problems: [] });
    await advanceBackup({ chain: 0, verify: true }, deps);
    expect(alerts).toHaveLength(1);
    expect(alerts[0].lines.join(" ")).toContain("BACKUP_ENCRYPTION_KEY");
  });

  it("does not alert about an unchecked key when no key is configured", async () => {
    const { deps, first, alerts } = rig({ env: {} });
    await seedRun(first, RUN);
    m.verifyRun.mockResolvedValue({ ok: true, keyChecked: false, checked: 9, problems: [] });
    await advanceBackup({ chain: 0, verify: true }, deps);
    expect(alerts).toEqual([]);
  });

  it("alerts, without failing the response or the health check, when the check itself cannot run", async () => {
    const { deps, first, alerts } = rig();
    await seedRun(first, RUN);
    m.verifyRun.mockRejectedValue(new Error("SECRET-VERIFY-FAILURE-TEXT"));
    const result = asResult(await advanceBackup({ chain: 0, verify: true }, deps));
    expect(result.status).toBe("complete");
    expect(alerts).toHaveLength(1);
    expect(JSON.stringify(alerts)).not.toContain("SECRET-VERIFY-FAILURE-TEXT");
    expect(readFile(first, `daily/${RUN}/verified.json`)).toBeNull();
    expect(m.calls).toContain("health");
  });
});

describe("advanceBackup: the read-back has a time gate (I4)", () => {
  /** Makes the main vault's cleanup take `ms` of the minute (it runs just before the read-back). */
  function slowCleanup(clock: { t: number }, ms: number): void {
    m.applyRetention.mockImplementation(async (store: DriveStore) => {
      m.calls.push(`retention:${nameOf.get(store)}`);
      if (nameOf.get(store) === "first") clock.t += ms;
      return quietRetention;
    });
  }

  it("puts the read-back off to a tidy link when under 8 seconds are left, instead of running into the 60 second kill", async () => {
    const { deps, first, clock } = rig();
    await seedRun(first, RUN);
    slowCleanup(clock, 48_000);
    const result = asResult(await advanceBackup({ chain: 0, verify: true }, deps));
    expect(m.verifyRun).not.toHaveBeenCalled();
    expect(m.calls).not.toContain("upload:verified.json");
    expect(result.tidyDeferred).toBe(true);
  });

  it("still asks for the tidy link when the second vault is mid-way, or the read-back would never happen that day", async () => {
    // With the second vault unfinished, a deferred health check deliberately does NOT ask for a tidy
    // link (a plain link follows anyway). The put-off read-back has no such plain link to ride on,
    // since only a tidy link verifies, so it must ask for one by itself.
    const { deps, first, clock } = rig({ mirror: true });
    await seedRun(first, RUN);
    slowCleanup(clock, 48_000);
    const result = asResult(await advanceBackup({ chain: 0, verify: true }, deps));
    expect(result.mirror?.status).toBe("in-progress");
    expect(m.verifyRun).not.toHaveBeenCalled();
    expect(result.tidyDeferred).toBe(true);
  });

  it("still reads back with exactly 8 seconds left", async () => {
    const { deps, first, clock } = rig();
    await seedRun(first, RUN);
    slowCleanup(clock, 47_000);
    await advanceBackup({ chain: 0, verify: true }, deps);
    expect(m.verifyRun).toHaveBeenCalledTimes(1);
  });

  it("across the two links the read-back runs exactly once: not on the slow link, on the tidy link", async () => {
    const { deps, first, clock } = rig();
    await seedRun(first, RUN);
    slowCleanup(clock, 48_000);
    await advanceBackup({ chain: 0, verify: true }, deps);
    expect(m.verifyRun).not.toHaveBeenCalled();

    m.applyRetention.mockImplementation(async () => quietRetention);
    m.runBackupTick.mockResolvedValue(tickResult({ uploaded: 0 }));
    const tidyLink = asResult(await advanceBackup({ chain: 1, verify: true, runId: RUN, tidy: true }, deps));
    expect(m.verifyRun).toHaveBeenCalledTimes(1);
    expect(tidyLink.tidyDeferred).toBe(false);
  });

  it("does not ask for a read-back on a link that was not asked to verify, however slow", async () => {
    const { deps, first, clock } = rig();
    await seedRun(first, RUN);
    slowCleanup(clock, 30_000);
    const result = asResult(await advanceBackup({ chain: 0, verify: false }, deps));
    expect(m.verifyRun).not.toHaveBeenCalled();
    expect(result.tidyDeferred).toBe(false);
  });
});

describe("advanceBackup: a lost verified.json does not hide the check's findings", () => {
  it("alerts about the problems first, and a failing upload of verified.json is its own alert, never 'could not run'", async () => {
    const { deps, first, alerts } = rig();
    await seedRun(first, RUN);
    m.verifyRun.mockImplementation(async () => {
      first.failNth("upload", 1, new Error("SECRET-UPLOAD-FAILURE")); // the next upload is verified.json
      return { ok: false, keyChecked: true, checked: 9, problems: ["manifest.json is missing"] };
    });
    const result = asResult(await advanceBackup({ chain: 0, verify: true }, deps));
    expect(result.status).toBe("complete");
    const titles = alerts.map((a) => a.title);
    expect(titles).toContain("The backup check found a problem");
    expect(titles).not.toContain("The backup check could not run");
    expect(titles).toContain("The backup check result could not be saved");
    expect(titles.indexOf("The backup check found a problem")).toBeLessThan(titles.indexOf("The backup check result could not be saved"));
    expect(JSON.stringify(alerts)).not.toContain("SECRET-UPLOAD-FAILURE");
    expect(alerts.find((a) => a.title === "The backup check found a problem")!.lines.join(" ")).toContain("manifest.json");
  });
});

describe("advanceBackup: what it tells the tick and the read-back (the wiring)", () => {
  it("counts the tick's time from the start of the call, before the lease's settle delay and the writable check", async () => {
    // The tick measures its limits with the real clock (Date.now), so that is the clock this checks.
    const { deps } = rig();
    const realNow = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    try {
      deps.sleep = async (ms) => {
        realNow.mockReturnValue(1_000_000 + ms); // the settle delay really takes time here
      };
      await advanceBackup({ chain: 0, verify: false }, deps);
    } finally {
      realNow.mockRestore();
    }
    expect(m.runBackupTick.mock.calls[0][1].startedAt).toBe(1_000_000);
  });

  it("does not tie the tick's start to the injected clock, which a test or a caller can set to any time", async () => {
    const { deps, clock } = rig();
    clock.t = new Date("2001-01-01T00:00:00Z").getTime();
    const before = Date.now();
    await advanceBackup({ chain: 0, verify: false }, deps);
    const startedAt = m.runBackupTick.mock.calls[0][1].startedAt as number;
    expect(startedAt).toBeGreaterThanOrEqual(before);
    expect(startedAt).toBeLessThanOrEqual(Date.now());
  });

  it("does not ask the tick to finish the run on a link that is not the last (no flag, or false)", async () => {
    for (const options of [{ chain: 0, verify: false }, { chain: 19, verify: false, runId: RUN }, { chain: 19, verify: false, runId: RUN, lastLink: false }]) {
      const { deps } = rig();
      m.runBackupTick.mockClear();
      await advanceBackup(options, deps);
      expect(m.runBackupTick.mock.calls[0][1].finish).toBe(false);
    }
  });

  it("asks the tick to finish the run as partial on the last link of the chain", async () => {
    const { deps } = rig();
    await advanceBackup({ chain: 20, verify: false, runId: RUN, lastLink: true }, deps);
    expect(m.runBackupTick.mock.calls[0][1]).toEqual({ runId: RUN, startedAt: expect.any(Number), finish: true });
  });

  it("after a run finished by the last link in under 20 seconds, still goes backup, promote, retention, mirror, health, all inside the lease, even if that link copied nothing itself (a slow last link is the next describe)", async () => {
    const { deps } = rig({ mirror: true });
    m.runBackupTick.mockImplementation(async (_d: unknown, opts: { runId: string }) => {
      m.calls.push("tick");
      return tickResult({ runId: opts.runId, status: "partial", uploaded: 0, remaining: 0, skipped: [{ pathname: "a.pdf", reason: "not copied yet" }] });
    });
    const result = asResult(await advanceBackup({ chain: 20, verify: false, runId: RUN, lastLink: true }, deps));
    expect(result.status).toBe("partial");
    expect(m.calls).toEqual(["lock:acquire", "checkWritable", "tick", "promote:first", "retention:first", "mirror", "promote:second", "retention:second", "health", "lock:release"]);
  });

  it("limits the read-back's sample to files of 20 MB or less, so one big file cannot use up the minute", async () => {
    const { deps, first } = rig();
    await seedRun(first, RUN);
    await advanceBackup({ chain: 0, verify: true }, deps);
    expect(m.verifyRun.mock.calls[0][2].sampleMaxBytes).toBe(20 * 1024 * 1024);
    expect(m.verifyRun.mock.calls[0][2].sampleBlobs).toBe(5);
  });

  it("explains a database copy that ran out of its time box in fixed words, with no names or ids, and rethrows it", async () => {
    const { deps, alerts } = rig();
    const error = new DatabaseHalfTooSlowError();
    error.message = "SECRET-SLOW-DETAIL tables/tasks.part-0003.json.gz id=1AbCdEf";
    m.runBackupTick.mockRejectedValue(error);
    await expect(advanceBackup({ chain: 0, verify: false }, deps)).rejects.toBe(error);
    expect(alerts).toHaveLength(1);
    const text = alerts[0].lines.join(" ");
    expect(text).toMatch(/The database copy did not finish inside its time limit/);
    expect(text).toMatch(/needs a look/i);
    expect(text).not.toMatch(/unexpected problem/i);
    for (const leak of ["SECRET-SLOW-DETAIL", "tasks.part", "1AbCdEf", "tables/", error.message]) expect(JSON.stringify(alerts)).not.toContain(leak);
  });
});

describe("advanceBackup: a planted future-dated run is never trusted as the newest backup", () => {
  const DAY_MS = 24 * 60 * 60 * 1000;
  const dayId = (n: number) => dateKey(new Date(NOW.getTime() - n * DAY_MS));
  const FAKE = "2027-01-15"; // a plausible, complete-looking run dated well after today
  const FUTURE_TEXT = /dated in the future/i;
  /** A locked manifest, so the health check has nothing to say about locking. */
  const locked = { alg: "aes-256-gcm" as const, keyId: "abcd1234", wrappedDataKey: "AAAA", wrapNonce: "BBBB", wrapTag: "CCCC" };

  /** The real health check instead of the mock, so the future-dated rule of health.ts is part of what is tested. */
  async function withRealHealth(): Promise<void> {
    const actual = await vi.importActual<typeof import("@/lib/drive/health")>("@/lib/drive/health");
    m.assessHealth.mockImplementation((...args: Parameters<typeof actual.assessHealth>) => {
      m.calls.push("health");
      return actual.assessHealth(...args);
    });
  }

  function loggedAlertRig(opts: { mirror?: boolean } = {}) {
    const r = rig(opts);
    r.deps.alert = async (message) => {
      m.calls.push(`alert:${message.title}`);
      r.alerts.push(message);
    };
    return r;
  }

  it("the pre-backup check still alerts that the real newest backup is 2 days old, and also says a folder is dated in the future", async () => {
    await withRealHealth();
    const { deps, first, alerts } = loggedAlertRig();
    await seedRun(first, dayId(2));
    await seedRun(first, FAKE);
    await advanceBackup({ chain: 0, verify: true }, deps);
    const text = alerts[0].lines.join(" ");
    expect(text).toMatch(FUTURE_TEXT);
    expect(text).toContain("2 days");
    expect(text).toContain(dayId(2));
    expect(m.calls.indexOf("alert:" + alerts[0].title)).toBeLessThan(m.calls.indexOf("tick"));
  });

  it("says the stale part once, not twice, when the health check's own reasons already cover it (3 or more days old)", async () => {
    for (const age of [3, 4]) {
      m.calls.length = 0;
      await withRealHealth();
      const { deps, first, alerts } = loggedAlertRig();
      await seedRun(first, dayId(age), {}, { encryption: locked });
      await seedRun(first, FAKE);
      await advanceBackup({ chain: 0, verify: true }, deps);
      expect(alerts[0].lines).toHaveLength(2);
      expect(alerts[0].lines[0]).toMatch(FUTURE_TEXT);
      expect(alerts[0].lines[1]).toContain(dayId(age));
    }
  });

  it("the pre-backup check reports a planted folder even when the real newest backup is fresh (a fake newest run must not make the vault look healthy)", async () => {
    await withRealHealth();
    const { deps, first, alerts } = loggedAlertRig();
    await seedRun(first, dayId(1));
    await seedRun(first, FAKE);
    await advanceBackup({ chain: 0, verify: true }, deps);
    expect(alerts[0].title).toBe("The Google Drive backup is failing");
    expect(alerts[0].lines.join(" ")).toMatch(FUTURE_TEXT);
    expect(m.calls.indexOf("alert:" + alerts[0].title)).toBeLessThan(m.calls.indexOf("tick"));
    expect(JSON.stringify(alerts)).not.toContain(FAKE);
  });

  it("a vault with only today's own folder and a planted one is not 'just set up'", async () => {
    await withRealHealth();
    const { deps, first, alerts } = loggedAlertRig();
    await seedRun(first, FAKE);
    await advanceBackup({ chain: 0, verify: true }, deps);
    expect(alerts[0].lines.join(" ")).toMatch(FUTURE_TEXT);
    expect(m.calls.indexOf("alert:" + alerts[0].title)).toBeLessThan(m.calls.indexOf("tick")); // before the backup, not only after it
  });

  it("the health check after a finished backup raises the future-dated alert too, and the planted run stays in the list it is given", async () => {
    await withRealHealth();
    const { deps, first, alerts } = rig();
    await seedRun(first, dayId(1));
    await seedRun(first, FAKE);
    const result = asResult(await advanceBackup({ chain: 0, verify: false }, deps));
    expect(result.health?.status).toBe("failing");
    expect(result.health?.reasons.join(" ")).toMatch(FUTURE_TEXT);
    expect(alerts).toHaveLength(1);
    expect(alerts[0].title).toBe("The Google Drive backup is failing");
    expect(alerts[0].lines.join(" ")).toMatch(FUTURE_TEXT);
    expect(JSON.stringify(alerts)).not.toContain(FAKE);
    const runsGiven = m.assessHealth.mock.calls[0][0] as { runId: string }[];
    expect(runsGiven.map((r) => r.runId)).toContain(FAKE);
  });

  it("stays silent about a clean vault, so these alerts mean something", async () => {
    await withRealHealth();
    const { deps, first, alerts } = rig();
    await seedRun(first, dayId(1), {}, { encryption: locked });
    await advanceBackup({ chain: 0, verify: true }, deps);
    expect(alerts).toEqual([]);
  });

  it("reads back the newest REAL run and writes verified.json into the real run's folder, never the planted one's", async () => {
    const { deps, first } = rig();
    await seedRun(first, dayId(1));
    await seedRun(first, FAKE);
    await advanceBackup({ chain: 0, verify: true }, deps);
    expect(m.verifyRun).toHaveBeenCalledTimes(1);
    expect(m.verifyRun.mock.calls[0][1]).toBe(dayId(1));
    expect(readFile(first, `daily/${dayId(1)}/verified.json`)).not.toBeNull();
    expect(readFile(first, `daily/${FAKE}/verified.json`)).toBeNull();
  });

  it("reads nothing back, and writes nothing, when the only complete run is a planted one", async () => {
    const { deps, first } = rig();
    await seedRun(first, FAKE);
    await advanceBackup({ chain: 0, verify: true }, deps);
    expect(m.verifyRun).not.toHaveBeenCalled();
    expect(readFile(first, `daily/${FAKE}/verified.json`)).toBeNull();
  });

  it("tells the health check the second vault's newest REAL complete run, not a planted one", async () => {
    const { deps, second } = rig({ mirror: true });
    await seedRun(second!, dayId(1));
    await seedRun(second!, FAKE);
    await advanceBackup({ chain: 0, verify: false }, deps);
    expect(m.assessHealth.mock.calls[0][2]).toMatchObject({ mirror: { configured: true, latestCompleteRunId: dayId(1) } });
  });

  it("does not take a planted run's verified.json as proof that a check was done", async () => {
    const { deps, first } = rig();
    const realCheck = "2026-11-20T09:30:00.000Z";
    await seedRun(first, dayId(3), { "verified.json": JSON.stringify({ verifiedAt: realCheck }) });
    await seedRun(first, FAKE, { "verified.json": JSON.stringify({ verifiedAt: NOW.toISOString() }) });
    await advanceBackup({ chain: 0, verify: false }, deps);
    expect(m.assessHealth.mock.calls[0][2].lastVerifiedAt).toBe(realCheck);
  });

  it("alerts about a future-dated folder in the SECOND vault, which the health check never sees, without naming it", async () => {
    const { deps, alerts } = rig({ mirror: true });
    m.applyRetention.mockImplementation(async (store: DriveStore) => ({ ...quietRetention, futureRuns: nameOf.get(store) === "second" ? [FAKE, "2027-02"] : [] }));
    await advanceBackup({ chain: 0, verify: false }, deps);
    expect(alerts).toHaveLength(1);
    expect(alerts[0].title).toBe("Backup cleanup needs attention");
    expect(alerts[0].lines.join(" ")).toMatch(/second vault/i);
    expect(alerts[0].lines.join(" ")).toMatch(FUTURE_TEXT);
    expect(JSON.stringify(alerts)).not.toContain("2027");
  });

  it("does not repeat the main vault's future-dated folder in a cleanup alert (the health check already says it)", async () => {
    const { deps, alerts } = rig();
    m.applyRetention.mockResolvedValue({ ...quietRetention, futureRuns: [FAKE] });
    await advanceBackup({ chain: 0, verify: false }, deps);
    expect(alerts).toEqual([]);
  });

  it("keeps the order of the destructive steps with a planted run in the vault: backup, promote, retention, mirror, health", async () => {
    await withRealHealth();
    const { deps, first } = rig({ mirror: true });
    await seedRun(first, dayId(1));
    await seedRun(first, FAKE);
    await advanceBackup({ chain: 0, verify: false }, deps);
    const steps = ["tick", "promote:first", "retention:first", "mirror", "promote:second", "retention:second", "health"];
    expect(m.calls.filter((c) => steps.includes(c))).toEqual(steps);
  });
});

describe("advanceBackup: the last link of the chain and the one tidy-only link after it", () => {
  const capLink = { chain: 20, verify: false, runId: RUN, lastLink: true };
  const tidyOnly = { chain: 21, verify: false, runId: RUN, tidy: true, lastLink: true };
  const WHOLE_TIDY_UP = ["promote:first", "retention:first", "mirror", "promote:second", "retention:second", "health"];

  /** A tick that copies for `ms` and then finishes the run as partial (what the last link does with its whole budget). */
  function slowFinish(clock: { t: number }, ms: number): void {
    m.runBackupTick.mockImplementation(async (_d: unknown, opts: { runId: string }) => {
      m.calls.push("tick");
      clock.t += ms;
      return tickResult({ runId: opts.runId, status: "partial", uploaded: 6, skipped: [{ pathname: "a.pdf", reason: "not copied yet" }] });
    });
  }

  /** A tick on a run that is already finished: nothing to upload. */
  function foundFinished(clock: { t: number }, ms = 0): void {
    m.runBackupTick.mockImplementation(async (_d: unknown, opts: { runId: string }) => {
      m.calls.push("tick");
      clock.t += ms;
      return tickResult({ runId: opts.runId, status: "partial", uploaded: 0, skipped: [{ pathname: "a.pdf", reason: "not copied yet" }] });
    });
  }

  it("a last link that copies for its whole budget finishes the run as partial, puts its whole tidy-up off, and the chain now asks for the tidy-only link", async () => {
    const { deps, clock } = rig({ mirror: true });
    slowFinish(clock, 40_000);
    const result = asResult(await advanceBackup(capLink, deps));
    expect(result).toMatchObject({ status: "partial", uploaded: 6, retention: null, mirror: null, health: null, tidyDeferred: true });
    expect(m.runBackupTick.mock.calls[0][1].finish).toBe(true);
    // Nothing destructive ran on a link with no time left: the lease, the writable check and the tick only.
    expect(m.calls).toEqual(["lock:acquire", "checkWritable", "tick", "lock:release"]);
    expect(wantsNextLink(result, 20)).toBe(true);
    expect(wantsNextLink(result, 21)).toBe(false);
  });

  it("the tidy-only link does promote, retention, mirror and health, in that order, after its own tick and inside its own lease", async () => {
    const { deps, clock } = rig({ mirror: true });
    slowFinish(clock, 40_000);
    await advanceBackup(capLink, deps);

    m.calls.length = 0;
    clock.t += 5_000; // the next link is a separate call with its own minute
    foundFinished(clock);
    const result = asResult(await advanceBackup(tidyOnly, deps));
    expect(m.calls).toEqual(["lock:acquire", "checkWritable", "tick", ...WHOLE_TIDY_UP, "lock:release"]);
    expect(result).toMatchObject({ status: "partial", uploaded: 0, tidyDeferred: false, health: { status: "ok" } });
    expect(result.retention).not.toBeNull();
    expect(wantsNextLink(result, 21)).toBe(false);
  });

  it("the tidy-only link asks for nothing more, even when it too has to put work off, so no loop is possible", async () => {
    const { deps, clock } = rig({ mirror: true });
    foundFinished(clock, 25_000);
    const result = asResult(await advanceBackup(tidyOnly, deps));
    expect(result.tidyDeferred).toBe(true);
    expect(m.calls).not.toContain("retention:first");
    for (const chain of [21, 22, 40]) expect(wantsNextLink(result, chain)).toBe(false);
  });

  it("a last link that finished the run with time to spare does the whole tidy-up itself and asks for no tidy-only link", async () => {
    const { deps, clock } = rig({ mirror: true });
    foundFinished(clock, 5_000);
    const result = asResult(await advanceBackup(capLink, deps));
    expect(m.calls).toEqual(["lock:acquire", "checkWritable", "tick", ...WHOLE_TIDY_UP, "lock:release"]);
    expect(result.tidyDeferred).toBe(false);
    expect(wantsNextLink(result, 20)).toBe(false);
  });

  it("an unfinished run at the cap asks for no link at all (the cron carries it on)", async () => {
    const { deps, clock } = rig({ mirror: true });
    m.runBackupTick.mockImplementation(async (_d: unknown, opts: { runId: string }) => {
      clock.t += 40_000;
      return tickResult({ runId: opts.runId, status: "in-progress", remaining: 30, uploaded: 5 });
    });
    const result = asResult(await advanceBackup(capLink, deps));
    expect(result.status).toBe("in-progress");
    expect(wantsNextLink(result, 20)).toBe(false);
  });
});

describe("advanceBackup: failures", () => {
  it("alerts once with fixed text and rethrows the original error", async () => {
    const { deps, alerts } = rig();
    const error = new Error("SECRET-RAW-ERROR-TEXT with a key AAAA-BBBB");
    m.runBackupTick.mockRejectedValue(error);
    await expect(advanceBackup({ chain: 0, verify: false }, deps)).rejects.toBe(error);
    expect(alerts).toHaveLength(1);
    expect(JSON.stringify(alerts)).not.toContain("SECRET-RAW-ERROR-TEXT");
    expect(JSON.stringify(alerts)).not.toContain("AAAA-BBBB");
    expect(m.calls).not.toContain("promote:first");
  });

  it("includes the fix hint of a Drive access error", async () => {
    const { deps, alerts } = rig();
    m.runBackupTick.mockRejectedValue(new DriveAccessError("RAW GOOGLE MESSAGE", "Add the service account as Contributor on the Shared Drive."));
    await expect(advanceBackup({ chain: 0, verify: false }, deps)).rejects.toBeInstanceOf(DriveAccessError);
    expect(alerts[0].lines).toContain("Add the service account as Contributor on the Shared Drive.");
    expect(JSON.stringify(alerts)).not.toContain("RAW GOOGLE MESSAGE");
  });

  it("explains each key problem in fixed words, never with the error's own message", async () => {
    const cases: [Error, RegExp][] = [
      [new WrongKeyError("WRONG-KEY-DETAIL-1"), /does not open/i],
      [new EncryptionKeyMissingError(), /not set/i],
      [new VaultKeyMissingError(), /vault-key\.json/i],
      [new StaleTablePartError(), /could not be checked or replaced/i],
      [new DuplicateVaultKeyError(), /more than one different key file/i],
      [new VaultKeyFileError("VKF-DETAIL-1", [{ path: "p", message: "m" }]), /is damaged/i],
      [new DriveIntegrityError("INTEGRITY-DETAIL-1"), /stored a file differently/i],
    ];
    for (const [error, expected] of cases) {
      const { deps, alerts } = rig();
      m.runBackupTick.mockRejectedValue(error);
      await expect(advanceBackup({ chain: 0, verify: false }, deps)).rejects.toBe(error);
      expect(alerts).toHaveLength(1);
      expect(alerts[0].lines.join(" ")).toMatch(expected);
      expect(JSON.stringify(alerts)).not.toContain(error.message);
    }
  });

  /** Errors with a marker, a pathname and an id in their own message: none of it may reach an alert. */
  function leaky<T extends Error>(error: T): T {
    error.message = `${error.message} SECRET-ERROR-TEXT tables/tasks.part-0001.json.gz id=1AbCdEfGh`;
    return error;
  }
  const LEAKS = ["SECRET-ERROR-TEXT", "tasks.part", "1AbCdEfGh", "tables/"];

  it("tells an operator what to do about two different vault key files, in fixed short words and no names", async () => {
    const { deps, alerts } = rig();
    const error = leaky(new DuplicateVaultKeyError());
    m.runBackupTick.mockRejectedValue(error);
    await expect(advanceBackup({ chain: 0, verify: false }, deps)).rejects.toBe(error);
    expect(alerts).toHaveLength(1);
    expect(alerts[0].title).toBe("The Google Drive backup failed");
    const text = alerts[0].lines.join(" ");
    expect(text).toMatch(/more than one different key file/i);
    expect(text).toMatch(/Nothing was backed up|nothing was backed up/);
    expect(text).toMatch(/extra files named vault-key\.json/);
    // The rule is the one of the thrown error (backup-run.ts): the key file that matches the newest manifest, not the oldest.
    expect(text).toMatch(/Do not delete anything until you are sure/);
    expect(text).toMatch(/Ask your tech helper to open the newest daily folder's manifest.json/);
    expect(text).toMatch(/keep the vault-key.json whose key id matches its encryption block/);
    expect(text).toMatch(/the one you made first may be the wrong one/);
    expect(text).toMatch(/move the other out of the vault by hand and press Back up now/);
    expect(text).not.toMatch(/Keep the one you made first/);
    expect(text).toMatch(/tech helper/i);
    expect(text).not.toMatch(/unexpected problem/i);
    for (const leak of LEAKS) expect(JSON.stringify(alerts)).not.toContain(leak);
  });

  it("tells an operator what to do about a damaged vault key file, without making a new key", async () => {
    const { deps, alerts } = rig();
    const error = leaky(new VaultKeyFileError("vault-key.json is not valid JSON", [{ path: "encryption.wrapTag", message: "SECRET-ISSUE" }]));
    m.runBackupTick.mockRejectedValue(error);
    await expect(advanceBackup({ chain: 0, verify: false }, deps)).rejects.toBe(error);
    expect(alerts).toHaveLength(1);
    const text = alerts[0].lines.join(" ");
    expect(text).toMatch(/vault key file \(vault-key\.json\) is damaged/i);
    expect(text).toMatch(/Do not make a new key/);
    expect(text).toMatch(/runbook/i);
    expect(text).not.toMatch(/unexpected problem/i);
    for (const leak of [...LEAKS, "SECRET-ISSUE", "wrapTag"]) expect(JSON.stringify(alerts)).not.toContain(leak);
  });

  it("says Drive stored a file differently, or two backups wrote at once, and that the next run tries again", async () => {
    const { deps, alerts } = rig();
    const error = leaky(new DriveIntegrityError('Google Drive stored "tasks.part-0001.json.gz" incorrectly'));
    m.runBackupTick.mockRejectedValue(error);
    await expect(advanceBackup({ chain: 0, verify: false }, deps)).rejects.toBe(error);
    expect(alerts).toHaveLength(1);
    const text = alerts[0].lines.join(" ");
    expect(text).toMatch(/stored a file differently from what was sent/i);
    expect(text).toMatch(/next run tries again/i);
    expect(text).not.toMatch(/unexpected problem/i);
    for (const leak of LEAKS) expect(JSON.stringify(alerts)).not.toContain(leak);
  });

  it("says Drive did not answer, and that this is usually temporary, for the store's own HTTP failure (matched by name: the class is private to the store)", async () => {
    const { deps, alerts } = rig();
    const error = leaky(new Error("Google Drive answered HTTP 503 (backendError)"));
    error.name = "DriveHttpError";
    m.runBackupTick.mockRejectedValue(error);
    await expect(advanceBackup({ chain: 0, verify: false }, deps)).rejects.toBe(error);
    expect(alerts).toHaveLength(1);
    const text = alerts[0].lines.join(" ");
    expect(text).toMatch(/did not answer, or answered with an error/i);
    expect(text).toMatch(/usually temporary/i);
    expect(text).not.toMatch(/unexpected problem/i);
    for (const leak of [...LEAKS, "503", "backendError"]) expect(JSON.stringify(alerts)).not.toContain(leak);
  });

  it("keeps the generic line, with no text from the error, for the classes that can only be bugs on this path", async () => {
    // TamperedError and ManifestError are caught inside the backup; BlobListError never leaves the Blob source (the module is mocked here, so the real class is loaded).
    const { BlobListError } = await vi.importActual<typeof import("@/lib/drive/blob-source")>("@/lib/drive/blob-source");
    for (const error of [leaky(new TamperedError("x")), leaky(new ManifestError("x", [])), leaky(new BlobListError([], ["assets"], new Error("x")))]) {
      const { deps, alerts } = rig();
      m.runBackupTick.mockRejectedValue(error);
      await expect(advanceBackup({ chain: 0, verify: false }, deps)).rejects.toBe(error);
      expect(alerts).toHaveLength(1);
      expect(alerts[0].lines.join(" ")).toMatch(/unexpected problem/i);
      for (const leak of LEAKS) expect(JSON.stringify(alerts)).not.toContain(leak);
    }
  });

  it("gives every alert line of every error class here as a fixed text: nothing from a changed message ever shows up", async () => {
    const classes: (() => Error)[] = [
      () => new DuplicateVaultKeyError(),
      () => new VaultKeyFileError("x", []),
      () => new DriveIntegrityError("x"),
      () => new StaleTablePartError(),
      () => new DatabaseHalfTooSlowError(),
      () => new VaultKeyMissingError(),
      () => new EncryptionKeyMissingError(),
      () => new WrongKeyError("x"),
    ];
    for (const make of classes) {
      const texts = new Set<string>();
      for (const message of ["", "SECRET-ONE tables/a.json.gz", "SECRET-TWO id=ZzYyXx"]) {
        const { deps, alerts } = rig();
        const error = make();
        error.message = message;
        m.runBackupTick.mockRejectedValue(error);
        await expect(advanceBackup({ chain: 0, verify: false }, deps)).rejects.toBe(error);
        texts.add(JSON.stringify(alerts));
      }
      expect(texts.size, make().name).toBe(1);
    }
  });

  it("tells how to fix a stale unlocked table file, and carries nothing from the error itself", async () => {
    const { deps, alerts } = rig();
    const error = new StaleTablePartError();
    error.message = "tables/tasks.part-0001.json.gz id=1AbCdEfGh could not be replaced SECRET-STALE-DETAIL";
    m.runBackupTick.mockRejectedValue(error);
    await expect(advanceBackup({ chain: 0, verify: false }, deps)).rejects.toBe(error);
    expect(alerts).toHaveLength(1);
    const text = alerts[0].lines.join(" ");
    // The remedy that works first, then the cause in general words.
    expect(alerts[0].lines[0]).toMatch(/An older file in today's backup could not be checked or replaced/);
    expect(text).toMatch(/Move or trash today's backup folder in the vault by hand/);
    expect(text).toMatch(/press Back up now \(or wait for the next run\)/);
    expect(text).not.toMatch(/Content manager/i); // a Contributor can already update in place; the stale-part code never trashes
    expect(text).not.toMatch(/unexpected problem/i);
    for (const leak of ["tasks.part-0001", "1AbCdEfGh", "SECRET-STALE-DETAIL", "tables/"]) expect(JSON.stringify(alerts)).not.toContain(leak);
  });

  it("says the same fixed thing whatever the error's own message says (its wording belongs to backup-run.ts)", async () => {
    for (const message of ["", "a progress record could not be locked", "tables/tasks.part-0001.json.gz id=1AbC two copies", "SECRET-ANY-WORDS"]) {
      const { deps, alerts } = rig();
      const error = new StaleTablePartError();
      error.message = message;
      m.runBackupTick.mockRejectedValue(error);
      await expect(advanceBackup({ chain: 0, verify: false }, deps)).rejects.toBe(error);
      expect(alerts).toHaveLength(1);
      expect(alerts[0].lines).toHaveLength(2);
      if (message) expect(JSON.stringify(alerts)).not.toContain(message);
    }
  });

  it("alerts when the lease itself cannot be read (Drive is down), and writes nothing else", async () => {
    const { deps, first, alerts } = rig();
    first.failNth("ensureFolder", 1, new Error("Drive down"));
    await expect(advanceBackup({ chain: 0, verify: false }, deps)).rejects.toThrow("Drive down");
    expect(alerts).toHaveLength(1);
    expect(m.runBackupTick).not.toHaveBeenCalled();
  });

  it("still throws the original error when the alert function itself fails", async () => {
    const { deps } = rig();
    const error = new Error("tick failed");
    m.runBackupTick.mockRejectedValue(error);
    await expect(advanceBackup({ chain: 0, verify: false }, { ...deps, alert: async () => Promise.reject(new Error("slack down")) })).rejects.toBe(error);
  });
});

describe("advanceBackup: the result", () => {
  it("reports counts and states, never file names, reasons or error text", async () => {
    const { deps } = rig({ mirror: true });
    m.runBackupTick.mockResolvedValue(
      tickResult({ status: "partial", uploaded: 7, remaining: 0, skipped: [{ pathname: "clients/secret-contract.pdf", reason: "RAW-SKIP-REASON" }] })
    );
    const result = asResult(await advanceBackup({ chain: 0, verify: false }, deps));
    expect(result).toMatchObject({ runId: RUN, status: "partial", encrypted: true, uploaded: 7, remaining: 0, skippedFiles: 1, tidyDeferred: false });
    const text = JSON.stringify(result);
    expect(text).not.toContain("secret-contract");
    expect(text).not.toContain("RAW-SKIP-REASON");
    expect(text).not.toContain(MASTER_KEY_B64);
  });
});

describe("advanceBackup: the lease around the whole step", () => {
  it("is released after an in-progress result too", async () => {
    const { deps, first } = rig();
    m.runBackupTick.mockResolvedValue(tickResult({ status: "in-progress", remaining: 4 }));
    await advanceBackup({ chain: 0, verify: false }, deps);
    expect(m.calls.at(-1)).toBe("lock:release");
    expect((await readLock(first, RUN))?.releasedAt).toBe(NOW.getTime());
  });

  it("a lease that could not be released holds the next link off with tick-in-progress (accepted rare stall until the 09:30 pass)", async () => {
    const { deps, first } = rig();
    m.runBackupTick.mockImplementation(async () => {
      first.failNth("upload", 1, new Error("Drive went away while releasing"));
      return tickResult({ status: "in-progress", remaining: 4 });
    });
    expect(asResult(await advanceBackup({ chain: 0, verify: false }, deps)).status).toBe("in-progress");
    expect(await advanceBackup({ chain: 1, verify: false, runId: RUN }, deps)).toEqual({ skipped: "tick-in-progress" });
  });

  it("does not release a lease that a later tick has taken over", async () => {
    const { deps, first } = rig();
    m.runBackupTick.mockImplementation(async () => {
      await seedLock(first, RUN, { startedAt: NOW.getTime(), holder: "later" });
      return tickResult({ status: "in-progress", remaining: 4 });
    });
    await advanceBackup({ chain: 0, verify: false }, deps);
    expect(m.calls).not.toContain("lock:release");
    expect(await readLock(first, RUN)).toEqual({ startedAt: NOW.getTime(), holder: "later" });
  });

  it("backs off, running nothing, when another tick wrote its lease right after ours", async () => {
    const { deps, first, clock } = rig();
    const base = deps.primary as DriveStore;
    deps.primary = new Proxy(base, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target) as (...args: unknown[]) => Promise<unknown>;
        if (prop !== "upload") return typeof value === "function" ? value.bind(target) : value;
        return async (...args: unknown[]) => {
          const entry = await value.apply(target, args);
          if (args[1] === LOCK_FILE) await first.upload(args[0] as string, LOCK_FILE, Buffer.from(JSON.stringify({ startedAt: clock.t, holder: "rival" })));
          return entry;
        };
      },
    });
    expect(await advanceBackup({ chain: 0, verify: false }, deps)).toEqual({ skipped: "tick-in-progress" });
    expect(m.runBackupTick).not.toHaveBeenCalled();
    expect(m.calls).toEqual(["lock:acquire"]);
    expect(await readLock(first, RUN)).toEqual({ startedAt: clock.t, holder: "rival" });
  });
});

describe("advanceBackup: the app's own stale-backup alert (09:xx fresh start, before the backup)", () => {
  const DAY_MS = 24 * 60 * 60 * 1000;
  const dayId = (n: number) => dateKey(new Date(NOW.getTime() - n * DAY_MS));

  /** A rig whose alerts are also recorded in the call log, so their place before the tick shows. */
  function loggedAlertRig() {
    const r = rig();
    r.deps.alert = async (message) => {
      m.calls.push(`alert:${message.title}`);
      r.alerts.push(message);
    };
    return r;
  }

  it("alerts when the newest complete backup is 2 or more days old, before the backup starts", async () => {
    const { deps, first, alerts } = loggedAlertRig();
    await seedRun(first, dayId(2));
    await advanceBackup({ chain: 0, verify: true }, deps);
    expect(alerts).toHaveLength(1);
    expect(alerts[0].lines.join(" ")).toContain("2 days");
    expect(alerts[0].lines.join(" ")).toContain(dayId(2));
    expect(m.calls.indexOf("alert:" + alerts[0].title)).toBeLessThan(m.calls.indexOf("tick"));
    expect(m.calls.indexOf("alert:" + alerts[0].title)).toBeGreaterThan(m.calls.indexOf("checkWritable"));
    expect(m.runBackupTick).toHaveBeenCalledTimes(1);
  });

  it("uses the health check's own reasons once the backup is failing (3 or more days old, or none complete)", async () => {
    const reasons = ["No complete backup in the last 2 days. The newest complete backup is from X, 4 days ago."];
    for (const seed of [4, "unfinished"] as const) {
      m.assessHealth.mockReset();
      m.assessHealth.mockReturnValueOnce({ status: "failing", lastCompleteRunId: null, reasons }).mockReturnValue(okHealth);
      const { deps, first, alerts } = loggedAlertRig();
      if (seed === "unfinished") {
        const daily = await first.ensureFolder(first.rootId, "daily");
        await first.upload(await first.ensureFolder(daily, dayId(1)), "db-index.json", Buffer.from("{}")); // a run folder with no manifest
      } else {
        await seedRun(first, dayId(seed));
      }
      await advanceBackup({ chain: 0, verify: true }, deps);
      expect(alerts[0].lines).toEqual(reasons);
      expect(m.calls.indexOf("alert:" + alerts[0].title)).toBeLessThan(m.calls.indexOf("tick")); // before the backup, not after it
      const precheck = m.assessHealth.mock.calls[0];
      expect(precheck).toHaveLength(2); // the runs and the time, no extra facts (the health step after the tick passes a third)
      expect(Array.isArray(precheck[0])).toBe(true);
      expect(precheck[1]).toEqual(NOW);
    }
  });

  it("stays quiet for a backup that is 0 or 1 day old, and for a vault with no earlier run (just set up)", async () => {
    for (const age of [0, 1]) {
      const { deps, first, alerts } = rig();
      await seedRun(first, dayId(age));
      await advanceBackup({ chain: 0, verify: true }, deps);
      expect(alerts).toEqual([]);
    }
    const empty = rig();
    await advanceBackup({ chain: 0, verify: true }, empty.deps);
    expect(empty.alerts).toEqual([]);
  });

  it("only runs on a fresh start of the 09:xx pass (chain 0 and verify)", async () => {
    for (const options of [
      { chain: 0, verify: false },
      { chain: 1, verify: true, runId: RUN },
      { chain: 2, verify: false, runId: RUN },
    ]) {
      const { deps, first, alerts } = rig();
      await seedRun(first, dayId(5));
      await advanceBackup(options, deps);
      expect(alerts.filter((a) => /falling behind/i.test(a.title))).toEqual([]);
    }
  });

  it("never fails or delays the backup when the listing fails", async () => {
    const { deps, first, alerts } = rig();
    await seedRun(first, dayId(5));
    const base = deps.primary as DriveStore;
    let thrown = false;
    deps.primary = new Proxy(base, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target) as (...args: unknown[]) => Promise<unknown>;
        if (typeof value !== "function") return value;
        if (prop === "list") {
          return async (...args: unknown[]) => {
            if (args[0] === first.rootId && !thrown) {
              thrown = true;
              throw new Error("SECRET-LIST-FAILURE");
            }
            return value.apply(target, args);
          };
        }
        return value.bind(target);
      },
    });
    const result = asResult(await advanceBackup({ chain: 0, verify: true }, deps));
    expect(result.status).toBe("complete");
    expect(m.runBackupTick).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(alerts)).not.toContain("SECRET-LIST-FAILURE");
    expect(alerts.filter((a) => /falling behind/i.test(a.title))).toEqual([]);
  });

  it("gives up after a couple of seconds when the listing hangs, and the backup goes ahead", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { deps, first } = rig();
      await seedRun(first, dayId(5));
      const base = deps.primary as DriveStore;
      let hung = false;
      deps.primary = new Proxy(base, {
        get(target, prop) {
          const value = Reflect.get(target, prop, target) as (...args: unknown[]) => Promise<unknown>;
          if (typeof value !== "function") return value;
          if (prop === "list") {
            return (...args: unknown[]) => {
              if (args[0] === first.rootId && !hung) {
                hung = true;
                return new Promise(() => {}); // never answers
              }
              return value.apply(target, args);
            };
          }
          return value.bind(target);
        },
      });
      const pending = advanceBackup({ chain: 0, verify: true }, deps);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(m.runBackupTick).not.toHaveBeenCalled(); // still waiting, but only briefly
      await vi.advanceTimersByTimeAsync(1_000);
      expect(asResult(await pending).status).toBe("complete");
      expect(m.runBackupTick).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("advanceBackup: Drive not configured in production", () => {
  it("alerts once, with fixed text and no setting values, when this is the production deployment", async () => {
    const { deps, alerts } = rig();
    const result = await advanceBackup(
      { chain: 0, verify: false },
      { ...deps, primary: null, env: { VERCEL_ENV: "production", GOOGLE_DRIVE_BACKUP_FOLDER_ID: "", BACKUP_ENCRYPTION_KEY: MASTER_KEY_B64 } }
    );
    expect(result).toEqual({ skipped: "drive-not-configured" });
    expect(alerts).toHaveLength(1);
    expect(alerts[0].lines.join(" ")).toContain("GOOGLE_DRIVE_");
    expect(JSON.stringify(alerts)).not.toContain(MASTER_KEY_B64);
    expect(m.runBackupTick).not.toHaveBeenCalled();
  });

  it("stays quiet on previews, in development and when the environment is not named", async () => {
    for (const VERCEL_ENV of ["preview", "development", "", undefined]) {
      const { deps, alerts } = rig();
      await advanceBackup({ chain: 0, verify: false }, { ...deps, primary: null, env: { VERCEL_ENV } });
      expect(alerts).toEqual([]);
    }
  });
});

describe("advanceBackup: the lease settle delay", () => {
  it("costs exactly one settle delay for a quiet lease, and none when the lease is held", async () => {
    const quiet = rig();
    await advanceBackup({ chain: 0, verify: false }, quiet.deps);
    expect(quiet.sleeps).toEqual([LEASE_SETTLE_MS]);

    const busy = rig();
    await seedLock(busy.first, RUN, { startedAt: busy.clock.t - 1_000, holder: "other" });
    expect(await advanceBackup({ chain: 0, verify: false }, busy.deps)).toEqual({ skipped: "tick-in-progress" });
    expect(busy.sleeps).toEqual([]);
  });

  it("counts toward the minute: the tidy-up is put off when the settle plus the tick pass 20 seconds", async () => {
    for (const [tickMs, deferred] of [[20_000 - LEASE_SETTLE_MS, false], [20_000 - LEASE_SETTLE_MS + 1, true]] as const) {
      const { deps, clock } = rig();
      deps.sleep = async (ms) => {
        clock.t += ms; // the settle really passes
      };
      m.runBackupTick.mockImplementation(async (_d: unknown, opts: { runId: string }) => {
        clock.t += tickMs;
        return tickResult({ runId: opts.runId });
      });
      expect(asResult(await advanceBackup({ chain: 0, verify: false }, deps)).tidyDeferred).toBe(deferred);
    }
  });

  it("backs off, running nothing, when a rival's write lands while it waits", async () => {
    const { deps, first, clock } = rig();
    deps.sleep = async () => {
      await seedLock(first, RUN, { startedAt: clock.t, holder: "rival" });
    };
    expect(await advanceBackup({ chain: 0, verify: false }, deps)).toEqual({ skipped: "tick-in-progress" });
    expect(m.runBackupTick).not.toHaveBeenCalled();
    expect(m.calls).toEqual(["lock:acquire"]); // our claim only: nothing was reset over the rival's lock
  });
});

describe("advanceBackup: the first tick of a new day", () => {
  it("proceeds when Drive's listing lags behind the creation of the lock in the new run folder", async () => {
    const { deps, alerts } = rig();
    const base = deps.primary as DriveStore;
    let lagFolder: string | null = null;
    deps.primary = new Proxy(base, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target) as (...args: unknown[]) => Promise<unknown>;
        if (typeof value !== "function") return value;
        if (prop === "upload") {
          return async (...args: unknown[]) => {
            const entry = await value.apply(target, args);
            if (args[1] === LOCK_FILE && lagFolder === null) lagFolder = args[0] as string;
            return entry;
          };
        }
        if (prop === "list") {
          return async (...args: unknown[]) => {
            // The first listing of the run folder after the lock was created still shows it empty.
            if (lagFolder !== null && args[0] === lagFolder) {
              lagFolder = "";
              return [];
            }
            return value.apply(target, args);
          };
        }
        return value.bind(target);
      },
    });

    const result = await advanceBackup({ chain: 0, verify: false }, deps);

    expect(result).not.toEqual({ skipped: "tick-in-progress" });
    expect(asResult(result).status).toBe("complete");
    expect(m.runBackupTick).toHaveBeenCalledTimes(1);
    expect(alerts).toEqual([]);
  });
});

describe("advanceBackup: deferring the tidy-up when the minute is spent", () => {
  /** A tick that takes `ms` and finishes the run. */
  function slowTick(clock: { t: number }, ms: number, over: Partial<TickResult> = {}): void {
    m.runBackupTick.mockImplementation(async (_d: unknown, opts: { runId: string }) => {
      m.calls.push("tick");
      clock.t += ms;
      return tickResult({ runId: opts.runId, ...over });
    });
  }
  const count = (name: string) => m.calls.filter((c) => c === name).length;

  it("tidies inline when the tick finished within 20 seconds", async () => {
    const { deps, clock } = rig({ mirror: true });
    slowTick(clock, 20_000);
    const result = asResult(await advanceBackup({ chain: 0, verify: false }, deps));
    expect(result.tidyDeferred).toBe(false);
    expect(m.calls).toEqual(expect.arrayContaining(["promote:first", "retention:first", "mirror", "health"]));
  });

  it("defers the whole tidy-up, and says so, when the tick finished after more than 20 seconds", async () => {
    const { deps, clock, alerts } = rig({ mirror: true });
    slowTick(clock, 20_001);
    const result = asResult(await advanceBackup({ chain: 0, verify: true }, deps));
    expect(result).toMatchObject({ status: "complete", retention: null, mirror: null, health: null, tidyDeferred: true });
    expect(m.calls).toEqual(["lock:acquire", "checkWritable", "tick", "lock:release"]);
    expect(alerts).toEqual([]);
  });

  it("defers a partial run in the same way", async () => {
    const { deps, clock } = rig();
    slowTick(clock, 30_000, { status: "partial", skipped: [{ pathname: "a.pdf", reason: "too big" }] });
    expect(asResult(await advanceBackup({ chain: 0, verify: false }, deps))).toMatchObject({ status: "partial", tidyDeferred: true });
  });

  it("never defers an unfinished tick (there is no tidy-up to defer)", async () => {
    const { deps, clock } = rig();
    slowTick(clock, 44_000, { status: "in-progress", remaining: 9 });
    expect(asResult(await advanceBackup({ chain: 0, verify: false }, deps)).tidyDeferred).toBe(false);
  });

  it("the tidy link then does the whole tidy-up, and across the two links it runs exactly once", async () => {
    const first = rig({ mirror: true });
    slowTick(first.clock, 25_000);
    await advanceBackup({ chain: 0, verify: false }, first.deps);

    // The next link finds the run already finished: its tick uploads nothing.
    m.runBackupTick.mockResolvedValue(tickResult({ uploaded: 0 }));
    const result = asResult(await advanceBackup({ chain: 1, verify: false, runId: RUN, tidy: true }, first.deps));

    expect(result.tidyDeferred).toBe(false);
    for (const step of ["promote:first", "retention:first", "mirror", "promote:second", "retention:second", "health"]) expect(count(step)).toBe(1);
    expect(result).toMatchObject({ retention: { trashedDaily: 0 }, mirror: { status: "complete" }, health: { status: "ok" } });
  });

  it("without the tidy flag, a later link that only finds the run finished still does not tidy (the flag is what asks for it)", async () => {
    const { deps } = rig();
    m.runBackupTick.mockResolvedValue(tickResult({ uploaded: 0 }));
    await advanceBackup({ chain: 1, verify: false, runId: RUN }, deps);
    expect(m.calls).not.toContain("promote:first");
    expect(m.calls).not.toContain("health");
  });

  it("a tidy link carries out the 09:30 read-back when it is asked to", async () => {
    const { deps, first } = rig();
    await seedRun(first, RUN);
    m.runBackupTick.mockResolvedValue(tickResult({ uploaded: 0 }));
    await advanceBackup({ chain: 1, verify: true, runId: RUN, tidy: true }, deps);
    expect(m.verifyRun).toHaveBeenCalledTimes(1);
  });

  it("a tidy link never repeats the backup's uploads (the real tick finds the finished manifest and stops)", async () => {
    const actual = await vi.importActual<typeof import("@/lib/drive/backup-run")>("@/lib/drive/backup-run");
    m.runBackupTick.mockImplementation((...args: Parameters<typeof actual.runBackupTick>) => actual.runBackupTick(...args));
    const { deps } = rig();
    deps.snapshot = async () => fakeSnapshot(defaultTables());

    const firstLink = asResult(await advanceBackup({ chain: 0, verify: false }, deps));
    expect(firstLink.status).toBe("complete");
    expect(firstLink.uploaded).toBeGreaterThan(0);

    m.calls.length = 0;
    const tidyLink = asResult(await advanceBackup({ chain: 1, verify: false, runId: RUN, tidy: true }, deps));
    expect(tidyLink).toMatchObject({ status: "complete", uploaded: 0, tidyDeferred: false });
    expect(m.calls.filter((c) => c.startsWith("upload:"))).toEqual([]);
    expect(m.calls).toEqual(expect.arrayContaining(["promote:first", "retention:first", "health"]));
  });

  it("skips the second vault's tidy-up and the health check, and defers them, when under 8 seconds remain after the mirror", async () => {
    const { deps, clock } = rig({ mirror: true });
    m.mirrorTick.mockImplementation(async () => {
      m.calls.push("mirror");
      clock.t += 48_000;
      return { runId: RUN, status: "complete", copied: 9, remaining: 0 };
    });
    const result = asResult(await advanceBackup({ chain: 0, verify: false }, deps));
    expect(result).toMatchObject({ mirror: { status: "complete" }, health: null, tidyDeferred: true });
    expect(m.calls).toContain("mirror");
    expect(m.calls).not.toContain("promote:second");
    expect(m.calls).not.toContain("retention:second");
    expect(m.calls).not.toContain("health");
    expect(m.calls.at(-1)).toBe("lock:release");
  });

  it("defers only the health check when the second vault's tidy-up used the time", async () => {
    const { deps, clock } = rig({ mirror: true });
    m.mirrorTick.mockImplementation(async () => {
      m.calls.push("mirror");
      clock.t += 44_000;
      return { runId: RUN, status: "complete", copied: 9, remaining: 0 };
    });
    m.applyRetention.mockImplementation(async (store: DriveStore) => {
      m.calls.push(`retention:${nameOf.get(store)}`);
      if (nameOf.get(store) === "second") clock.t += 4_000;
      return quietRetention;
    });
    const result = asResult(await advanceBackup({ chain: 0, verify: false }, deps));
    expect(result).toMatchObject({ health: null, tidyDeferred: true });
    expect(m.calls).toContain("promote:second");
    expect(m.calls).toContain("retention:second");
    expect(m.calls).not.toContain("health");
  });

  it("does NOT ask for a tidy link for a health check put off while the second vault is still in progress (a plain link follows anyway)", async () => {
    const { deps, clock } = rig({ mirror: true });
    m.mirrorTick.mockImplementation(async () => {
      m.calls.push("mirror");
      clock.t += 48_000;
      return { runId: RUN, status: "in-progress", copied: 9, remaining: 5 };
    });
    const result = asResult(await advanceBackup({ chain: 0, verify: false }, deps));
    expect(result).toMatchObject({ mirror: { status: "in-progress" }, health: null, tidyDeferred: false });
    expect(m.calls).not.toContain("health");
    expect(m.calls).not.toContain("promote:second");
  });

  it("asks for a tidy link for a health check put off after the second vault finished (it will run there)", async () => {
    const { deps, clock } = rig({ mirror: true });
    m.mirrorTick.mockImplementation(async () => {
      m.calls.push("mirror");
      clock.t += 44_000;
      return { runId: RUN, status: "complete", copied: 9, remaining: 0 };
    });
    m.applyRetention.mockImplementation(async (store: DriveStore) => {
      m.calls.push(`retention:${nameOf.get(store)}`);
      if (nameOf.get(store) === "second") clock.t += 4_000;
      return quietRetention;
    });
    const first = asResult(await advanceBackup({ chain: 0, verify: false }, deps));
    expect(first).toMatchObject({ health: null, tidyDeferred: true });

    // The tidy link: the second vault has nothing left to copy, the run is finished, health runs.
    m.calls.length = 0;
    m.runBackupTick.mockResolvedValue(tickResult({ uploaded: 0 }));
    m.mirrorTick.mockResolvedValue({ runId: null, status: "nothing-to-do", copied: 0, remaining: 0 });
    const tidyLink = asResult(await advanceBackup({ chain: 1, verify: false, runId: RUN, tidy: true }, deps));
    expect(tidyLink).toMatchObject({ health: { status: "ok" }, tidyDeferred: false });
    expect(m.calls.filter((c) => c === "health")).toHaveLength(1);
  });

  it("does not defer when exactly 8 seconds remain", async () => {
    const { deps, clock } = rig({ mirror: true });
    m.mirrorTick.mockImplementation(async () => {
      m.calls.push("mirror");
      clock.t += 47_000;
      return { runId: RUN, status: "complete", copied: 9, remaining: 0 };
    });
    const result = asResult(await advanceBackup({ chain: 0, verify: false }, deps));
    expect(result.tidyDeferred).toBe(false);
    expect(m.calls).toContain("retention:second");
    expect(m.calls).toContain("health");
  });
});

describe("advanceBackup: a vault that cannot be listed after a finished backup", () => {
  it("alerts once and carries on instead of failing: no read-back and no health check, the mirror still runs", async () => {
    const { deps, first, alerts } = rig({ mirror: true });
    m.applyRetention.mockImplementation(async (store: DriveStore) => {
      m.calls.push(`retention:${nameOf.get(store)}`);
      if (nameOf.get(store) === "first") first.failNth("list", 1, new Error("SECRET-LIST-FAILURE-TEXT"));
      return quietRetention;
    });
    const result = asResult(await advanceBackup({ chain: 0, verify: true }, deps));
    expect(result).toMatchObject({ status: "complete", health: null, tidyDeferred: false });
    expect(alerts).toHaveLength(1);
    expect(JSON.stringify(alerts)).not.toContain("SECRET-LIST-FAILURE-TEXT");
    expect(m.verifyRun).not.toHaveBeenCalled();
    expect(m.assessHealth).not.toHaveBeenCalled();
    expect(m.calls).toContain("mirror");
    expect(m.calls.at(-1)).toBe("lock:release");
  });
});

describe("advanceBackup: how far back it looks for a verified.json", () => {
  const DAY_MS = 24 * 60 * 60 * 1000;
  const dayId = (n: number) => dateKey(new Date(NOW.getTime() - n * DAY_MS));

  async function seedDays(first: MemoryDriveStore, verifiedOnDay: number): Promise<void> {
    for (let n = 0; n < 10; n++) {
      await seedRun(first, dayId(n), n === verifiedOnDay ? { "verified.json": JSON.stringify({ verifiedAt: "2026-11-30T09:31:00.000Z" }) } : {});
    }
  }

  it("finds one in the 8th newest complete run, and not in the 9th", async () => {
    const found = rig();
    await seedDays(found.first, 7);
    await advanceBackup({ chain: 0, verify: false }, found.deps);
    expect(m.assessHealth.mock.calls[0][2].lastVerifiedAt).toBe("2026-11-30T09:31:00.000Z");

    m.assessHealth.mockClear();
    const missed = rig();
    await seedDays(missed.first, 8);
    await advanceBackup({ chain: 0, verify: false }, missed.deps);
    expect(m.assessHealth.mock.calls[0][2].lastVerifiedAt).toBeNull();
  });

  it("matches the health check's own window of 8 days (exactly 8 days is fine, older is stale)", async () => {
    const actual = await vi.importActual<typeof import("@/lib/drive/health")>("@/lib/drive/health");
    const runs = [{ runId: RUN, folderId: "f", kind: "daily" as const, complete: true, manifest: makeManifest({ runId: RUN }), ageDays: 0 }];
    const stale = (checkedAt: number) =>
      actual.assessHealth(runs, NOW, { lastVerifiedAt: new Date(checkedAt).toISOString() }).reasons.some((r) => /not been checked/.test(r));
    expect(stale(NOW.getTime() - 8 * DAY_MS)).toBe(false);
    expect(stale(NOW.getTime() - 8 * DAY_MS - 1)).toBe(true);
  });
});
