import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { BLOBS_FOLDER, DAILY_FOLDER, MANIFEST_FILE, MONTHLY_FOLDER, POOL_REFS_FILE, dateKey } from "@/lib/drive/format";
import { MemoryDriveStore } from "@/lib/drive/memory-store";
import { listRuns } from "@/lib/drive/runs";
import {
  KEEP_DAILY,
  KEEP_MONTHLY,
  MAX_TRASH_DAILY,
  MAX_TRASH_MONTHLY,
  MAX_TRASH_POOL,
  NEWEST_DAILY_FLOOR,
  POOL_GRACE_DAYS,
  UNFINISHED_GRACE_DAYS,
  applyRetention,
  planRetention,
  promoteMonthly,
} from "@/lib/drive/retention";

import { makeManifest } from "./fixtures";

const NOW = new Date("2026-12-03T15:30:00Z");
const DAY_MS = 24 * 60 * 60 * 1000;

/** The run id of the day `n` days before NOW. */
function dayId(n: number): string {
  return dateKey(new Date(NOW.getTime() - n * DAY_MS));
}

describe("the retention constants", () => {
  it("are the agreed limits", () => {
    expect({
      KEEP_DAILY,
      KEEP_MONTHLY,
      NEWEST_DAILY_FLOOR,
      UNFINISHED_GRACE_DAYS,
      MAX_TRASH_DAILY,
      MAX_TRASH_MONTHLY,
      MAX_TRASH_POOL,
      POOL_GRACE_DAYS,
    }).toEqual({
      KEEP_DAILY: 30,
      KEEP_MONTHLY: 12,
      NEWEST_DAILY_FLOOR: 7,
      UNFINISHED_GRACE_DAYS: 3,
      MAX_TRASH_DAILY: 2,
      MAX_TRASH_MONTHLY: 1,
      MAX_TRASH_POOL: 200,
      POOL_GRACE_DAYS: 3,
    });
  });
});

describe("planRetention", () => {
  const complete = (n: number) => ({ id: dayId(n), complete: true, ageDays: n });
  const unfinished = (n: number) => ({ id: dayId(n), complete: false, ageDays: n });
  /** `count` complete runs, today first. */
  const completeRuns = (count: number) => Array.from({ length: count }, (_, i) => complete(i));
  /** `count` months, newest first, starting at 2026-12. */
  const months = (count: number) =>
    Array.from({ length: count }, (_, i) => {
      const d = new Date(Date.UTC(2026, 11 - i, 1));
      return d.toISOString().slice(0, 7);
    });

  it("keeps the newest 30 complete daily runs and deletes the one beyond them", () => {
    const plan = planRetention({ nowMs: NOW.getTime(), daily: completeRuns(31), monthly: [] });
    expect(plan.deleteDaily).toEqual([dayId(30)]);
    expect(plan.deleteMonthly).toEqual([]);
  });

  it("deletes nothing when there are 30 or fewer complete daily runs", () => {
    expect(planRetention({ nowMs: NOW.getTime(), daily: completeRuns(30), monthly: [] }).deleteDaily).toEqual([]);
    expect(planRetention({ nowMs: NOW.getTime(), daily: [], monthly: [] })).toEqual({ deleteDaily: [], deleteMonthly: [], futureRuns: [] });
  });

  it("deletes the oldest first, however the input is ordered", () => {
    const shuffled = completeRuns(33).sort((a, b) => ((a.ageDays * 7) % 11) - ((b.ageDays * 7) % 11) || a.ageDays - b.ageDays);
    expect(shuffled.map((r) => r.ageDays)).not.toEqual(completeRuns(33).map((r) => r.ageDays));
    const plan = planRetention({ nowMs: NOW.getTime(), daily: shuffled, monthly: [] });
    expect(plan.deleteDaily).toEqual([dayId(30), dayId(31), dayId(32)]);
  });

  it("keeps the newest 12 monthly copies and deletes the one beyond them", () => {
    const plan = planRetention({ nowMs: NOW.getTime(), daily: [], monthly: months(13) });
    expect(plan.deleteMonthly).toEqual([months(13)[12]]);
    expect(planRetention({ nowMs: NOW.getTime(), daily: [], monthly: months(12) }).deleteMonthly).toEqual([]);
  });

  it("honours a smaller keepMonthly and a larger keepDaily", () => {
    expect(planRetention({ nowMs: NOW.getTime(), daily: [], monthly: months(5), keepMonthly: 3 }).deleteMonthly).toEqual([months(5)[3], months(5)[4]]);
    expect(planRetention({ nowMs: NOW.getTime(), daily: completeRuns(40), monthly: [], keepDaily: 35 }).deleteDaily).toEqual([
      dayId(35),
      dayId(36),
      dayId(37),
      dayId(38),
      dayId(39),
    ]);
  });

  it("ignores names that are not YYYY-MM-DD or YYYY-MM: they never appear and never count", () => {
    const junk = ["tmp", "latest", "2026-12-3", "2026-02-30", "2026-12-03-copy", "2026-12", ""];
    const daily = [...completeRuns(30), ...junk.map((id) => ({ id, complete: true, ageDays: 99 })), ...junk.map((id) => ({ id: `x${id}`, complete: false, ageDays: 99 }))];
    const monthlyJunk = ["latest", "2026-13", "2026-00", "2026-12-03", "2026-1", ""];
    const plan = planRetention({ nowMs: NOW.getTime(), daily, monthly: [...months(12), ...monthlyJunk] });
    // 30 real runs and 12 real months: if junk counted, something real would be deleted.
    expect(plan).toEqual({ deleteDaily: [], deleteMonthly: [], futureRuns: [] });

    const withExtra = planRetention({ nowMs: NOW.getTime(), daily: [...completeRuns(31), ...daily.slice(30)], monthly: [...months(13), ...monthlyJunk] });
    expect(withExtra.deleteDaily).toEqual([dayId(30)]);
    expect(withExtra.deleteMonthly).toEqual([months(13)[12]]);
  });

  it("keeps an unfinished run up to 3 days old and does not count it toward the 30", () => {
    // Today's unfinished run is the newest id. If it counted, the oldest complete run would go.
    const plan = planRetention({ nowMs: NOW.getTime(), daily: [unfinished(0), ...Array.from({ length: 30 }, (_, i) => complete(i + 1))], monthly: [] });
    expect(plan.deleteDaily).toEqual([]);

    expect(planRetention({ nowMs: NOW.getTime(), daily: [unfinished(UNFINISHED_GRACE_DAYS)], monthly: [] }).deleteDaily).toEqual([]);
    expect(planRetention({ nowMs: NOW.getTime(), daily: [unfinished(1), unfinished(2)], monthly: [] }).deleteDaily).toEqual([]);
  });

  it("deletes an unfinished run older than 3 days", () => {
    const plan = planRetention({ nowMs: NOW.getTime(), daily: [unfinished(UNFINISHED_GRACE_DAYS + 1), unfinished(40), complete(0)], monthly: [] });
    expect(plan.deleteDaily.sort()).toEqual([dayId(4), dayId(40)].sort());
  });

  it("never deletes the newest complete run, even with keepDaily 0", () => {
    const plan = planRetention({ nowMs: NOW.getTime(), daily: [complete(1)], monthly: [], keepDaily: 0 });
    expect(plan.deleteDaily).toEqual([]);
    // Even when it is the only complete run and old.
    expect(planRetention({ nowMs: NOW.getTime(), daily: [complete(400), unfinished(0)], monthly: [], keepDaily: 0 }).deleteDaily).toEqual([]);
  });

  it("never deletes the newest 7 complete daily runs, whatever keepDaily says", () => {
    const plan0 = planRetention({ nowMs: NOW.getTime(), daily: completeRuns(10), monthly: [], keepDaily: 0 });
    expect(plan0.deleteDaily).toEqual([dayId(7), dayId(8), dayId(9)]);

    expect(planRetention({ nowMs: NOW.getTime(), daily: completeRuns(10), monthly: [], keepDaily: 3 }).deleteDaily).toEqual([dayId(7), dayId(8), dayId(9)]);
    expect(planRetention({ nowMs: NOW.getTime(), daily: completeRuns(7), monthly: [], keepDaily: 0 }).deleteDaily).toEqual([]);
    expect(planRetention({ nowMs: NOW.getTime(), daily: completeRuns(10), monthly: [], keepDaily: 8 }).deleteDaily).toEqual([dayId(8), dayId(9)]);
  });

  it("falls back to the default instead of deleting everything when keepDaily or keepMonthly is not a number", () => {
    expect(planRetention({ nowMs: NOW.getTime(), daily: completeRuns(31), monthly: [], keepDaily: Number.NaN }).deleteDaily).toEqual([dayId(30)]);
    expect(planRetention({ nowMs: NOW.getTime(), daily: [], monthly: months(13), keepMonthly: Number.NaN }).deleteMonthly).toEqual([months(13)[12]]);
  });

  it("keeps both sides of a month boundary", () => {
    const plan = planRetention({ nowMs: NOW.getTime(), daily: [{ id: "2026-01-31", complete: true, ageDays: 1 }, { id: "2026-02-01", complete: true, ageDays: 0 }], monthly: ["2026-01", "2026-02"] });
    expect(plan).toEqual({ deleteDaily: [], deleteMonthly: [], futureRuns: [] });
  });

  it("treats a run id listed twice as complete if either copy is complete, and lists it once", () => {
    const daily = [...completeRuns(1).slice(0, 1), { id: dayId(10), complete: false, ageDays: 10 }, { id: dayId(10), complete: true, ageDays: 10 }];
    expect(planRetention({ nowMs: NOW.getTime(), daily, monthly: [] }).deleteDaily).toEqual([]);
    expect(planRetention({ nowMs: NOW.getTime(), daily: [{ id: dayId(50), complete: false, ageDays: 50 }, { id: dayId(50), complete: false, ageDays: 50 }], monthly: [] }).deleteDaily).toEqual([dayId(50)]);
  });
});

/** A store with a handful of helpers to build vault contents. */
type Vault = {
  store: MemoryDriveStore;
  /** Creates daily/<id> or monthly/<id>. `refs`: a list, "missing" (no file) or a raw string. `complete` false leaves out manifest.json. */
  addRun(
    kind: "daily" | "monthly",
    id: string,
    opts?: {
      complete?: boolean;
      refs?: string[] | "missing" | string;
      /** Writes this text as manifest.json instead of a valid manifest (the run then reads as not complete). */
      rawManifest?: string;
    }
  ): Promise<string>;
  /** Uploads a pool file as if it was written `ageDays` days before NOW. */
  addPool(store: "main" | "assets", name: string, ageDays: number): Promise<string>;
};

function makeVault(storeOpts: { canTrash?: boolean } = {}): Vault {
  const store = new MemoryDriveStore(storeOpts);
  return {
    store,
    async addRun(kind, id, opts = {}) {
      const kindFolder = await store.ensureFolder(store.rootId, kind === "daily" ? DAILY_FOLDER : MONTHLY_FOLDER);
      const folder = await store.ensureFolder(kindFolder, id);
      await store.upload(folder, "db-index.json", Buffer.from("{}"));
      await store.upload(folder, "blobs-index.json.gz", Buffer.from("ENCRYPTED-JUNK-NOT-FOR-THE-APP"));
      const refs = opts.refs ?? [];
      if (refs !== "missing") {
        await store.upload(folder, POOL_REFS_FILE, Buffer.from(typeof refs === "string" ? refs : JSON.stringify(refs)));
      }
      if (opts.rawManifest !== undefined) {
        await store.upload(folder, MANIFEST_FILE, Buffer.from(opts.rawManifest));
      } else if (opts.complete !== false) {
        const runId = kind === "daily" ? id : `${id}-01`;
        await store.upload(folder, MANIFEST_FILE, Buffer.from(JSON.stringify(makeManifest({ runId }))));
      }
      return folder;
    },
    async addPool(poolStore, name, ageDays) {
      const blobs = await store.ensureFolder(store.rootId, BLOBS_FOLDER);
      const folder = await store.ensureFolder(blobs, poolStore);
      vi.setSystemTime(new Date(NOW.getTime() - ageDays * DAY_MS));
      try {
        return (await store.upload(folder, name, Buffer.from(`pool bytes of ${name}`))).id;
      } finally {
        vi.setSystemTime(NOW);
      }
    },
  };
}

/** The live files of the vault by path. */
function livePaths(store: MemoryDriveStore): string[] {
  return store.files().map((f) => f.path);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("applyRetention: permission", () => {
  it("does nothing, and says why, when the store cannot trash", async () => {
    const { store, addRun, addPool } = makeVault({ canTrash: false });
    for (let i = 0; i < 40; i += 1) await addRun("daily", dayId(i));
    await addPool("main", "old.png__aaaa1111", 30);
    const trash = vi.spyOn(store, "trash");
    const before = livePaths(store);

    const result = await applyRetention(store, NOW);

    expect(result).toEqual({ trashedDaily: [], trashedMonthly: [], trashedPool: 0, skipped: "no-permission", keptUnreadable: [], futureRuns: [] });
    expect(trash).not.toHaveBeenCalled();
    expect(livePaths(store)).toEqual(before);
  });

  it("makes no write call at all when it may not trash", async () => {
    const { store, addRun } = makeVault({ canTrash: false });
    await addRun("daily", dayId(0));
    const writes = [vi.spyOn(store, "upload"), vi.spyOn(store, "copy"), vi.spyOn(store, "ensureFolder"), vi.spyOn(store, "trash")];

    await applyRetention(store, NOW);

    for (const spy of writes) expect(spy).not.toHaveBeenCalled();
  });
});

describe("applyRetention: daily and monthly folders", () => {
  it("trashes the one daily run beyond the newest 30, by folder id, one call each", async () => {
    const { store, addRun } = makeVault();
    const folders: string[] = [];
    for (let i = 0; i < 31; i += 1) folders.push(await addRun("daily", dayId(i)));
    const trash = vi.spyOn(store, "trash");

    const result = await applyRetention(store, NOW);

    expect(result).toEqual({ trashedDaily: [dayId(30)], trashedMonthly: [], trashedPool: 0, skipped: null, keptUnreadable: [], futureRuns: [] });
    expect(trash.mock.calls).toEqual([[folders[30]]]);
    const left = (await listRuns(store, NOW)).map((r) => r.runId);
    expect(left).toHaveLength(30);
    expect(left).not.toContain(dayId(30));
  });

  it("trashes the oldest monthly copy beyond 12", async () => {
    const { store, addRun } = makeVault();
    const ids: string[] = [];
    for (let i = 0; i < 13; i += 1) {
      const id = new Date(Date.UTC(2026, 11 - i, 1)).toISOString().slice(0, 7);
      ids.push(id);
      await addRun("monthly", id);
    }

    const result = await applyRetention(store, NOW);

    expect(result).toMatchObject({ trashedDaily: [], trashedMonthly: [ids[12]], skipped: null });
    expect((await listRuns(store, NOW)).filter((r) => r.kind === "monthly")).toHaveLength(12);
  });

  it("neither counts nor trashes a monthly copy that has no manifest yet, so an unfinished copy cannot push a good month out", async () => {
    const { store, addRun } = makeVault();
    for (let i = 0; i < 12; i += 1) await addRun("monthly", new Date(Date.UTC(2026, 10 - i, 1)).toISOString().slice(0, 7));
    await addRun("monthly", "2026-12", { complete: false }); // the new month, still being copied
    await addRun("monthly", "2020-01", { complete: false }); // an ancient broken one
    const trash = vi.spyOn(store, "trash");

    const result = await applyRetention(store, NOW);

    expect(result).toEqual({ trashedDaily: [], trashedMonthly: [], trashedPool: 0, skipped: null, keptUnreadable: [], futureRuns: [] });
    expect(trash).not.toHaveBeenCalled();
  });

  it("lets a pass through that trashes exactly 2 daily and 1 monthly run", async () => {
    const { store, addRun } = makeVault();
    for (let i = 0; i < 32; i += 1) await addRun("daily", dayId(i));
    for (let i = 0; i < 13; i += 1) await addRun("monthly", new Date(Date.UTC(2026, 11 - i, 1)).toISOString().slice(0, 7));

    const result = await applyRetention(store, NOW);

    expect(result.skipped).toBeNull();
    expect(result.trashedDaily).toEqual([dayId(30), dayId(31)]);
    expect(result.trashedMonthly).toEqual(["2025-12"]);
  });

  it("mass-deletion guard: a plan with 3 daily deletions trashes nothing at all", async () => {
    const { store, addRun } = makeVault();
    for (let i = 0; i < 33; i += 1) await addRun("daily", dayId(i));
    const trash = vi.spyOn(store, "trash");
    const before = livePaths(store);

    const result = await applyRetention(store, NOW);

    expect(result).toEqual({ trashedDaily: [], trashedMonthly: [], trashedPool: 0, skipped: "guard-tripped", keptUnreadable: [], futureRuns: [] });
    expect(trash).not.toHaveBeenCalled();
    expect(livePaths(store)).toEqual(before);
  });

  it("mass-deletion guard: a plan with 2 monthly deletions trashes nothing at all", async () => {
    const { store, addRun } = makeVault();
    for (let i = 0; i < 14; i += 1) await addRun("monthly", new Date(Date.UTC(2026, 11 - i, 1)).toISOString().slice(0, 7));
    const trash = vi.spyOn(store, "trash");

    const result = await applyRetention(store, NOW);

    expect(result).toEqual({ trashedDaily: [], trashedMonthly: [], trashedPool: 0, skipped: "guard-tripped", keptUnreadable: [], futureRuns: [] });
    expect(trash).not.toHaveBeenCalled();
  });

  it("mass-deletion guard: when one side trips, even the allowed deletions on the other side are not made", async () => {
    const { store, addRun, addPool } = makeVault();
    for (let i = 0; i < 31; i += 1) await addRun("daily", dayId(i)); // 1 daily deletion: allowed on its own
    for (let i = 0; i < 14; i += 1) await addRun("monthly", new Date(Date.UTC(2026, 11 - i, 1)).toISOString().slice(0, 7)); // 2 monthly: too many
    await addPool("main", "unused.png__aaaa1111", 30);
    const trash = vi.spyOn(store, "trash");

    const result = await applyRetention(store, NOW);

    expect(result).toEqual({ trashedDaily: [], trashedMonthly: [], trashedPool: 0, skipped: "guard-tripped", keptUnreadable: [], futureRuns: [] });
    expect(trash).not.toHaveBeenCalled();
  });

  it("keeps an unfinished run up to 3 days old and trashes one that is 4 days old", async () => {
    const { store, addRun } = makeVault();
    await addRun("daily", dayId(0));
    await addRun("daily", dayId(3), { complete: false });
    const old = await addRun("daily", dayId(4), { complete: false });
    const trash = vi.spyOn(store, "trash");

    const result = await applyRetention(store, NOW);

    expect(result.trashedDaily).toEqual([dayId(4)]);
    expect(trash.mock.calls).toEqual([[old]]);
    expect((await listRuns(store, NOW)).map((r) => r.runId)).toEqual([dayId(0), dayId(3)]);
  });

  it("never trashes the newest 7 complete runs even when every newer run is unfinished", async () => {
    const { store, addRun } = makeVault();
    await addRun("daily", dayId(0), { complete: false });
    for (let i = 1; i <= 7; i += 1) await addRun("daily", dayId(i));
    const trash = vi.spyOn(store, "trash");

    const result = await applyRetention(store, NOW);

    expect(result.skipped).toBeNull();
    expect(trash).not.toHaveBeenCalled();
  });

  it("never touches folders, files or stray names that do not match the strict patterns", async () => {
    const { store, addRun } = makeVault();
    for (let i = 0; i < 31; i += 1) await addRun("daily", dayId(i));
    const dailyFolder = await store.ensureFolder(store.rootId, DAILY_FOLDER);
    const monthlyFolder = await store.ensureFolder(store.rootId, MONTHLY_FOLDER);
    const strays: string[] = [];
    for (const name of ["tmp", "latest", "2026-12-3", "2026-02-30", "2026-12-03-copy", "2025-01-01.bak"]) {
      strays.push(await store.ensureFolder(dailyFolder, name));
    }
    for (const name of ["2026-13", "december", "2026-12-03"]) strays.push(await store.ensureFolder(monthlyFolder, name));
    strays.push(await store.ensureFolder(store.rootId, "2020-01-01"));
    strays.push((await store.upload(dailyFolder, "2019-01-01", Buffer.from("a file with a run name"))).id);
    const trash = vi.spyOn(store, "trash");

    const result = await applyRetention(store, NOW);

    expect(result.trashedDaily).toEqual([dayId(30)]);
    const trashed = trash.mock.calls.map(([id]) => id);
    for (const stray of strays) expect(trashed).not.toContain(stray);
    expect(trashed).toHaveLength(1);
  });

  it("treats two folders with the same run name as one run, complete if either one is", async () => {
    const { store, addRun } = makeVault();
    await addRun("daily", dayId(0));
    const complete = await addRun("daily", dayId(10));
    // Drive can hold two same-name folders (two cron ticks racing): fake the second one into the listing.
    const duplicate = await store.ensureFolder(store.rootId, "duplicate-holder");
    await store.upload(duplicate, "db-index.json", Buffer.from("{}"));
    const dailyFolder = await store.ensureFolder(store.rootId, DAILY_FOLDER);
    const realList = store.list.bind(store);
    vi.spyOn(store, "list").mockImplementation(async (folderId) => {
      const entries = await realList(folderId);
      if (folderId !== dailyFolder) return entries;
      const original = entries.find((e) => e.name === dayId(10));
      return original ? [...entries, { ...original, id: duplicate }] : entries;
    });
    const trash = vi.spyOn(store, "trash");

    const result = await applyRetention(store, NOW);

    // The unfinished duplicate is old, but the run is complete in its other folder: nothing may go.
    expect(result).toEqual({ trashedDaily: [], trashedMonthly: [], trashedPool: 0, skipped: null, keptUnreadable: [], futureRuns: [] });
    expect(trash).not.toHaveBeenCalled();
    expect(complete).not.toBe(duplicate);
  });

  it("trashes every folder of a run that is due to go", async () => {
    const { store, addRun } = makeVault();
    for (let i = 0; i < 30; i += 1) await addRun("daily", dayId(i));
    const first = await addRun("daily", dayId(31));
    const duplicate = await store.ensureFolder(store.rootId, "duplicate-holder");
    await store.upload(duplicate, "db-index.json", Buffer.from("{}"));
    const dailyFolder = await store.ensureFolder(store.rootId, DAILY_FOLDER);
    const realList = store.list.bind(store);
    vi.spyOn(store, "list").mockImplementation(async (folderId) => {
      const entries = await realList(folderId);
      if (folderId !== dailyFolder) return entries;
      const original = entries.find((e) => e.name === dayId(31));
      return original ? [...entries, { ...original, id: duplicate }] : entries;
    });
    const trash = vi.spyOn(store, "trash");

    const result = await applyRetention(store, NOW);

    expect(result.trashedDaily).toEqual([dayId(31)]);
    expect(trash.mock.calls.map(([id]) => id).sort()).toEqual([first, duplicate].sort());
  });
});

describe("applyRetention: a manifest.json that is there but unreadable", () => {
  // A manifest from a newer app version, a validator tightened later, or one
  // damaged file makes listRuns call a good run "not complete". Such a run has
  // the look of an unfinished one but its data is there: it must be kept and
  // reported, never trashed as unfinished.
  const unreadableManifests: [string, string][] = [
    ["is not JSON", "this is not json"],
    ["is from a newer format version", JSON.stringify({ ...makeManifest(), formatVersion: 2 })],
    ["is missing required fields", '{"formatVersion":1}'],
  ];

  it.each(unreadableManifests)("keeps and reports a run 4 days old whose manifest.json %s", async (_label, rawManifest) => {
    const { store, addRun } = makeVault();
    await addRun("daily", dayId(0));
    await addRun("daily", dayId(4), { rawManifest });
    const trash = vi.spyOn(store, "trash");

    const result = await applyRetention(store, NOW);

    expect(result).toEqual({ trashedDaily: [], trashedMonthly: [], trashedPool: 0, skipped: null, keptUnreadable: [dayId(4)], futureRuns: [] });
    expect(trash).not.toHaveBeenCalled();
    expect(livePaths(store)).toContain(`daily/${dayId(4)}/manifest.json`);
  });

  it("still trashes the same run when its folder has no manifest.json file at all (a folder of that name does not count)", async () => {
    const { store, addRun } = makeVault();
    await addRun("daily", dayId(0));
    const folder = await addRun("daily", dayId(4), { complete: false });
    await store.ensureFolder(folder, "manifest.json");
    const trash = vi.spyOn(store, "trash");

    const result = await applyRetention(store, NOW);

    expect(result).toEqual({ trashedDaily: [dayId(4)], trashedMonthly: [], trashedPool: 0, skipped: null, keptUnreadable: [], futureRuns: [] });
    expect(trash.mock.calls).toEqual([[folder]]);
  });

  it("does not let an unreadable run use up the guard: 3 doomed runs, 1 of them unreadable, trash 2", async () => {
    const { store, addRun } = makeVault();
    await addRun("daily", dayId(0));
    const first = await addRun("daily", dayId(4), { complete: false });
    const second = await addRun("daily", dayId(5), { complete: false });
    await addRun("daily", dayId(6), { rawManifest: "this is not json" });
    const trash = vi.spyOn(store, "trash");

    const result = await applyRetention(store, NOW);

    expect(result).toEqual({ trashedDaily: [dayId(4), dayId(5)], trashedMonthly: [], trashedPool: 0, skipped: null, keptUnreadable: [dayId(6)], futureRuns: [] });
    expect(trash.mock.calls).toEqual([[first], [second]]);
  });

  it("does not trip the guard when every doomed run is unreadable, and reports all of them newest first", async () => {
    const { store, addRun } = makeVault();
    await addRun("daily", dayId(0));
    for (const age of [6, 4, 5, 9]) await addRun("daily", dayId(age), { rawManifest: "garbage" });
    const trash = vi.spyOn(store, "trash");

    const result = await applyRetention(store, NOW);

    expect(result).toEqual({
      trashedDaily: [],
      trashedMonthly: [],
      trashedPool: 0,
      skipped: null,
      keptUnreadable: [dayId(4), dayId(5), dayId(6), dayId(9)],
      futureRuns: [],
    });
    expect(trash).not.toHaveBeenCalled();
  });

  it("still trips the guard on 3 runs that are really unfinished, and reports the unreadable one beside it", async () => {
    const { store, addRun } = makeVault();
    await addRun("daily", dayId(0));
    for (const age of [4, 5, 6]) await addRun("daily", dayId(age), { complete: false });
    await addRun("daily", dayId(7), { rawManifest: "garbage" });
    const trash = vi.spyOn(store, "trash");

    const result = await applyRetention(store, NOW);

    expect(result).toEqual({ trashedDaily: [], trashedMonthly: [], trashedPool: 0, skipped: "guard-tripped", keptUnreadable: [dayId(7)], futureRuns: [] });
    expect(trash).not.toHaveBeenCalled();
  });

  it("fails closed: when listing a doomed run's folder fails, nothing is trashed and the error comes out", async () => {
    const { store, addRun } = makeVault();
    await addRun("daily", dayId(0));
    const unlucky = await addRun("daily", dayId(4), { complete: false });
    await addRun("daily", dayId(5), { complete: false });
    const realList = store.list.bind(store);
    let listsOfUnlucky = 0;
    vi.spyOn(store, "list").mockImplementation(async (folderId) => {
      // The first list of this folder is listRuns reading its manifest; the second is the check.
      if (folderId === unlucky && (listsOfUnlucky += 1) === 2) throw new Error("Drive hiccup");
      return realList(folderId);
    });
    const trash = vi.spyOn(store, "trash");

    await expect(applyRetention(store, NOW)).rejects.toThrow("Drive hiccup");

    expect(listsOfUnlucky).toBe(2);
    expect(trash).not.toHaveBeenCalled();
  });

  it("never trashes a monthly folder whose manifest.json is there but unreadable, however old, and reports it", async () => {
    const { store, addRun } = makeVault();
    for (let i = 0; i < 12; i += 1) await addRun("monthly", new Date(Date.UTC(2026, 10 - i, 1)).toISOString().slice(0, 7));
    await addRun("monthly", "2026-12", { rawManifest: JSON.stringify({ ...makeManifest(), formatVersion: 2 }) });
    await addRun("monthly", "2020-01", { rawManifest: "garbage" });
    const trash = vi.spyOn(store, "trash");

    const result = await applyRetention(store, NOW);

    expect(result).toEqual({ trashedDaily: [], trashedMonthly: [], trashedPool: 0, skipped: null, keptUnreadable: ["2026-12", "2020-01"], futureRuns: [] });
    expect(trash).not.toHaveBeenCalled();
  });

  it("keeps the pool files an unreadable run lists (a kept run must stay restorable), daily or monthly", async () => {
    const { store, addRun, addPool } = makeVault();
    await addRun("daily", dayId(0), { refs: [] });
    await addRun("daily", dayId(5), { rawManifest: "garbage", refs: ["main/only-here.png__aaaa0000"] });
    await addRun("monthly", "2026-01", { rawManifest: "garbage", refs: ["assets/old-brand.pdf__bbbb1111"] });
    await addPool("main", "only-here.png__aaaa0000", 30);
    await addPool("assets", "old-brand.pdf__bbbb1111", 30);
    await addPool("main", "unused.png__cccc2222", 30);

    const result = await applyRetention(store, NOW);

    expect(result).toEqual({ trashedDaily: [], trashedMonthly: [], trashedPool: 1, skipped: null, keptUnreadable: [dayId(5), "2026-01"], futureRuns: [] });
    expect(livePaths(store)).toContain("blobs/main/only-here.png__aaaa0000");
    expect(livePaths(store)).toContain("blobs/assets/old-brand.pdf__bbbb1111");
    expect(livePaths(store)).not.toContain("blobs/main/unused.png__cccc2222");
  });

  it("trashes no pool file when a kept unreadable run has no pool list of its own", async () => {
    const { store, addRun, addPool } = makeVault();
    await addRun("daily", dayId(0), { refs: [] });
    await addRun("daily", dayId(5), { rawManifest: "garbage", refs: "missing" });
    await addPool("main", "unused.png__cccc2222", 30);

    const result = await applyRetention(store, NOW);

    expect(result).toEqual({ trashedDaily: [], trashedMonthly: [], trashedPool: 0, skipped: "pool-unreadable", keptUnreadable: [dayId(5)], futureRuns: [] });
  });
});

describe("applyRetention: the shared pool", () => {
  it("keeps a pool file that a retained daily run lists, and trashes an unlisted old one", async () => {
    const { store, addRun, addPool } = makeVault();
    await addRun("daily", dayId(0), { refs: ["main/logo.png__aaaa1111"] });
    await addPool("main", "logo.png__aaaa1111", 20);
    const orphan = await addPool("main", "gone.png__bbbb2222", 20);
    const trash = vi.spyOn(store, "trash");

    const result = await applyRetention(store, NOW);

    expect(result).toEqual({ trashedDaily: [], trashedMonthly: [], trashedPool: 1, skipped: null, keptUnreadable: [], futureRuns: [] });
    expect(trash.mock.calls).toEqual([[orphan]]);
    expect(livePaths(store)).toContain("blobs/main/logo.png__aaaa1111");
    expect(livePaths(store)).not.toContain("blobs/main/gone.png__bbbb2222");
  });

  it("keeps a pool file that only a retained MONTHLY run lists", async () => {
    const { store, addRun, addPool } = makeVault();
    await addRun("daily", dayId(0), { refs: [] });
    await addRun("monthly", "2026-09", { refs: ["assets/brand.pdf__cccc3333"] });
    await addPool("assets", "brand.pdf__cccc3333", 60);

    const result = await applyRetention(store, NOW);

    expect(result).toMatchObject({ trashedPool: 0, skipped: null });
    expect(livePaths(store)).toContain("blobs/assets/brand.pdf__cccc3333");
  });

  it("matches on store and name together: a name listed for main does not protect the same name in assets", async () => {
    const { store, addRun, addPool } = makeVault();
    await addRun("daily", dayId(0), { refs: ["main/same.png__dddd4444"] });
    await addPool("main", "same.png__dddd4444", 20);
    await addPool("assets", "same.png__dddd4444", 20);

    const result = await applyRetention(store, NOW);

    expect(result.trashedPool).toBe(1);
    expect(livePaths(store)).toContain("blobs/main/same.png__dddd4444");
    expect(livePaths(store)).not.toContain("blobs/assets/same.png__dddd4444");
  });

  it("trashes the pool files of a run it has just trashed, but only those no retained run lists", async () => {
    const { store, addRun, addPool } = makeVault();
    for (let i = 0; i < 30; i += 1) await addRun("daily", dayId(i), { refs: ["main/shared.png__eeee5555"] });
    await addRun("daily", dayId(30), { refs: ["main/shared.png__eeee5555", "main/only-old.png__ffff6666"] });
    await addPool("main", "shared.png__eeee5555", 40);
    await addPool("main", "only-old.png__ffff6666", 40);

    const result = await applyRetention(store, NOW);

    expect(result.trashedDaily).toEqual([dayId(30)]);
    expect(result.trashedPool).toBe(1);
    expect(livePaths(store)).toContain("blobs/main/shared.png__eeee5555");
    expect(livePaths(store)).not.toContain("blobs/main/only-old.png__ffff6666");
  });

  it("keeps an unlisted pool file that is not yet older than 3 days", async () => {
    const { store, addRun, addPool } = makeVault();
    await addRun("daily", dayId(0));
    await addPool("main", "fresh.png__aaaa0001", 2);
    await addPool("main", "edge.png__aaaa0002", POOL_GRACE_DAYS);
    const stale = await addPool("main", "stale.png__aaaa0003", POOL_GRACE_DAYS + 1);
    const trash = vi.spyOn(store, "trash");

    const result = await applyRetention(store, NOW);

    expect(result.trashedPool).toBe(1);
    expect(trash.mock.calls).toEqual([[stale]]);
  });

  it("never trashes a folder found inside the pool, nor an entry with an unreadable date", async () => {
    const { store, addRun } = makeVault();
    await addRun("daily", dayId(0));
    const blobs = await store.ensureFolder(store.rootId, BLOBS_FOLDER);
    const main = await store.ensureFolder(blobs, "main");
    vi.setSystemTime(new Date(NOW.getTime() - 60 * DAY_MS));
    const subfolder = await store.ensureFolder(main, "some-folder");
    vi.setSystemTime(NOW);
    const realList = store.list.bind(store);
    const oddFile = await store.upload(main, "odd.bin__12345678", Buffer.from("x"));
    vi.spyOn(store, "list").mockImplementation(async (folderId) => {
      const entries = await realList(folderId);
      return entries.map((e) => (e.id === oddFile.id ? { ...e, modifiedTime: "not a date" } : e));
    });
    const trash = vi.spyOn(store, "trash");

    const result = await applyRetention(store, NOW);

    expect(result.trashedPool).toBe(0);
    expect(trash).not.toHaveBeenCalledWith(subfolder);
    expect(trash).not.toHaveBeenCalled();
  });

  it("does nothing to the pool when the vault has no pool yet", async () => {
    const { store, addRun } = makeVault();
    await addRun("daily", dayId(0));
    expect(await applyRetention(store, NOW)).toEqual({ trashedDaily: [], trashedMonthly: [], trashedPool: 0, skipped: null, keptUnreadable: [], futureRuns: [] });
  });

  it("mass-deletion guard: 201 trashable pool files trash none of them", async () => {
    const { store, addRun, addPool } = makeVault();
    await addRun("daily", dayId(0));
    for (let i = 0; i < MAX_TRASH_POOL + 1; i += 1) await addPool(i % 2 ? "main" : "assets", `file-${i}.png__aaaa0000`, 30);
    const trash = vi.spyOn(store, "trash");

    const result = await applyRetention(store, NOW);

    expect(result).toEqual({ trashedDaily: [], trashedMonthly: [], trashedPool: 0, skipped: "guard-tripped", keptUnreadable: [], futureRuns: [] });
    expect(trash).not.toHaveBeenCalled();
  });

  it("lets exactly 200 trashable pool files through", async () => {
    const { store, addRun, addPool } = makeVault();
    await addRun("daily", dayId(0));
    for (let i = 0; i < MAX_TRASH_POOL; i += 1) await addPool(i % 2 ? "main" : "assets", `file-${i}.png__aaaa0000`, 30);

    const result = await applyRetention(store, NOW);

    expect(result).toEqual({ trashedDaily: [], trashedMonthly: [], trashedPool: 200, skipped: null, keptUnreadable: [], futureRuns: [] });
  });

  it("when the pool guard trips, a daily deletion made earlier in the same pass still stands and is reported", async () => {
    const { store, addRun, addPool } = makeVault();
    for (let i = 0; i < 31; i += 1) await addRun("daily", dayId(i));
    for (let i = 0; i < MAX_TRASH_POOL + 1; i += 1) await addPool("main", `file-${i}.png__aaaa0000`, 30);

    const result = await applyRetention(store, NOW);

    expect(result).toEqual({ trashedDaily: [dayId(30)], trashedMonthly: [], trashedPool: 0, skipped: "guard-tripped", keptUnreadable: [], futureRuns: [] });
  });

  it("does not touch the pool while there is no complete run to say what is in use", async () => {
    const { store, addRun, addPool } = makeVault();
    // Old enough to be given up on (so it does not block the sweep by itself), and not complete.
    const abandoned = await addRun("daily", dayId(5), { complete: false });
    await addPool("main", "unused.png__aaaa0000", 30);
    const trash = vi.spyOn(store, "trash");

    const result = await applyRetention(store, NOW);

    expect(result).toEqual({ trashedDaily: [dayId(5)], trashedMonthly: [], trashedPool: 0, skipped: null, keptUnreadable: [], futureRuns: [] });
    expect(trash.mock.calls).toEqual([[abandoned]]);
    expect(livePaths(store)).toContain("blobs/main/unused.png__aaaa0000");
  });

  it("skips the pool silently while an unfinished run younger than 3 days exists", async () => {
    const { store, addRun, addPool } = makeVault();
    await addRun("daily", dayId(1), { refs: [] });
    await addRun("daily", dayId(0), { complete: false });
    await addPool("main", "just-uploaded.png__aaaa0000", 20);
    const trash = vi.spyOn(store, "trash");

    const result = await applyRetention(store, NOW);

    expect(result).toEqual({ trashedDaily: [], trashedMonthly: [], trashedPool: 0, skipped: null, keptUnreadable: [], futureRuns: [] });
    expect(trash).not.toHaveBeenCalled();
  });

  it("does not skip the pool for an unfinished run that is already old enough to be trashed", async () => {
    const { store, addRun, addPool } = makeVault();
    await addRun("daily", dayId(0));
    await addRun("daily", dayId(4), { complete: false });
    await addPool("main", "unused.png__aaaa0000", 30);

    const result = await applyRetention(store, NOW);

    expect(result).toEqual({ trashedDaily: [dayId(4)], trashedMonthly: [], trashedPool: 1, skipped: null, keptUnreadable: [], futureRuns: [] });
  });
});

describe("applyRetention: unreadable pool lists", () => {
  it.each([
    ["is missing", "missing" as const],
    ["is not JSON", "this is not json"],
    ["is JSON but not a list", '{"main/a.png__aaaa0000": true}'],
    ["is a list with something that is not a string", '["main/a.png__aaaa0000", 7]'],
    ["is empty", ""],
  ])("a retained daily run whose pool-refs.json %s: no pool trashing, and it says so", async (_label, refs) => {
    const { store, addRun, addPool } = makeVault();
    await addRun("daily", dayId(1), { refs: ["main/keep.png__aaaa0000"] });
    await addRun("daily", dayId(0), { refs });
    await addPool("main", "keep.png__aaaa0000", 30);
    await addPool("main", "unused.png__bbbb1111", 30);
    const trash = vi.spyOn(store, "trash");

    const result = await applyRetention(store, NOW);

    expect(result).toEqual({ trashedDaily: [], trashedMonthly: [], trashedPool: 0, skipped: "pool-unreadable", keptUnreadable: [], futureRuns: [] });
    expect(trash).not.toHaveBeenCalled();
  });

  it("a retained MONTHLY run with no pool-refs.json also blocks pool trashing", async () => {
    const { store, addRun, addPool } = makeVault();
    await addRun("daily", dayId(0));
    await addRun("monthly", "2026-10", { refs: "missing" });
    await addPool("main", "unused.png__bbbb1111", 30);

    const result = await applyRetention(store, NOW);

    expect(result).toMatchObject({ trashedPool: 0, skipped: "pool-unreadable" });
    expect(livePaths(store)).toContain("blobs/main/unused.png__bbbb1111");
  });

  it("a run that is being trashed in this very pass does not need a readable pool list", async () => {
    const { store, addRun, addPool } = makeVault();
    for (let i = 0; i < 30; i += 1) await addRun("daily", dayId(i));
    await addRun("daily", dayId(30), { refs: "missing" });
    await addPool("main", "unused.png__bbbb1111", 30);

    const result = await applyRetention(store, NOW);

    expect(result).toMatchObject({ trashedDaily: [dayId(30)], trashedPool: 1, skipped: null });
  });

  it("still trashes folders (and says so) when the pool lists are unreadable", async () => {
    const { store, addRun } = makeVault();
    for (let i = 0; i < 31; i += 1) await addRun("daily", dayId(i), { refs: i === 0 ? "missing" : [] });

    const result = await applyRetention(store, NOW);

    expect(result).toEqual({ trashedDaily: [dayId(30)], trashedMonthly: [], trashedPool: 0, skipped: "pool-unreadable", keptUnreadable: [], futureRuns: [] });
  });

  it("never reads blobs-index.json.gz, which is encrypted and needs a key", async () => {
    const { store, addRun, addPool } = makeVault();
    await addRun("daily", dayId(0), { refs: ["main/keep.png__aaaa0000"] });
    await addRun("monthly", "2026-10", { refs: [] });
    await addPool("main", "keep.png__aaaa0000", 30);
    await addPool("main", "unused.png__bbbb1111", 30);
    const download = vi.spyOn(store, "download");
    const openStream = vi.spyOn(store, "openStream");

    const result = await applyRetention(store, NOW);

    expect(result.trashedPool).toBe(1);
    const downloaded = await Promise.all(download.mock.results.map((r) => r.value as Promise<Buffer>));
    for (const bytes of downloaded) expect(bytes.toString("utf8")).not.toContain("ENCRYPTED-JUNK");
    expect(openStream).not.toHaveBeenCalled();
  });
});

describe("promoteMonthly", () => {
  /** A complete daily run with files at the top and inside tables/. */
  async function seedDaily(store: MemoryDriveStore, id: string, opts: { manifest?: boolean } = {}): Promise<string> {
    const daily = await store.ensureFolder(store.rootId, DAILY_FOLDER);
    const folder = await store.ensureFolder(daily, id);
    await store.upload(folder, "db-index.json", Buffer.from('{"index":true}'));
    await store.upload(folder, POOL_REFS_FILE, Buffer.from('["main/a.png__aaaa0000"]'));
    await store.upload(folder, "blobs-index.json.gz", Buffer.from("blob index bytes"));
    await store.upload(folder, "verified.json", Buffer.from('{"ok":true}'));
    const tables = await store.ensureFolder(folder, "tables");
    await store.upload(tables, "tasks.part-0001.json.gz", Buffer.from("tasks part 1"));
    await store.upload(tables, "tasks.part-0002.json.gz", Buffer.from("tasks part 2"));
    await store.upload(tables, "clients.part-0001.json.gz", Buffer.from("clients part 1"));
    if (opts.manifest !== false) {
      await store.upload(folder, MANIFEST_FILE, Buffer.from(JSON.stringify(makeManifest({ runId: id }))));
    }
    return folder;
  }

  it("creates monthly/<month> with every file, including the ones in tables/, and returns true", async () => {
    const store = new MemoryDriveStore();
    await seedDaily(store, "2026-02-01");

    expect(await promoteMonthly(store, "2026-02-01")).toBe(true);

    const monthly = store.files().filter((f) => f.path.startsWith("monthly/2026-02/"));
    expect(monthly.map((f) => f.path)).toEqual([
      "monthly/2026-02/blobs-index.json.gz",
      "monthly/2026-02/db-index.json",
      "monthly/2026-02/manifest.json",
      "monthly/2026-02/pool-refs.json",
      "monthly/2026-02/tables/clients.part-0001.json.gz",
      "monthly/2026-02/tables/tasks.part-0001.json.gz",
      "monthly/2026-02/tables/tasks.part-0002.json.gz",
      "monthly/2026-02/verified.json",
    ]);
    // Same bytes as the original, and the original is untouched.
    for (const copy of monthly) {
      const original = store.files().find((f) => f.path === copy.path.replace("monthly/2026-02/", "daily/2026-02-01/"));
      expect(original?.md5).toBe(copy.md5);
    }
    expect((await listRuns(store, new Date("2026-02-02T00:00:00Z"))).map((r) => [r.kind, r.runId, r.complete])).toEqual([
      ["daily", "2026-02-01", true],
      ["monthly", "2026-02", true],
    ]);
  });

  it("puts a boundary pair in different months: 2026-01-31 goes to 2026-01, 2026-02-01 to 2026-02", async () => {
    const store = new MemoryDriveStore();
    await seedDaily(store, "2026-01-31");
    await seedDaily(store, "2026-02-01");

    expect(await promoteMonthly(store, "2026-01-31")).toBe(true);
    expect(await promoteMonthly(store, "2026-02-01")).toBe(true);

    const paths = livePaths(store);
    expect(paths).toContain("monthly/2026-01/manifest.json");
    expect(paths).toContain("monthly/2026-02/manifest.json");
    expect(paths).toContain("daily/2026-01-31/manifest.json");
    expect(paths).toContain("daily/2026-02-01/manifest.json");
  });

  it("copies manifest.json last", async () => {
    const store = new MemoryDriveStore();
    await seedDaily(store, "2026-02-01");
    const names: string[] = [];
    const realCopy = store.copy.bind(store);
    vi.spyOn(store, "copy").mockImplementation(async (fileId, folderId, name) => {
      names.push(name);
      return realCopy(fileId, folderId, name);
    });

    await promoteMonthly(store, "2026-02-01");

    expect(names).toHaveLength(8);
    expect(names[names.length - 1]).toBe(MANIFEST_FILE);
    expect(names.filter((n) => n === MANIFEST_FILE)).toHaveLength(1);
  });

  it("leaves the month incomplete, not complete, when a copy fails part-way", async () => {
    const store = new MemoryDriveStore();
    await seedDaily(store, "2026-02-01");
    store.failNth("copy", 3, new Error("Drive hiccup"));

    await expect(promoteMonthly(store, "2026-02-01")).rejects.toThrow("Drive hiccup");

    const runs = await listRuns(store, new Date("2026-02-02T00:00:00Z"));
    expect(runs.find((r) => r.kind === "monthly")).toMatchObject({ runId: "2026-02", complete: false });
    expect(livePaths(store)).not.toContain("monthly/2026-02/manifest.json");
  });

  it("leaves the month incomplete when only the manifest copy (the last one) fails", async () => {
    const store = new MemoryDriveStore();
    await seedDaily(store, "2026-02-01");
    store.failNth("copy", 8, new Error("Drive hiccup"));

    await expect(promoteMonthly(store, "2026-02-01")).rejects.toThrow("Drive hiccup");

    expect(livePaths(store)).toContain("monthly/2026-02/tables/tasks.part-0002.json.gz");
    expect(livePaths(store)).not.toContain("monthly/2026-02/manifest.json");
  });

  it("completes the month when run again after a partial copy", async () => {
    const store = new MemoryDriveStore();
    await seedDaily(store, "2026-02-01");
    store.failNth("copy", 4, new Error("Drive hiccup"));
    await expect(promoteMonthly(store, "2026-02-01")).rejects.toThrow();

    expect(await promoteMonthly(store, "2026-02-01")).toBe(true);

    expect(livePaths(store).filter((p) => p.startsWith("monthly/2026-02/"))).toHaveLength(8);
    expect(livePaths(store)).toContain("monthly/2026-02/manifest.json");
  });

  it("does nothing and returns false when the month is already there and complete", async () => {
    const store = new MemoryDriveStore();
    await seedDaily(store, "2026-02-01");
    await seedDaily(store, "2026-02-02");
    await promoteMonthly(store, "2026-02-01");
    const copy = vi.spyOn(store, "copy");
    const upload = vi.spyOn(store, "upload");
    const before = store.files().map((f) => `${f.path}:${f.md5}`);

    expect(await promoteMonthly(store, "2026-02-02")).toBe(false);

    expect(copy).not.toHaveBeenCalled();
    expect(upload).not.toHaveBeenCalled();
    expect(store.files().map((f) => `${f.path}:${f.md5}`)).toEqual(before);
  });

  it("treats a month folder with an unreadable manifest as incomplete and rebuilds it", async () => {
    const store = new MemoryDriveStore();
    await seedDaily(store, "2026-02-01");
    const monthly = await store.ensureFolder(store.rootId, MONTHLY_FOLDER);
    const month = await store.ensureFolder(monthly, "2026-02");
    await store.upload(month, MANIFEST_FILE, Buffer.from("garbage"));

    expect(await promoteMonthly(store, "2026-02-01")).toBe(true);

    expect((await listRuns(store, new Date("2026-02-02T00:00:00Z"))).find((r) => r.kind === "monthly")?.complete).toBe(true);
  });

  it("refuses a run that does not exist, one without a manifest, and a name that is not a run id", async () => {
    const store = new MemoryDriveStore();
    await seedDaily(store, "2026-02-03", { manifest: false });

    await expect(promoteMonthly(store, "2026-02-01")).rejects.toThrow(/There is no daily backup 2026-02-01/);
    await expect(promoteMonthly(store, "2026-02-03")).rejects.toThrow(/not complete/);
    await expect(promoteMonthly(store, "2026-02")).rejects.toThrow(/not a run id/);
    await expect(promoteMonthly(store, "tmp")).rejects.toThrow(/not a run id/);
    expect(livePaths(store).some((p) => p.startsWith("monthly/"))).toBe(false);
  });
});

describe("planRetention: folders dated in the future", () => {
  const complete = (n: number) => ({ id: dayId(n), complete: true, ageDays: n });
  const completeRuns = (count: number) => Array.from({ length: count }, (_, i) => complete(i));
  const months = (count: number) => Array.from({ length: count }, (_, i) => new Date(Date.UTC(2026, 11 - i, 1)).toISOString().slice(0, 7));
  const plan = (input: Omit<Parameters<typeof planRetention>[0], "nowMs">) => planRetention({ nowMs: NOW.getTime(), ...input });
  /** A planted fake: complete, dated far ahead, so its age clamps to 0. */
  const fake = (id: string) => ({ id, complete: true, ageDays: 0 });

  it("never counts, keeps or deletes a daily run dated more than a day ahead, and reports it", () => {
    const result = plan({ daily: [...completeRuns(31), fake("2099-01-01"), fake("2026-12-05"), fake("2027-03-09")], monthly: [] });
    expect(result.deleteDaily).toEqual([dayId(30)]);
    expect(result.futureRuns).toEqual(["2099-01-01", "2027-03-09", "2026-12-05"]);
  });

  it("leaves the real runs alone however many fakes are planted (the fakes take no place in the 30)", () => {
    const fakes = Array.from({ length: 40 }, (_, i) => fake(`2099-02-${String((i % 28) + 1).padStart(2, "0")}`));
    const result = plan({ daily: [...completeRuns(30), ...fakes], monthly: [] });
    expect(result.deleteDaily).toEqual([]);
    expect(result.futureRuns).toHaveLength(28);
  });

  it("tolerates tomorrow's date (clock skew) but it earns no extra place: the oldest real run stays", () => {
    const result = plan({ daily: [...completeRuns(30), fake("2026-12-04")], monthly: [] });
    expect(result.futureRuns).toEqual([]);
    // 31 complete runs now, but the oldest real one is only 29 days old: it stays (age floor).
    expect(result.deleteDaily).toEqual([]);
  });

  it("deletes a complete daily run only when it is past the keep count AND at least 30 days old", () => {
    const tomorrow = fake("2026-12-04");
    expect(plan({ daily: [tomorrow, ...completeRuns(31)], monthly: [] }).deleteDaily).toEqual([dayId(30)]);
    // Ranked 31st but only 5 days old (an age that does not match its place): it stays.
    expect(plan({ daily: [...completeRuns(30), { id: dayId(31), complete: true, ageDays: 5 }], monthly: [] }).deleteDaily).toEqual([]);
    // The age floor follows the setting: with keepDaily 10 a run ranked 11th and 9 days old stays, 10 days old goes.
    const ten = Array.from({ length: 10 }, (_, i) => complete(i));
    expect(plan({ daily: [...ten, { id: dayId(30), complete: true, ageDays: 9 }], monthly: [], keepDaily: 10 }).deleteDaily).toEqual([]);
    expect(plan({ daily: [...ten, { id: dayId(30), complete: true, ageDays: 10 }], monthly: [], keepDaily: 10 }).deleteDaily).toEqual([dayId(30)]);
  });

  it("never counts, keeps or deletes a month after the current month, and reports it", () => {
    const result = plan({ daily: [], monthly: [...months(12), "2027-01", "2099-12"] });
    expect(result.deleteMonthly).toEqual([]);
    expect(result.futureRuns).toEqual(["2099-12", "2027-01"]);
    expect(plan({ daily: [], monthly: [...months(13), "2027-01"] }).deleteMonthly).toEqual([months(13)[12]]);
  });

  it("does not report the same future run twice, or a name that is not a run id", () => {
    const result = plan({ daily: [fake("2099-01-01"), fake("2099-01-01"), fake("latest")], monthly: ["2099-01", "2099-01", "2099-13"] });
    expect(result.futureRuns).toEqual(["2099-01-01", "2099-01"]);
  });

  it("reports an unfinished future run too, and never plans to delete it", () => {
    const result = plan({ daily: [{ id: "2099-01-01", complete: false, ageDays: 400 }, complete(0)], monthly: [] });
    expect(result.deleteDaily).toEqual([]);
    expect(result.futureRuns).toEqual(["2099-01-01"]);
  });

  it("with gaps in the dates, deletes only runs that are both past the keep count and 30 days old", () => {
    const everyOtherDay = Array.from({ length: 35 }, (_, i) => complete(i * 2));
    expect(plan({ daily: everyOtherDay, monthly: [] }).deleteDaily).toEqual([60, 62, 64, 66, 68].map(dayId));
    const oneGap = [...Array.from({ length: 15 }, (_, i) => complete(i)), ...Array.from({ length: 16 }, (_, i) => complete(i + 16))];
    expect(plan({ daily: oneGap, monthly: [] }).deleteDaily).toEqual([dayId(31)]);
    const gappyMonths = [0, 1, 2, 4, 6, 8, 10, 12, 14, 16, 18, 20, 22, 24].map((i) => months(25)[i]);
    expect(plan({ daily: [], monthly: gappyMonths }).deleteMonthly).toEqual([months(25)[22], months(25)[24]]);
  });

  it("refuses to plan without the current time", () => {
    expect(() => planRetention({ daily: [], monthly: [] } as unknown as Parameters<typeof planRetention>[0])).toThrow(/nowMs/);
    expect(() => planRetention({ daily: [], monthly: [], nowMs: Number.NaN })).toThrow(/nowMs/);
  });
});

describe("applyRetention: a vault with forged future folders", () => {
  /** What someone who can only add files could plant: complete looking runs dated far ahead, with an empty pool list. */
  async function plant(v: Vault, ids: { daily?: string[]; monthly?: string[] }) {
    for (const id of ids.daily ?? []) await v.addRun("daily", id, { refs: [] });
    for (const id of ids.monthly ?? []) await v.addRun("monthly", id, { refs: [] });
  }

  it("keeps every real run through six passes in a row, and trashes nothing, while the fakes sit there", async () => {
    const v = makeVault();
    for (let i = 0; i < 30; i += 1) await v.addRun("daily", dayId(i), { refs: ["main/a.png__aaaa0000"] });
    for (let i = 0; i < 12; i += 1) await v.addRun("monthly", new Date(Date.UTC(2026, 11 - i, 1)).toISOString().slice(0, 7), { refs: ["main/a.png__aaaa0000"] });
    await v.addPool("main", "a.png__aaaa0000", 40);
    await plant(v, { daily: ["2099-01-01", "2099-01-02", "2099-01-03", "2099-01-04"], monthly: ["2099-01", "2099-02"] });
    const before = livePaths(v.store);
    const trash = vi.spyOn(v.store, "trash");

    for (let pass = 0; pass < 6; pass += 1) {
      const result = await applyRetention(v.store, NOW);
      expect(result, `pass ${pass}`).toEqual({
        trashedDaily: [],
        trashedMonthly: [],
        trashedPool: 0,
        skipped: null,
        keptUnreadable: [],
        futureRuns: ["2099-02", "2099-01-04", "2099-01-03", "2099-01-02", "2099-01-01", "2099-01"],
      });
    }

    expect(trash).not.toHaveBeenCalled();
    expect(livePaths(v.store)).toEqual(before);
  });

  it("trashes the old real runs normally, and never a fake, when the vault really has too many", async () => {
    const v = makeVault();
    for (let i = 0; i < 32; i += 1) await v.addRun("daily", dayId(i));
    await plant(v, { daily: ["2099-01-01"] });
    const trash = vi.spyOn(v.store, "trash");

    const result = await applyRetention(v.store, NOW);

    expect(result.trashedDaily).toEqual([dayId(30), dayId(31)]);
    expect(result.futureRuns).toEqual(["2099-01-01"]);
    expect(trash).toHaveBeenCalledTimes(2);
    expect(livePaths(v.store).some((p) => p.startsWith("daily/2099-01-01/"))).toBe(true);
  });

  it("does not let an empty future folder hold the pool sweep back", async () => {
    const v = makeVault();
    await v.addRun("daily", dayId(0), { refs: [] });
    await v.addRun("daily", "2099-01-01", { complete: false });
    await v.addPool("main", "unused.png__aaaa0000", 30);

    const result = await applyRetention(v.store, NOW);

    expect(result).toMatchObject({ trashedPool: 1, skipped: null, futureRuns: ["2099-01-01"] });
  });

  it("does not let a future folder without a pool list stop the pool sweep", async () => {
    const v = makeVault();
    await v.addRun("daily", dayId(0), { refs: [] });
    await v.addRun("daily", "2099-01-01", { refs: "missing" });
    await v.addPool("main", "unused.png__aaaa0000", 30);

    const result = await applyRetention(v.store, NOW);

    expect(result).toMatchObject({ trashedPool: 1, skipped: null });
  });

  it("protects no pool file because a future folder lists it", async () => {
    const v = makeVault();
    await v.addRun("daily", dayId(0), { refs: ["main/real.png__aaaa0000"] });
    await v.addRun("daily", "2099-01-01", { refs: ["main/only-the-fake-lists-me.png__bbbb1111"] });
    await v.addPool("main", "real.png__aaaa0000", 30);
    await v.addPool("main", "only-the-fake-lists-me.png__bbbb1111", 30);

    const result = await applyRetention(v.store, NOW);

    expect(result.trashedPool).toBe(1);
    expect(livePaths(v.store)).toContain("blobs/main/real.png__aaaa0000");
    expect(livePaths(v.store)).not.toContain("blobs/main/only-the-fake-lists-me.png__bbbb1111");
  });

  it("does not report an incomplete future monthly as an unreadable manifest", async () => {
    const v = makeVault();
    await v.addRun("daily", dayId(0));
    await v.addRun("monthly", "2099-01", { rawManifest: "garbage" });

    const result = await applyRetention(v.store, NOW);

    expect(result.keptUnreadable).toEqual([]);
    expect(result.futureRuns).toEqual(["2099-01"]);
  });

  it("reports nothing about the future when the role cannot trash (the pass does not look)", async () => {
    const v = makeVault({ canTrash: false });
    await v.addRun("daily", "2099-01-01");
    expect((await applyRetention(v.store, NOW)).futureRuns).toEqual([]);
  });

  it("reports the future folders even when the guard trips", async () => {
    const v = makeVault();
    for (let i = 0; i < 33; i += 1) await v.addRun("daily", dayId(i));
    await plant(v, { daily: ["2099-01-01"] });
    const result = await applyRetention(v.store, NOW);
    expect(result).toMatchObject({ skipped: "guard-tripped", trashedDaily: [], futureRuns: ["2099-01-01"] });
  });
});

describe("applyRetention: a manifest that names another run", () => {
  const foreign = (runId: string) => JSON.stringify(makeManifest({ runId }));

  it("keeps and reports a daily folder whose manifest names another day, and protects its pool files", async () => {
    const v = makeVault();
    await v.addRun("daily", dayId(0), { refs: [] });
    await v.addRun("daily", dayId(5), { rawManifest: foreign(dayId(6)), refs: ["main/forged-run-lists-me.png__aaaa0000"] });
    await v.addPool("main", "forged-run-lists-me.png__aaaa0000", 30);
    await v.addPool("main", "unused.png__bbbb1111", 30);
    const trash = vi.spyOn(v.store, "trash");

    const result = await applyRetention(v.store, NOW);

    expect(result).toMatchObject({ trashedDaily: [], skipped: null, keptUnreadable: [dayId(5)], trashedPool: 1 });
    expect(trash).toHaveBeenCalledTimes(1);
    expect(livePaths(v.store)).toContain("blobs/main/forged-run-lists-me.png__aaaa0000");
  });

  it("keeps and reports a monthly folder whose manifest names a day of another month", async () => {
    const v = makeVault();
    await v.addRun("daily", dayId(0));
    await v.addRun("monthly", "2026-01", { rawManifest: foreign("2026-02-01") });
    const result = await applyRetention(v.store, NOW);
    expect(result.keptUnreadable).toEqual(["2026-01"]);
    expect(result.trashedMonthly).toEqual([]);
  });

  it("does not count a mismatched run toward the 30 either", async () => {
    const v = makeVault();
    for (let i = 0; i < 30; i += 1) await v.addRun("daily", dayId(i));
    await v.addRun("daily", dayId(31), { rawManifest: foreign(dayId(0)) });
    const result = await applyRetention(v.store, NOW);
    expect(result).toMatchObject({ trashedDaily: [], keptUnreadable: [dayId(31)] });
  });
});

describe("promoteMonthly: two folders of the same day", () => {
  it("copies the complete one when the unfinished one is listed first, instead of refusing", async () => {
    const store = new MemoryDriveStore();
    const daily = await store.ensureFolder(store.rootId, DAILY_FOLDER);
    const unfinished = await store.ensureFolder(daily, "2026-02-01");
    await store.upload(unfinished, "db-index.json", Buffer.from("{}"));
    const holder = await store.ensureFolder(store.rootId, "second-folder-holder");
    await store.upload(holder, "db-index.json", Buffer.from('{"index":true}'));
    await store.upload(holder, POOL_REFS_FILE, Buffer.from("[]"));
    await store.upload(holder, MANIFEST_FILE, Buffer.from(JSON.stringify(makeManifest({ runId: "2026-02-01" }))));
    const realList = store.list.bind(store);
    vi.spyOn(store, "list").mockImplementation(async (folderId) => {
      const entries = await realList(folderId);
      if (folderId !== daily) return entries;
      const original = entries.find((e) => e.name === "2026-02-01");
      return original ? [original, { ...original, id: holder }] : entries;
    });

    expect(await promoteMonthly(store, "2026-02-01")).toBe(true);

    expect(livePaths(store)).toContain("monthly/2026-02/manifest.json");
    expect(livePaths(store)).toContain("monthly/2026-02/db-index.json");
  });

  it("still refuses when no folder of that day is complete, or when its manifest names another day", async () => {
    const store = new MemoryDriveStore();
    const daily = await store.ensureFolder(store.rootId, DAILY_FOLDER);
    const folder = await store.ensureFolder(daily, "2026-02-01");
    await store.upload(folder, MANIFEST_FILE, Buffer.from(JSON.stringify(makeManifest({ runId: "2026-02-02" }))));
    await expect(promoteMonthly(store, "2026-02-01")).rejects.toThrow(/not complete/);
  });
});

describe("applyRetention: a manifest.json Drive will not hand over (a Google-native file answers 403)", () => {
  const forbidden = () => Object.assign(new Error("Forbidden"), { code: 403 });

  /** Makes `download` of the manifest.json of each run folder fail with `error`, the way Drive does for a Google-native file. */
  async function forbidManifests(store: MemoryDriveStore, folders: string[], error: Error = forbidden()) {
    const ids = new Set<string>();
    for (const folder of folders) ids.add((await store.list(folder)).find((e) => !e.isFolder && e.name === MANIFEST_FILE)!.id);
    const real = store.download.bind(store);
    vi.spyOn(store, "download").mockImplementation(async (id) => {
      if (ids.has(id)) throw error;
      return real(id);
    });
  }

  it("keeps and reports an old run whose manifest cannot be read, and protects the pool files it lists", async () => {
    const v = makeVault();
    await v.addRun("daily", dayId(0), { refs: [] });
    const old = await v.addRun("daily", dayId(6), { refs: ["main/only-here.png__aaaa0000"] });
    await v.addPool("main", "only-here.png__aaaa0000", 30);
    await v.addPool("main", "unused.png__bbbb1111", 30);
    await forbidManifests(v.store, [old]);
    const trash = vi.spyOn(v.store, "trash");

    const result = await applyRetention(v.store, NOW);

    expect(result).toEqual({ trashedDaily: [], trashedMonthly: [], trashedPool: 1, skipped: null, keptUnreadable: [dayId(6)], futureRuns: [] });
    expect(trash).toHaveBeenCalledTimes(1);
    expect(livePaths(v.store)).toContain("blobs/main/only-here.png__aaaa0000");
    expect(livePaths(v.store)).not.toContain("blobs/main/unused.png__bbbb1111");
    expect(livePaths(v.store)).toContain(`daily/${dayId(6)}/manifest.json`);
  });

  it("does not use up the guard: 3 doomed runs, one of them unreadable, trash 2", async () => {
    const v = makeVault();
    await v.addRun("daily", dayId(0));
    await v.addRun("daily", dayId(4), { complete: false });
    await v.addRun("daily", dayId(5), { complete: false });
    const unreadable = await v.addRun("daily", dayId(6));
    await forbidManifests(v.store, [unreadable]);

    const result = await applyRetention(v.store, NOW);

    expect(result).toMatchObject({ trashedDaily: [dayId(4), dayId(5)], skipped: null, keptUnreadable: [dayId(6)] });
  });

  it("does not count the unreadable newest run as a backup: the 31st readable one is the one past the keep count", async () => {
    const v = makeVault();
    const folders: string[] = [];
    for (let i = 0; i < 32; i += 1) folders.push(await v.addRun("daily", dayId(i)));
    await forbidManifests(v.store, [folders[0]]);

    const result = await applyRetention(v.store, NOW);

    expect(result.trashedDaily).toEqual([dayId(31)]);
    expect(result.keptUnreadable).toEqual([]);
    expect(livePaths(v.store)).toContain(`daily/${dayId(0)}/manifest.json`);
  });

  it("keeps a monthly copy whose manifest cannot be read, however old, and reports it", async () => {
    const v = makeVault();
    await v.addRun("daily", dayId(0));
    for (let i = 0; i < 12; i += 1) await v.addRun("monthly", new Date(Date.UTC(2026, 10 - i, 1)).toISOString().slice(0, 7));
    const unreadable = await v.addRun("monthly", "2020-01");
    await forbidManifests(v.store, [unreadable]);

    const result = await applyRetention(v.store, NOW);

    expect(result).toMatchObject({ trashedMonthly: [], skipped: null, keptUnreadable: ["2020-01"] });
  });

  it("lets a planted future-dated folder with such a manifest sit there: reported, not read, never a failure", async () => {
    const v = makeVault();
    await v.addRun("daily", dayId(0), { refs: [] });
    const planted = await v.addRun("daily", "2099-01-01");
    await v.addPool("main", "unused.png__aaaa0000", 30);
    await forbidManifests(v.store, [planted]);

    const result = await applyRetention(v.store, NOW);

    expect(result).toMatchObject({ trashedPool: 1, skipped: null, keptUnreadable: [], futureRuns: ["2099-01-01"] });
  });

  it("holds the pool sweep back while a young run is unreadable, like any young run that is not finished", async () => {
    const v = makeVault();
    await v.addRun("daily", dayId(0));
    const young = await v.addRun("daily", dayId(2));
    await v.addPool("main", "unused.png__aaaa0000", 30);
    await forbidManifests(v.store, [young]);

    const result = await applyRetention(v.store, NOW);

    expect(result).toMatchObject({ trashedPool: 0, skipped: null, trashedDaily: [] });
  });

  it("fails closed, trashing nothing, when a manifest read runs out of time", async () => {
    const v = makeVault();
    for (let i = 0; i < 33; i += 1) await v.addRun("daily", dayId(i));
    await v.addRun("daily", dayId(40), { complete: false });
    const slow = (await v.store.list((await v.store.list(v.store.rootId)).find((e) => e.name === "daily")!.id)).find((e) => e.name === dayId(5))!.id;
    const timeout = Object.assign(new Error("Google Drive did not start answering in time."), { code: "TimeoutError" });
    await forbidManifests(v.store, [slow], timeout);
    const trash = vi.spyOn(v.store, "trash");

    await expect(applyRetention(v.store, NOW)).rejects.toBe(timeout);

    expect(trash).not.toHaveBeenCalled();
  });

  it("promoteMonthly: a daily source whose manifest cannot be read is not complete", async () => {
    const store = new MemoryDriveStore();
    const daily = await store.ensureFolder(store.rootId, DAILY_FOLDER);
    const source = await store.ensureFolder(daily, "2026-02-01");
    await store.upload(source, "db-index.json", Buffer.from("{}"));
    await store.upload(source, MANIFEST_FILE, Buffer.from(JSON.stringify(makeManifest({ runId: "2026-02-01" }))));
    await forbidManifests(store, [source]);
    await expect(promoteMonthly(store, "2026-02-01")).rejects.toThrow(/not complete/);
  });
});

describe("promoteMonthly: the month that is already there", () => {
  /** A complete daily 2026-02-01 and a monthly/2026-02 holding a good copy of it (a file plus a valid manifest.json). */
  async function monthWithCopy() {
    const store = new MemoryDriveStore();
    const daily = await store.ensureFolder(store.rootId, DAILY_FOLDER);
    const source = await store.ensureFolder(daily, "2026-02-01");
    await store.upload(source, "db-index.json", Buffer.from('{"daily":true}'));
    await store.upload(source, POOL_REFS_FILE, Buffer.from("[]"));
    await store.upload(source, MANIFEST_FILE, Buffer.from(JSON.stringify(makeManifest({ runId: "2026-02-01" }))));
    const monthly = await store.ensureFolder(await store.ensureFolder(store.rootId, MONTHLY_FOLDER), "2026-02");
    await store.upload(monthly, "db-index.json", Buffer.from('{"monthly":"the good copy"}'));
    await store.upload(monthly, MANIFEST_FILE, Buffer.from(JSON.stringify(makeManifest({ runId: "2026-02-01" }))));
    return { store, monthly };
  }

  /** Makes the download of the manifest.json inside `folder` fail with `error`. */
  async function refuseManifest(store: MemoryDriveStore, folder: string, error: Error) {
    const id = (await store.list(folder)).find((e) => e.name === MANIFEST_FILE)!.id;
    const real = store.download.bind(store);
    vi.spyOn(store, "download").mockImplementation(async (fileId) => {
      if (fileId === id) throw error;
      return real(fileId);
    });
  }

  it.each([
    ["a 403", Object.assign(new Error("Forbidden"), { code: 403 })],
    ["a dropped connection", Object.assign(new Error("socket hang up"), { code: "ECONNRESET" })],
    ["a server error", Object.assign(new Error("Google Drive answered HTTP 500."), { status: 500 })],
    ["something that is not an Error", "boom"],
  ])("leaves a good existing monthly alone, copying and trashing nothing, when %s hits the download of its manifest", async (_label, thrown) => {
    const { store, monthly } = await monthWithCopy();
    await refuseManifest(store, monthly, thrown as Error);
    const before = store.files().map((f) => `${f.path}:${f.md5}`);
    const spies = [vi.spyOn(store, "copy"), vi.spyOn(store, "upload"), vi.spyOn(store, "ensureFolder"), vi.spyOn(store, "trash")];

    expect(await promoteMonthly(store, "2026-02-01")).toBe(false);

    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    expect(store.files().map((f) => `${f.path}:${f.md5}`)).toEqual(before);
  });

  it("tries the same month again on the next pass, and leaves it alone once the manifest reads fine", async () => {
    const { store, monthly } = await monthWithCopy();
    await refuseManifest(store, monthly, Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }));
    expect(await promoteMonthly(store, "2026-02-01")).toBe(false);
    vi.restoreAllMocks();
    expect(await promoteMonthly(store, "2026-02-01")).toBe(false);
  });

  it("lets a time-out or abort through, copying nothing", async () => {
    const { store, monthly } = await monthWithCopy();
    const timeout = Object.assign(new Error("Google Drive did not start answering in time."), { code: "TimeoutError" });
    await refuseManifest(store, monthly, timeout);
    const copy = vi.spyOn(store, "copy");

    await expect(promoteMonthly(store, "2026-02-01")).rejects.toBe(timeout);

    expect(copy).not.toHaveBeenCalled();
  });

  it("rebuilds a monthly folder that has no manifest.json at all (an interrupted copy)", async () => {
    const { store, monthly } = await monthWithCopy();
    const manifestId = (await store.list(monthly)).find((e) => e.name === MANIFEST_FILE)!.id;
    await store.trash(manifestId);

    expect(await promoteMonthly(store, "2026-02-01")).toBe(true);

    expect(livePaths(store)).toContain("monthly/2026-02/manifest.json");
    expect(store.files().find((f) => f.path === "monthly/2026-02/db-index.json")?.bytes.toString("utf8")).toBe('{"daily":true}');
  });

  it("rebuilds a monthly folder whose manifest downloaded fine but is not a valid manifest", async () => {
    const { store, monthly } = await monthWithCopy();
    await store.upload(monthly, MANIFEST_FILE, Buffer.from("garbage"));
    expect(await promoteMonthly(store, "2026-02-01")).toBe(true);
    expect(JSON.parse(store.files().find((f) => f.path === "monthly/2026-02/manifest.json")!.bytes.toString("utf8"))).toMatchObject({ runId: "2026-02-01" });
  });

  it("rebuilds a monthly folder whose valid manifest names another month", async () => {
    const { store, monthly } = await monthWithCopy();
    await store.upload(monthly, MANIFEST_FILE, Buffer.from(JSON.stringify(makeManifest({ runId: "2026-03-01" }))));
    expect(await promoteMonthly(store, "2026-02-01")).toBe(true);
    expect(JSON.parse(store.files().find((f) => f.path === "monthly/2026-02/manifest.json")!.bytes.toString("utf8"))).toMatchObject({ runId: "2026-02-01" });
  });
});

describe("promoteMonthly: a partial run is never the month's copy", () => {
  /** daily/<id> with a valid manifest of the given status (partial: the database is whole but some files are missing). */
  async function seedRun(store: MemoryDriveStore, id: string, status: "complete" | "partial" = "complete"): Promise<string> {
    const daily = await store.ensureFolder(store.rootId, DAILY_FOLDER);
    const folder = await store.ensureFolder(daily, id);
    await store.upload(folder, "db-index.json", Buffer.from(JSON.stringify({ run: id })));
    await store.upload(folder, POOL_REFS_FILE, Buffer.from("[]"));
    await store.upload(folder, MANIFEST_FILE, Buffer.from(JSON.stringify(makeManifest({ runId: id, status }))));
    return folder;
  }

  /** The manifest of monthly/<month>, or null when there is none. */
  async function monthlyManifest(store: MemoryDriveStore, month: string) {
    const file = store.files().find((f) => f.path === `monthly/${month}/manifest.json`);
    return file ? (JSON.parse(file.bytes.toString("utf8")) as { runId: string; status: string }) : null;
  }

  it("does not look ahead: a partial first run promotes nothing, and the next day's call promotes that day", async () => {
    const store = new MemoryDriveStore();
    await seedRun(store, "2026-02-01", "partial");
    await seedRun(store, "2026-02-02");

    expect(await promoteMonthly(store, "2026-02-01")).toBe(false);
    expect(livePaths(store).some((p) => p.startsWith("monthly/"))).toBe(false);

    expect(await promoteMonthly(store, "2026-02-02")).toBe(true);

    expect(await monthlyManifest(store, "2026-02")).toMatchObject({ runId: "2026-02-02", status: "complete" });
    const copied = store.files().find((f) => f.path === "monthly/2026-02/db-index.json");
    expect(copied?.bytes.toString("utf8")).toBe(JSON.stringify({ run: "2026-02-02" }));
    expect(await promoteMonthly(store, "2026-02-02")).toBe(false);
  });

  it("follows the daily ticks: nothing on the partial day (no error), the next complete day becomes the month", async () => {
    const store = new MemoryDriveStore();
    await seedRun(store, "2026-02-01", "partial");
    expect(await promoteMonthly(store, "2026-02-01")).toBe(false);
    expect(livePaths(store).some((p) => p.startsWith("monthly/"))).toBe(false);

    await seedRun(store, "2026-02-02");
    expect(await promoteMonthly(store, "2026-02-02")).toBe(true);
    expect(await monthlyManifest(store, "2026-02")).toMatchObject({ runId: "2026-02-02", status: "complete" });
  });

  it("promotes nothing, and does not throw, in a month that has only partial runs", async () => {
    const store = new MemoryDriveStore();
    await seedRun(store, "2026-02-01", "partial");
    await seedRun(store, "2026-02-02", "partial");
    const copy = vi.spyOn(store, "copy");
    const ensure = vi.spyOn(store, "ensureFolder");

    expect(await promoteMonthly(store, "2026-02-02")).toBe(false);

    expect(copy).not.toHaveBeenCalled();
    expect(ensure).not.toHaveBeenCalled();
    expect(livePaths(store).some((p) => p.startsWith("monthly/"))).toBe(false);
  });

  it("leaves a partial monthly copy that is already there untouched, and does not copy over it", async () => {
    const store = new MemoryDriveStore();
    await seedRun(store, "2026-02-02");
    const monthly = await store.ensureFolder(await store.ensureFolder(store.rootId, MONTHLY_FOLDER), "2026-02");
    await store.upload(monthly, "db-index.json", Buffer.from("old partial copy"));
    await store.upload(monthly, MANIFEST_FILE, Buffer.from(JSON.stringify(makeManifest({ runId: "2026-02-01", status: "partial" }))));
    const before = store.files().map((f) => `${f.path}:${f.md5}`);
    const copy = vi.spyOn(store, "copy");
    const upload = vi.spyOn(store, "upload");

    expect(await promoteMonthly(store, "2026-02-02")).toBe(false);

    expect(copy).not.toHaveBeenCalled();
    expect(upload).not.toHaveBeenCalled();
    expect(store.files().map((f) => `${f.path}:${f.md5}`)).toEqual(before);
  });

  it("copies the run it was asked for when that run is complete, even if a newer complete run exists", async () => {
    const store = new MemoryDriveStore();
    await seedRun(store, "2026-02-01");
    await seedRun(store, "2026-02-05");
    expect(await promoteMonthly(store, "2026-02-01")).toBe(true);
    expect(await monthlyManifest(store, "2026-02")).toMatchObject({ runId: "2026-02-01" });
  });

  it("takes the newest complete run of the month before the partial run that was asked for", async () => {
    const store = new MemoryDriveStore();
    await seedRun(store, "2026-02-03");
    await seedRun(store, "2026-02-04");
    await seedRun(store, "2026-02-05", "partial");
    await seedRun(store, "2026-02-06", "partial");

    expect(await promoteMonthly(store, "2026-02-06")).toBe(true);

    expect(await monthlyManifest(store, "2026-02")).toMatchObject({ runId: "2026-02-04", status: "complete" });
  });

  it("never takes a run of another month as the replacement", async () => {
    const store = new MemoryDriveStore();
    await seedRun(store, "2026-02-28");
    await seedRun(store, "2026-03-01", "partial");
    await seedRun(store, "2026-04-01");

    expect(await promoteMonthly(store, "2026-03-01")).toBe(false);

    expect(livePaths(store).some((p) => p.startsWith("monthly/"))).toBe(false);
  });

  it("copies the complete one of two same-name folders when the other is partial", async () => {
    const store = new MemoryDriveStore();
    const daily = await store.ensureFolder(store.rootId, DAILY_FOLDER);
    const partial = await seedRun(store, "2026-02-01", "partial");
    const holder = await store.ensureFolder(store.rootId, "second-folder-holder");
    await store.upload(holder, "db-index.json", Buffer.from('{"complete":true}'));
    await store.upload(holder, POOL_REFS_FILE, Buffer.from("[]"));
    await store.upload(holder, MANIFEST_FILE, Buffer.from(JSON.stringify(makeManifest({ runId: "2026-02-01" }))));
    const realList = store.list.bind(store);
    vi.spyOn(store, "list").mockImplementation(async (folderId) => {
      const entries = await realList(folderId);
      if (folderId !== daily) return entries;
      const original = entries.find((e) => e.id === partial);
      return original ? [original, { ...original, id: holder }] : entries;
    });

    expect(await promoteMonthly(store, "2026-02-01")).toBe(true);

    expect(store.files().find((f) => f.path === "monthly/2026-02/db-index.json")?.bytes.toString("utf8")).toBe('{"complete":true}');
  });

  it("names the run it really copies (the replacement) when that run loses its manifest.json meanwhile", async () => {
    const store = new MemoryDriveStore();
    const replacement = await seedRun(store, "2026-02-01");
    await seedRun(store, "2026-02-02", "partial");
    const realList = store.list.bind(store);
    let reads = 0;
    vi.spyOn(store, "list").mockImplementation(async (folderId) => {
      const entries = await realList(folderId);
      if (folderId !== replacement) return entries;
      reads += 1;
      return reads === 1 ? entries : entries.filter((e) => e.name !== MANIFEST_FILE);
    });

    await expect(promoteMonthly(store, "2026-02-02")).rejects.toThrow("The daily backup 2026-02-01 lost its manifest.json");
  });

  it("still refuses a run that was never finished, even when a complete run exists in the month", async () => {
    const store = new MemoryDriveStore();
    await seedRun(store, "2026-02-02");
    const daily = await store.ensureFolder(store.rootId, DAILY_FOLDER);
    await store.ensureFolder(daily, "2026-02-03");
    await expect(promoteMonthly(store, "2026-02-03")).rejects.toThrow(/not complete/);
  });

  it("never takes a planted later day of the month as the replacement", async () => {
    const store = new MemoryDriveStore();
    await seedRun(store, "2026-02-01", "partial");
    await seedRun(store, "2026-02-05"); // planted: a complete looking run dated after the one being promoted
    const copy = vi.spyOn(store, "copy");

    expect(await promoteMonthly(store, "2026-02-01")).toBe(false);

    expect(copy).not.toHaveBeenCalled();
    expect(livePaths(store).some((p) => p.startsWith("monthly/"))).toBe(false);
  });

  it("takes the newest complete run at or before the one asked for, ignoring a planted later one", async () => {
    const store = new MemoryDriveStore();
    await seedRun(store, "2026-02-02");
    await seedRun(store, "2026-02-03");
    await seedRun(store, "2026-02-04", "partial");
    await seedRun(store, "2026-02-09"); // planted
    await seedRun(store, "2026-02-20"); // planted

    expect(await promoteMonthly(store, "2026-02-04")).toBe(true);

    expect(await monthlyManifest(store, "2026-02")).toMatchObject({ runId: "2026-02-03", status: "complete" });
  });

  it("never takes a folder dated in the future, even when it is not later than the run asked for", async () => {
    const store = new MemoryDriveStore();
    const now = new Date("2026-02-03T10:00:00Z");
    await seedRun(store, "2026-02-03");
    await seedRun(store, "2026-02-10"); // future at `now`, and before the run asked for
    await seedRun(store, "2026-02-20", "partial");

    expect(await promoteMonthly(store, "2026-02-20", now)).toBe(true);

    expect(await monthlyManifest(store, "2026-02")).toMatchObject({ runId: "2026-02-03" });
  });

  it("promotes nothing when the only complete run besides the partial one is in the future or later", async () => {
    const store = new MemoryDriveStore();
    const now = new Date("2026-02-03T10:00:00Z");
    await seedRun(store, "2026-02-10");
    await seedRun(store, "2026-02-20", "partial");
    expect(await promoteMonthly(store, "2026-02-20", now)).toBe(false);
    expect(livePaths(store).some((p) => p.startsWith("monthly/"))).toBe(false);
  });

  it("uses the clock when no time is given (2026-12-03 here): a run ten days ahead is the future, today is not", async () => {
    const store = new MemoryDriveStore();
    await seedRun(store, "2026-12-10");
    await seedRun(store, "2026-12-20", "partial");
    expect(await promoteMonthly(store, "2026-12-20")).toBe(false);

    await seedRun(store, "2026-12-03");
    expect(await promoteMonthly(store, "2026-12-20")).toBe(true);
    expect(await monthlyManifest(store, "2026-12")).toMatchObject({ runId: "2026-12-03" });
  });

  it("keeps a partial monthly copy that is already in the vault like any other: counted, kept, trashed only when it is the 13th", async () => {
    const v = makeVault();
    await v.addRun("daily", dayId(0));
    const months = Array.from({ length: 13 }, (_, i) => new Date(Date.UTC(2026, 11 - i, 1)).toISOString().slice(0, 7));
    for (const [i, month] of months.entries()) {
      await v.addRun("monthly", month, i === 0 ? { rawManifest: JSON.stringify(makeManifest({ runId: `${month}-01`, status: "partial" })) } : {});
    }

    const result = await applyRetention(v.store, NOW);

    expect(result).toMatchObject({ trashedMonthly: [months[12]], keptUnreadable: [], skipped: null });
    expect(livePaths(v.store)).toContain(`monthly/${months[0]}/manifest.json`);
  });
});
