import { describe, expect, it, vi } from "vitest";

import { ManifestError } from "@/lib/drive/format";
import { MemoryDriveStore } from "@/lib/drive/memory-store";
import { isFutureRunId, listRuns, manifestBelongsToRun, readManifest, readManifestOrNull, readManifestState } from "@/lib/drive/runs";
import type { Manifest } from "@/lib/drive/types";

import { makeManifest } from "./fixtures";
import { createTempFolderStore } from "./local-store-helper";

/** Creates `<root>/<kind>/<name>/` and, when given, writes a manifest.json into it. */
async function addRun(
  store: MemoryDriveStore,
  kind: "daily" | "monthly",
  name: string,
  manifest?: Manifest | string
): Promise<string> {
  const kindFolder = await store.ensureFolder(store.rootId, kind);
  const folder = await store.ensureFolder(kindFolder, name);
  if (manifest !== undefined) {
    const text = typeof manifest === "string" ? manifest : JSON.stringify(manifest);
    await store.upload(folder, "manifest.json", Buffer.from(text));
  }
  return folder;
}

const NOW = new Date("2026-12-03T15:30:00Z");

describe("readManifest", () => {
  it("returns the manifest when manifest.json is present and valid", async () => {
    const store = new MemoryDriveStore();
    const manifest = makeManifest();
    const folder = await addRun(store, "daily", "2026-12-03", manifest);
    expect(await readManifest(store, folder)).toEqual(manifest);
  });

  it("returns null when manifest.json is absent", async () => {
    const store = new MemoryDriveStore();
    const folder = await addRun(store, "daily", "2026-12-03");
    await store.upload(folder, "tables.part", Buffer.from("x"));
    expect(await readManifest(store, folder)).toBeNull();
  });

  it("throws ManifestError when manifest.json is present but invalid", async () => {
    const store = new MemoryDriveStore();
    const folder = await addRun(store, "daily", "2026-12-03", '{"formatVersion":1}');
    await expect(readManifest(store, folder)).rejects.toBeInstanceOf(ManifestError);
  });

  it("does not mistake a folder called manifest.json for the manifest", async () => {
    const store = new MemoryDriveStore();
    const folder = await addRun(store, "daily", "2026-12-03");
    await store.ensureFolder(folder, "manifest.json");
    expect(await readManifest(store, folder)).toBeNull();
  });

  it("lets a store failure through instead of calling the run incomplete", async () => {
    const store = new MemoryDriveStore();
    const folder = await addRun(store, "daily", "2026-12-03", makeManifest());
    const outage = new Error("Drive is down");
    store.failNth("download", 1, outage);
    await expect(readManifest(store, folder)).rejects.toBe(outage);
  });
});

describe("readManifest and listRuns over a downloaded folder (LocalFolderStore)", () => {
  // The offline restore (`--from-folder`) reads runs through LocalFolderStore,
  // whose root id is "" and whose entry ids are relative paths.
  it("lists runs and reads manifests from a vault copied to disk", async () => {
    const good = makeManifest();
    const month = makeManifest({ runId: "2026-11-01" });
    const { store, cleanup } = await createTempFolderStore({
      "README-HOW-TO-READ-THIS-BACKUP.txt": "hello",
      blobs: { main: { "logo.png__01234567": "png bytes" } },
      daily: {
        "2026-12-03": { "manifest.json": JSON.stringify(good), "blobs-index.json.gz": "x", tables: { "teamMembers.part-0001.json.gz": "y" } },
        "2026-12-02": { "blobs-index.json.gz": "a run that was killed before its manifest" },
        "2026-12-01": { "manifest.json": "this is not json" },
        "not-a-run": { "manifest.json": JSON.stringify(good) },
      },
      monthly: { "2026-11": { "manifest.json": JSON.stringify(month) } },
    });
    try {
      expect(store.rootId).toBe("");

      const runs = await listRuns(store, NOW);

      expect(runs.map((r) => [r.kind, r.runId, r.complete, r.ageDays])).toEqual([
        ["daily", "2026-12-03", true, 0],
        ["daily", "2026-12-02", false, 1],
        ["daily", "2026-12-01", false, 2],
        ["monthly", "2026-11", true, 32],
      ]);
      expect(runs[0].folderId).toBe("daily/2026-12-03");
      expect(runs[0].manifest).toEqual(good);
      expect(runs[3].manifest).toEqual(month);

      expect(await readManifest(store, "daily/2026-12-03")).toEqual(good);
      expect(await readManifest(store, "daily/2026-12-02")).toBeNull();
      await expect(readManifest(store, "daily/2026-12-01")).rejects.toBeInstanceOf(ManifestError);
    } finally {
      await cleanup();
    }
  });

  it("lists nothing for an empty downloaded folder", async () => {
    const { store, cleanup } = await createTempFolderStore({});
    try {
      expect(await listRuns(store, NOW)).toEqual([]);
    } finally {
      await cleanup();
    }
  });
});

describe("listRuns", () => {
  it("returns nothing for an empty vault and for a vault with no daily or monthly folder", async () => {
    const store = new MemoryDriveStore();
    expect(await listRuns(store, NOW)).toEqual([]);
    await store.ensureFolder(store.rootId, "blobs");
    await store.upload(store.rootId, "README-HOW-TO-READ-THIS-BACKUP.txt", Buffer.from("hi"));
    expect(await listRuns(store, NOW)).toEqual([]);
  });

  it("ignores names that do not match the run patterns, and plain files", async () => {
    const store = new MemoryDriveStore();
    await addRun(store, "daily", "2026-12-03", makeManifest());
    for (const junk of ["tmp", "2026-12-3", "2026-13-01", "2026-12-03-copy", "latest", "2026-12"]) {
      await addRun(store, "daily", junk, makeManifest());
    }
    const daily = await store.ensureFolder(store.rootId, "daily");
    await store.upload(daily, "2026-12-05", Buffer.from("a file that has a run name"));
    await addRun(store, "monthly", "2026-12", makeManifest());
    for (const junk of ["2026-12-03", "2026-13", "december"]) {
      await addRun(store, "monthly", junk, makeManifest());
    }
    // Stray folders beside daily/ and monthly/ are never read as runs.
    const strays = await store.ensureFolder(store.rootId, "2026-11-30");
    await store.upload(strays, "manifest.json", Buffer.from(JSON.stringify(makeManifest())));

    const runs = await listRuns(store, NOW);

    expect(runs.map((r) => `${r.kind}:${r.runId}`)).toEqual(["daily:2026-12-03", "monthly:2026-12"]);
  });

  it("marks a folder without manifest.json as not complete", async () => {
    const store = new MemoryDriveStore();
    const folder = await addRun(store, "daily", "2026-12-03");
    await store.upload(folder, "blobs-index.json.gz", Buffer.from("partial work"));

    const [run] = await listRuns(store, NOW);

    expect(run).toMatchObject({ runId: "2026-12-03", folderId: folder, kind: "daily", complete: false, manifest: null });
  });

  it("marks a folder with a valid manifest.json as complete and returns the manifest", async () => {
    const store = new MemoryDriveStore();
    const manifest = makeManifest();
    const folder = await addRun(store, "daily", "2026-12-03", manifest);

    const [run] = await listRuns(store, NOW);

    expect(run).toMatchObject({ runId: "2026-12-03", folderId: folder, kind: "daily", complete: true });
    expect(run.manifest).toEqual(manifest);
  });

  it("lists a run with an unreadable manifest as incomplete, without throwing", async () => {
    const store = new MemoryDriveStore();
    await addRun(store, "daily", "2026-12-03", "this is not json");
    await addRun(store, "daily", "2026-12-02", '{"formatVersion":1}');
    await addRun(store, "daily", "2026-12-01", makeManifest({ runId: "2026-12-01" }));

    const runs = await listRuns(store, NOW);

    expect(runs.map((r) => [r.runId, r.complete])).toEqual([
      ["2026-12-03", false],
      ["2026-12-02", false],
      ["2026-12-01", true],
    ]);
    expect(runs[0].manifest).toBeNull();
  });

  it("lists newest first, daily and monthly together, with a daily before a monthly of the same date", async () => {
    const store = new MemoryDriveStore();
    for (const id of ["2026-11-30", "2026-12-02", "2026-12-01", "2026-10-15"]) {
      await addRun(store, "daily", id, makeManifest({ runId: id }));
    }
    for (const id of ["2026-12", "2026-11", "2026-10"]) {
      await addRun(store, "monthly", id, makeManifest());
    }

    const runs = await listRuns(store, NOW);

    expect(runs.map((r) => `${r.kind}:${r.runId}`)).toEqual([
      "daily:2026-12-02",
      "daily:2026-12-01",
      "monthly:2026-12",
      "daily:2026-11-30",
      "monthly:2026-11",
      "daily:2026-10-15",
      "monthly:2026-10",
    ]);
  });

  it("reports ageDays as whole UTC days between now and the run date", async () => {
    const store = new MemoryDriveStore();
    await addRun(store, "daily", "2026-12-03", makeManifest());
    await addRun(store, "daily", "2026-11-30", makeManifest());
    await addRun(store, "daily", "2026-11-03", makeManifest());
    await addRun(store, "monthly", "2026-11", makeManifest());

    const byId = Object.fromEntries((await listRuns(store, NOW)).map((r) => [`${r.kind}:${r.runId}`, r.ageDays]));

    expect(byId["daily:2026-12-03"]).toBe(0);
    expect(byId["daily:2026-11-30"]).toBe(3);
    expect(byId["daily:2026-11-03"]).toBe(30);
    expect(byId["monthly:2026-11"]).toBe(32);
  });

  it("counts a run dated 3 days before now as 3 days old at any time of day", async () => {
    const store = new MemoryDriveStore();
    await addRun(store, "daily", "2026-11-30", makeManifest());
    for (const now of ["2026-12-03T00:00:00Z", "2026-12-03T23:59:59Z"]) {
      const [run] = await listRuns(store, new Date(now));
      expect(run.ageDays, now).toBe(3);
    }
  });

  it("works across a month and year boundary", async () => {
    const store = new MemoryDriveStore();
    await addRun(store, "daily", "2026-12-31", makeManifest());
    const [run] = await listRuns(store, new Date("2027-01-02T08:00:00Z"));
    expect(run.ageDays).toBe(2);
  });

  it("never reports a negative age", async () => {
    const store = new MemoryDriveStore();
    await addRun(store, "daily", "2026-12-04", makeManifest());
    const [run] = await listRuns(store, NOW);
    expect(run.ageDays).toBe(0);
  });

  it("lets a store failure through instead of hiding runs", async () => {
    const store = new MemoryDriveStore();
    await addRun(store, "daily", "2026-12-03", makeManifest());
    const outage = new Error("Drive is down");
    store.failNth("list", 1, outage);
    await expect(listRuns(store, NOW)).rejects.toBe(outage);
  });

  it("does not list trashed runs", async () => {
    const store = new MemoryDriveStore();
    await addRun(store, "daily", "2026-12-03", makeManifest());
    const trashed = await addRun(store, "daily", "2026-12-02", makeManifest());
    await store.trash(trashed);

    expect((await listRuns(store, NOW)).map((r) => r.runId)).toEqual(["2026-12-03"]);
  });
});

describe("isFutureRunId", () => {
  // A run is "from the future" when its date is more than one UTC day after today (a one day tolerance for clocks).
  // A month is from the future when it is after the current UTC month.
  const at = (iso: string) => new Date(iso);

  it("treats today, yesterday and tomorrow as normal (tomorrow is the one day tolerance)", () => {
    expect(isFutureRunId("2026-12-03", at("2026-12-03T15:30:00Z"))).toBe(false);
    expect(isFutureRunId("2026-12-02", at("2026-12-03T15:30:00Z"))).toBe(false);
    expect(isFutureRunId("2026-12-04", at("2026-12-03T15:30:00Z"))).toBe(false);
    expect(isFutureRunId("2026-12-04", at("2026-12-03T00:00:00Z"))).toBe(false);
    expect(isFutureRunId("2026-12-04", at("2026-12-03T23:59:59Z"))).toBe(false);
  });

  it("treats a day more than one day ahead as the future, at any time of day", () => {
    expect(isFutureRunId("2026-12-05", at("2026-12-03T00:00:00Z"))).toBe(true);
    expect(isFutureRunId("2026-12-05", at("2026-12-03T23:59:59Z"))).toBe(true);
    expect(isFutureRunId("2099-01-01", at("2026-12-03T15:30:00Z"))).toBe(true);
  });

  it("works across a month and a year boundary", () => {
    expect(isFutureRunId("2027-01-01", at("2026-12-31T10:00:00Z"))).toBe(false);
    expect(isFutureRunId("2027-01-02", at("2026-12-31T10:00:00Z"))).toBe(true);
    expect(isFutureRunId("2026-12-01", at("2026-11-30T23:00:00Z"))).toBe(false);
    expect(isFutureRunId("2026-12-02", at("2026-11-30T23:00:00Z"))).toBe(true);
  });

  it("treats a month as the future only when it is after the current UTC month", () => {
    expect(isFutureRunId("2026-12", at("2026-12-03T15:30:00Z"))).toBe(false);
    expect(isFutureRunId("2026-11", at("2026-12-03T15:30:00Z"))).toBe(false);
    expect(isFutureRunId("2027-01", at("2026-12-03T15:30:00Z"))).toBe(true);
    expect(isFutureRunId("2026-12", at("2026-12-31T23:59:59Z"))).toBe(false);
    expect(isFutureRunId("2027-01", at("2026-12-31T23:59:59Z"))).toBe(true);
    expect(isFutureRunId("2099-12", at("2026-12-03T15:30:00Z"))).toBe(true);
  });

  it("is false for a name that is not a run id or a month id (those are ignored elsewhere)", () => {
    for (const junk of ["latest", "", "2026-13", "2026-02-30", "2099-01-01-copy"]) {
      expect(isFutureRunId(junk, at("2026-12-03T15:30:00Z")), junk).toBe(false);
    }
  });
});

describe("listRuns: a manifest that belongs to another run is not trusted", () => {
  // Someone who can only add files could copy a good manifest.json into a folder with another name.
  // A daily manifest must name the folder it is in; a monthly copy's manifest must name a day of that month.
  it("treats a daily folder whose manifest names another day as unreadable, never complete", async () => {
    const store = new MemoryDriveStore();
    await addRun(store, "daily", "2026-12-03", makeManifest({ runId: "2026-12-03" }));
    await addRun(store, "daily", "2026-12-02", makeManifest({ runId: "2026-12-03" }));
    await addRun(store, "daily", "2026-12-01", makeManifest({ runId: "2026-12-01" }));

    const runs = await listRuns(store, NOW);

    expect(runs.map((r) => [r.runId, r.complete])).toEqual([
      ["2026-12-03", true],
      ["2026-12-02", false],
      ["2026-12-01", true],
    ]);
    expect(runs[1].manifest).toBeNull();
  });

  it("treats a monthly folder whose manifest names a day of another month as not complete", async () => {
    const store = new MemoryDriveStore();
    await addRun(store, "monthly", "2026-11", makeManifest({ runId: "2026-11-30" }));
    await addRun(store, "monthly", "2026-10", makeManifest({ runId: "2026-11-30" }));
    await addRun(store, "monthly", "2026-09", makeManifest({ runId: "2026-09-01" }));

    const runs = await listRuns(store, NOW);

    expect(runs.map((r) => [r.runId, r.complete])).toEqual([
      ["2026-11", true],
      ["2026-10", false],
      ["2026-09", true],
    ]);
  });

  it("does not hide a mismatched run: it is listed, with its folder, so the vault shows it", async () => {
    const store = new MemoryDriveStore();
    const folder = await addRun(store, "daily", "2026-12-02", makeManifest({ runId: "2026-12-03" }));
    const [run] = await listRuns(store, NOW);
    expect(run).toMatchObject({ runId: "2026-12-02", folderId: folder, kind: "daily", complete: false, manifest: null });
  });
});

describe("manifestBelongsToRun", () => {
  it("is true for a daily manifest with the folder's own date and a monthly manifest with a day of the folder's month", () => {
    expect(manifestBelongsToRun("daily", "2026-12-03", "2026-12-03")).toBe(true);
    expect(manifestBelongsToRun("monthly", "2026-12", "2026-12-01")).toBe(true);
    expect(manifestBelongsToRun("monthly", "2026-12", "2026-12-31")).toBe(true);
  });

  it("is false for any other date", () => {
    expect(manifestBelongsToRun("daily", "2026-12-03", "2026-12-02")).toBe(false);
    expect(manifestBelongsToRun("daily", "2026-12-03", "2026-12")).toBe(false);
    expect(manifestBelongsToRun("monthly", "2026-12", "2026-11-30")).toBe(false);
    expect(manifestBelongsToRun("monthly", "2026-12", "2027-12-01")).toBe(false);
    expect(manifestBelongsToRun("monthly", "2026-12", "2026-12")).toBe(false);
  });
});

describe("a manifest.json that Drive will not hand over (a Google-native file answers 403 on alt=media)", () => {
  /** Makes `download` of the manifest.json inside each of `folders` fail with `error`; every other download works. */
  async function forbidManifests(store: MemoryDriveStore, folders: string[], error: Error = forbidden()) {
    const ids = new Set<string>();
    for (const folder of folders) ids.add((await store.list(folder)).find((e) => !e.isFolder && e.name === "manifest.json")!.id);
    const real = store.download.bind(store);
    vi.spyOn(store, "download").mockImplementation(async (id) => {
      if (ids.has(id)) throw error;
      return real(id);
    });
  }
  const forbidden = () => Object.assign(new Error("Forbidden"), { code: 403 });

  it("lists the run as unreadable (not complete, no manifest) and goes on with the others, without throwing", async () => {
    const store = new MemoryDriveStore();
    await addRun(store, "daily", "2026-12-03", makeManifest({ runId: "2026-12-03" }));
    const bad = await addRun(store, "daily", "2026-12-02", makeManifest({ runId: "2026-12-02" }));
    await addRun(store, "daily", "2026-12-01", makeManifest({ runId: "2026-12-01" }));
    await addRun(store, "monthly", "2026-11", makeManifest({ runId: "2026-11-01" }));
    await forbidManifests(store, [bad]);

    const runs = await listRuns(store, NOW);

    expect(runs.map((r) => [r.kind, r.runId, r.complete])).toEqual([
      ["daily", "2026-12-03", true],
      ["daily", "2026-12-02", false],
      ["daily", "2026-12-01", true],
      ["monthly", "2026-11", true],
    ]);
    expect(runs[1]).toMatchObject({ folderId: bad, manifest: null });
  });

  it("does the same for a monthly copy and for a folder dated in the future", async () => {
    const store = new MemoryDriveStore();
    await addRun(store, "daily", "2026-12-03", makeManifest({ runId: "2026-12-03" }));
    const month = await addRun(store, "monthly", "2026-11", makeManifest({ runId: "2026-11-01" }));
    const planted = await addRun(store, "daily", "2099-01-01", makeManifest({ runId: "2099-01-01" }));
    await forbidManifests(store, [month, planted]);

    const runs = await listRuns(store, NOW);

    expect(runs.map((r) => [r.kind, r.runId, r.complete])).toEqual([
      ["daily", "2099-01-01", false],
      ["daily", "2026-12-03", true],
      ["monthly", "2026-11", false],
    ]);
  });

  it.each([
    ["a plain Error", new Error("Forbidden")],
    ["an error with a 403 code", Object.assign(new Error("fileNotDownloadable"), { code: 403 })],
    ["a dropped connection", Object.assign(new Error("socket hang up"), { code: "ECONNRESET" })],
    ["a server error", Object.assign(new Error("Google Drive answered HTTP 500."), { status: 500 })],
    ["something that is not an Error at all", "boom"],
  ])("treats %s while reading the manifest as an unreadable manifest", async (_label, thrown) => {
    const store = new MemoryDriveStore();
    const bad = await addRun(store, "daily", "2026-12-03", makeManifest({ runId: "2026-12-03" }));
    await forbidManifests(store, [bad], thrown as Error);

    const [run] = await listRuns(store, NOW);

    expect(run).toMatchObject({ runId: "2026-12-03", complete: false, manifest: null });
  });

  it.each([
    ["a TimeoutError code", Object.assign(new Error("Google Drive did not start answering in time."), { code: "TimeoutError" })],
    ["an ETIMEDOUT code", Object.assign(new Error("timed out"), { code: "ETIMEDOUT" })],
    ["an AbortError", Object.assign(new Error("The operation was aborted"), { name: "AbortError" })],
    ["a TimeoutError name", Object.assign(new Error("The operation timed out"), { name: "TimeoutError" })],
    ["an error caused by an abort", Object.assign(new Error("request failed"), { cause: { name: "AbortError" } })],
    ["an error of type aborted", Object.assign(new Error("request failed"), { type: "aborted" })],
    ["an error caused by something of type aborted", Object.assign(new Error("request failed"), { cause: { type: "aborted" } })],
  ])("lets %s through: running out of time is not an unreadable manifest", async (_label, thrown) => {
    const store = new MemoryDriveStore();
    const slow = await addRun(store, "daily", "2026-12-03", makeManifest({ runId: "2026-12-03" }));
    await forbidManifests(store, [slow], thrown);

    await expect(listRuns(store, NOW)).rejects.toBe(thrown);
  });

  it("still lets a failing listing of a run folder through (the vault cannot be trusted then)", async () => {
    const store = new MemoryDriveStore();
    const folder = await addRun(store, "daily", "2026-12-03", makeManifest({ runId: "2026-12-03" }));
    const outage = new Error("Drive is down");
    const real = store.list.bind(store);
    vi.spyOn(store, "list").mockImplementation(async (id) => {
      if (id === folder) throw outage;
      return real(id);
    });

    await expect(listRuns(store, NOW)).rejects.toBe(outage);
  });

  it("readManifestOrNull answers null for none, invalid and unreadable, and throws for a time-out or a failed listing", async () => {
    const store = new MemoryDriveStore();
    const good = await addRun(store, "daily", "2026-12-03", makeManifest({ runId: "2026-12-03" }));
    const none = await addRun(store, "daily", "2026-12-02");
    const invalid = await addRun(store, "daily", "2026-12-01", "not json");
    const refused = await addRun(store, "daily", "2026-11-30", makeManifest({ runId: "2026-11-30" }));
    const slow = await addRun(store, "daily", "2026-11-29", makeManifest({ runId: "2026-11-29" }));
    const real = store.download.bind(store);
    const manifestOf = async (folder: string) => (await store.list(folder)).find((e) => e.name === "manifest.json")!.id;
    const [refusedId, slowId] = [await manifestOf(refused), await manifestOf(slow)];
    const timeout = Object.assign(new Error("timed out"), { code: "ETIMEDOUT" });
    vi.spyOn(store, "download").mockImplementation(async (id) => {
      if (id === refusedId) throw forbidden();
      if (id === slowId) throw timeout;
      return real(id);
    });

    expect(await readManifestOrNull(store, good)).toMatchObject({ runId: "2026-12-03" });
    expect(await readManifestOrNull(store, none)).toBeNull();
    expect(await readManifestOrNull(store, invalid)).toBeNull();
    expect(await readManifestOrNull(store, refused)).toBeNull();
    await expect(readManifestOrNull(store, slow)).rejects.toBe(timeout);
  });

  it("readManifest itself still lets a download failure through (the function backup-run uses)", async () => {
    const store = new MemoryDriveStore();
    const folder = await addRun(store, "daily", "2026-12-03", makeManifest({ runId: "2026-12-03" }));
    await forbidManifests(store, [folder]);
    await expect(readManifest(store, folder)).rejects.toThrow("Forbidden");
  });
});

describe("readManifestState: why a manifest could not be had", () => {
  const forbidden = () => Object.assign(new Error("Forbidden"), { code: 403 });

  it("tells none, invalid, unreadable and ok apart", async () => {
    const store = new MemoryDriveStore();
    const good = await addRun(store, "daily", "2026-12-03", makeManifest({ runId: "2026-12-03" }));
    const none = await addRun(store, "daily", "2026-12-02");
    const folderOnly = await addRun(store, "daily", "2026-12-01");
    await store.ensureFolder(folderOnly, "manifest.json");
    const invalid = await addRun(store, "daily", "2026-11-30", "not json");
    const refused = await addRun(store, "daily", "2026-11-29", makeManifest({ runId: "2026-11-29" }));
    const refusedId = (await store.list(refused)).find((e) => e.name === "manifest.json")!.id;
    const real = store.download.bind(store);
    vi.spyOn(store, "download").mockImplementation(async (id) => {
      if (id === refusedId) throw forbidden();
      return real(id);
    });

    expect(await readManifestState(store, good)).toMatchObject({ state: "ok", manifest: { runId: "2026-12-03" } });
    expect(await readManifestState(store, none)).toEqual({ state: "none" });
    expect(await readManifestState(store, folderOnly)).toEqual({ state: "none" });
    expect(await readManifestState(store, invalid)).toEqual({ state: "invalid" });
    expect(await readManifestState(store, refused)).toEqual({ state: "unreadable" });
  });

  it("lets a time-out or abort and a failed listing through", async () => {
    const store = new MemoryDriveStore();
    const slow = await addRun(store, "daily", "2026-12-03", makeManifest({ runId: "2026-12-03" }));
    const slowId = (await store.list(slow)).find((e) => e.name === "manifest.json")!.id;
    const timeout = Object.assign(new Error("timed out"), { code: "ETIMEDOUT" });
    const realDownload = store.download.bind(store);
    vi.spyOn(store, "download").mockImplementation(async (id) => {
      if (id === slowId) throw timeout;
      return realDownload(id);
    });
    await expect(readManifestState(store, slow)).rejects.toBe(timeout);

    const outage = new Error("Drive is down");
    vi.spyOn(store, "list").mockRejectedValue(outage);
    await expect(readManifestState(store, slow)).rejects.toBe(outage);
  });

  it("readManifestOrNull answers null for everything but ok", async () => {
    const store = new MemoryDriveStore();
    const invalid = await addRun(store, "daily", "2026-11-30", "not json");
    expect(await readManifestOrNull(store, invalid)).toBeNull();
  });
});
