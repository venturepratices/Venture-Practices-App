import { createHash } from "node:crypto";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PipedriveError, type PageToken, type PipedriveClient } from "@/lib/sales/pipedrive/client";

// The file pull end to end with a fake Pipedrive, a fake Blob store and an in-memory
// database. Nothing reaches a real store, network or database.

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));

const blob = {
  put: vi.fn<(pathname: string, body: unknown, options: Record<string, unknown>) => Promise<unknown>>(),
  del: vi.fn<(pathname: string) => Promise<void>>(),
};
vi.mock("@vercel/blob", () => blob);

type Row = Record<string, unknown>;
type RunRow = {
  id: string;
  status: string;
  cursor: unknown;
  counts: Row;
  issues: unknown[];
  startedById: string;
  startedAt: Date;
  updatedAt: Date;
  finishedAt: Date | null;
};

const db = {
  runs: [] as RunRow[],
  files: [] as Row[],
  people: [] as Row[],
  history: [] as Row[],
  activities: [] as Row[],
  notes: [] as Row[],
  orgs: [] as Row[],
  clock: 1_000,
};

const inList = (where: { pipedriveId?: { in: number[] } } | undefined, value: unknown) =>
  !where?.pipedriveId || where.pipedriveId.in.includes(value as number);

const prismaFake = {
  salesFilePullRun: {
    findUnique: async (a: { where: { id: string } }) => db.runs.find((r) => r.id === a.where.id) ?? null,
    findFirst: async (a: { where?: { status?: string } } = {}) => [...db.runs].reverse().find((r) => !a.where?.status || r.status === a.where.status) ?? null,
    create: async (a: { data: Partial<RunRow> }) => {
      const run: RunRow = {
        id: `run${db.runs.length + 1}`,
        status: "RUNNING",
        cursor: null,
        counts: {},
        issues: [],
        startedById: "admin",
        startedAt: new Date(0),
        updatedAt: new Date(0),
        finishedAt: null,
        ...a.data,
      };
      db.runs.push(run);
      return { id: run.id };
    },
    updateMany: async (a: { where: { id: string; status: string; updatedAt: Date }; data: Partial<RunRow> }) => {
      const run = db.runs.find((r) => r.id === a.where.id && r.status === a.where.status && r.updatedAt.getTime() === a.where.updatedAt.getTime());
      if (!run) return { count: 0 };
      Object.assign(run, structuredClone(a.data));
      return { count: 1 };
    },
  },
  salesFile: {
    findMany: async (a: { where: { pipedriveId?: { in: number[] } } }) => db.files.filter((f) => inList(a.where, f.pipedriveId)).map((f) => ({ pipedriveId: f.pipedriveId })),
    create: async (a: { data: Row }) => {
      if (db.files.some((f) => f.pipedriveId === a.data.pipedriveId)) throw Object.assign(new Error("unique"), { code: "P2002" });
      db.files.push({ ...a.data });
      return { id: `file${db.files.length}` };
    },
  },
  salesPerson: { findMany: async (a: { where: { pipedriveId?: { in: number[] } } }) => db.people.filter((p) => inList(a.where, p.pipedriveId)) },
  salesHistoryEntry: { findMany: async (a: { where: { pipedriveId: { in: string[] } } }) => db.history.filter((h) => a.where.pipedriveId.in.includes(h.pipedriveId as string)) },
  salesActivity: { findMany: async (a: { where: { pipedriveId: { in: number[] } } }) => db.activities.filter((h) => a.where.pipedriveId.in.includes(h.pipedriveId as number)) },
  salesNote: { findMany: async (a: { where: { pipedriveId: { in: number[] } } }) => db.notes.filter((h) => a.where.pipedriveId.in.includes(h.pipedriveId as number)) },
  salesOrganization: { findMany: async (a: { where: { pipedriveId?: { in: number[] } } }) => db.orgs.filter((o) => inList(a.where, o.pipedriveId)) },
};
vi.mock("@/lib/prisma", () => ({ prisma: prismaFake }));

const { continueFilePull, startFilePull, loadLatestPullRun } = await import("@/lib/sales/pipedrive/file-pull");

const ascii = (text: string) => Uint8Array.from(text, (c) => c.charCodeAt(0));
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** A fake Pipedrive: a file list served 100 at a time by offset, and downloads from `bytesById`. */
function fakePipedrive(list: Row[], bytesById: Record<number, Uint8Array | PipedriveError>) {
  const download = vi.fn(async (path: string) => {
    const id = Number(/\/v1\/files\/(\d+)\/download/.exec(path)?.[1]);
    const served = bytesById[id];
    if (served instanceof PipedriveError) throw served;
    if (!served) throw new PipedriveError(404, "gone");
    return { bytes: served, contentType: "application/pdf" };
  });
  const client: PipedriveClient = {
    pages: () => {
      throw new Error("not used");
    },
    async *pageBatches<T>(_p: string, opts: { resumeAt?: PageToken } = {}) {
      let start = opts.resumeAt && "start" in opts.resumeAt ? opts.resumeAt.start : 0;
      for (;;) {
        const items = list.slice(start, start + 100) as T[];
        const next = start + 100 < list.length ? start + 100 : null;
        yield { items, resumeAt: next === null ? null : { start: next } };
        if (next === null) return;
        start = next;
      }
    },
    download,
  };
  return { client, download };
}

const file = (id: number, extra: Row = {}) => ({ id, name: `file${id}.pdf`, person_id: 5, add_time: "2025-03-01 10:00:00", active_flag: true, ...extra });

async function runToEnd(client: PipedriveClient, runId?: string) {
  const id = runId ?? (await startFilePull("admin")).runId;
  let last = await continueFilePull({ runId: id, client, deadline: new Date(Date.now() + 60_000) });
  for (let guard = 0; !last.done && !last.paused && guard < 10; guard++) {
    last = await continueFilePull({ runId: id, client, deadline: new Date(Date.now() + 60_000) });
  }
  return { id, last };
}

beforeEach(() => {
  vi.stubEnv("BLOB_READ_WRITE_TOKEN", "test-token");
  vi.stubEnv("BLOB_STORE_ID", "");
  blob.put.mockReset().mockResolvedValue({});
  blob.del.mockReset().mockResolvedValue(undefined);
  db.runs = [];
  db.files = [];
  db.history = [];
  db.activities = [];
  db.notes = [];
  db.people = [{ id: "p5", pipedriveId: 5, ownerId: "m1", mergedIntoId: null }];
  db.orgs = [{ id: "o8", pipedriveId: 8, ownerId: "m2", mergedIntoId: null }];
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("the file pull", () => {
  it("happy path: pulls one person file into the store, writes the row, and finishes with a manifest", async () => {
    const bytes = ascii("%PDF-1.7 hello");
    const { client, download } = fakePipedrive([file(101)], { 101: bytes });

    const { last } = await runToEnd(client);

    expect(last.done).toBe(true);
    expect(download).toHaveBeenCalledWith("/v1/files/101/download");
    expect(blob.put).toHaveBeenCalledTimes(1);
    const [pathname, body, options] = blob.put.mock.calls[0];
    expect(pathname).toMatch(/^sales-files\/[0-9a-f-]{36}\.pdf$/);
    expect((body as Buffer).equals(Buffer.from(bytes))).toBe(true);
    expect(options).toEqual({ access: "private", addRandomSuffix: false, allowOverwrite: false, contentType: "application/pdf" });

    expect(db.files).toHaveLength(1);
    expect(db.files[0]).toMatchObject({
      name: "file101.pdf",
      contentType: "application/pdf",
      sizeBytes: bytes.byteLength,
      sha256: sha256(bytes),
      uploadedById: "m1",
      personId: "p5",
      organizationId: null,
      orphan: false,
      pipedriveId: 101,
    });
    expect(db.files[0].dealId).toBeNull();
    expect((db.files[0].finalConfirmedAt as Date).toISOString()).toBe("2025-03-01T10:00:00.000Z");

    const manifest = await loadLatestPullRun();
    expect(manifest).toMatchObject({ status: "DONE", total: 1, seen: 1, pulled: 1, skipped: 0, errors: 0 });
    expect(manifest?.finishedAt).not.toBeNull();
  });

  it("is idempotent: running it twice never pulls a file twice", async () => {
    const { client, download } = fakePipedrive([file(101), file(102, { person_id: null, org_id: 8 })], {
      101: ascii("%PDF-a"),
      102: ascii("%PDF-b"),
    });

    await runToEnd(client);
    expect(db.files).toHaveLength(2);
    expect(db.files[1]).toMatchObject({ organizationId: "o8", personId: null, uploadedById: "m2" });

    await runToEnd(client);
    expect(db.files).toHaveLength(2);
    expect(blob.put).toHaveBeenCalledTimes(2);
    expect(download).toHaveBeenCalledTimes(2);
    const second = await loadLatestPullRun();
    expect(second).toMatchObject({ status: "DONE", pulled: 0, seen: 2 });
    expect(second?.counts["skip.already-pulled"]).toBe(2);
  });

  it("starting twice while one is running picks up the same run", async () => {
    const first = await startFilePull("admin");
    const again = await startFilePull("admin");
    expect(again).toEqual({ runId: first.runId, resumed: true });
    expect(db.runs).toHaveLength(1);
  });

  it("saves a file with no person, organization or deal as an orphan, and never pulls it twice", async () => {
    const bytes = ascii("%PDF-orphan");
    const { client, download } = fakePipedrive([file(300, { person_id: null, name: "Loose.pdf" })], { 300: bytes });

    const { id } = await runToEnd(client);

    expect(db.files).toHaveLength(1);
    expect(db.files[0]).toMatchObject({
      name: "Loose.pdf",
      orphan: true,
      personId: null,
      organizationId: null,
      dealId: null,
      leadId: null,
      pipedriveId: 300,
      uploadedById: "admin",
    });
    const run = (await loadLatestPullRun())!;
    expect(run).toMatchObject({ pulled: 1, orphans: 1, skipped: 0, errors: 0 });
    expect(run.issues).toHaveLength(0);

    const again = await startFilePull("admin");
    await runToEnd(client, again.runId);
    expect(download).toHaveBeenCalledTimes(1);
    expect(db.files).toHaveLength(1);
  });

  it("attaches an email-only file to the matching email's deal, and an activity-only file to the activity's person", async () => {
    db.history = [{ pipedriveId: "email:77", personId: null, organizationId: null, dealId: "d1", leadId: null }];
    db.activities = [{ pipedriveId: 55, personId: "p5", dealId: null, leadId: null }];
    const list = [
      file(401, { person_id: null, email_message_id: 77 }),
      file(402, { person_id: null, activity_id: 55 }),
      file(403, { person_id: null, email_message_id: 99 }),
    ];
    const { client } = fakePipedrive(list, { 401: ascii("%PDF-a"), 402: ascii("%PDF-b"), 403: ascii("%PDF-c") });

    await runToEnd(client);

    const byId = (id: number) => db.files.find((f) => f.pipedriveId === id)!;
    expect(byId(401)).toMatchObject({ dealId: "d1", orphan: false, sourceRef: "email:77" });
    expect(byId(402)).toMatchObject({ personId: "p5", dealId: null, orphan: false, sourceRef: "activity:55" });
    expect(byId(403)).toMatchObject({ orphan: true, dealId: null, sourceRef: "email:99" });
    expect((await loadLatestPullRun())!).toMatchObject({ pulled: 3, orphans: 1 });
  });

  it("skips deal files, Google Drive links and over-25-MB files, naming the ones the team must handle", async () => {
    const list = [
      file(1, { deal_id: 9 }),
      file(2, { remote_location: "googledocs", name: "Drive plan" }),
      file(3, { file_size: 26 * 1024 * 1024, name: "Huge.zip" }),
      file(4, { active_flag: false }),
      file(6),
    ];
    const { client, download } = fakePipedrive(list, { 6: ascii("%PDF-ok") });

    const { last } = await runToEnd(client);

    expect(last.done).toBe(true);
    expect(download).toHaveBeenCalledTimes(1);
    expect(db.files.map((f) => f.pipedriveId)).toEqual([6]);
    const run = (await loadLatestPullRun())!;
    expect(run).toMatchObject({ seen: 5, pulled: 1, skipped: 4, errors: 0 });
    expect(run.counts).toMatchObject({ "skip.on-deal-or-lead": 1, "skip.linked-drive": 1, "skip.too-big": 1, "skip.deleted": 1 });
    const messages = run.issues.map((i) => i.message);
    expect(messages.some((m) => m.includes('"Drive plan"') && m.includes("Google Drive"))).toBe(true);
    expect(messages.some((m) => m.includes('"Huge.zip"') && m.includes("25 MB"))).toBe(true);
    // Deleted and deal files are normal: no alert line for them.
    expect(messages).toHaveLength(2);
  });

  it("takes any type and a file bigger than the old 4 MB limit", async () => {
    const big = new Uint8Array(6 * 1024 * 1024).fill(7);
    const { client } = fakePipedrive([file(1, { name: "Scan.TIFF", file_size: big.byteLength })], { 1: big });
    // Pipedrive's download says nothing useful; the name's ending is kept.
    await runToEnd(client);
    expect(db.files).toHaveLength(1);
    expect(db.files[0]).toMatchObject({ sizeBytes: big.byteLength, name: "Scan.TIFF" });
    expect(blob.put.mock.calls[0][0]).toMatch(/\.tiff$/);
  });

  it("reports a failed download as an error and carries on with the rest", async () => {
    const { client } = fakePipedrive([file(1, { name: "Broken.pdf" }), file(2)], { 2: ascii("%PDF-ok") });
    const { last } = await runToEnd(client);
    expect(last.done).toBe(true);
    const run = (await loadLatestPullRun())!;
    expect(run).toMatchObject({ pulled: 1, errors: 1, status: "DONE" });
    expect(run.issues.some((i) => i.message.includes('"Broken.pdf"'))).toBe(true);
    // Nothing half saved for the failed file.
    expect(db.files.map((f) => f.pipedriveId)).toEqual([2]);
  });

  it("pauses on a rate limit, keeps its place, and finishes on the next call", async () => {
    const list = [file(1), file(2)];
    const served: Record<number, Uint8Array | PipedriveError> = { 1: ascii("%PDF-1"), 2: new PipedriveError(429, "slow down") };
    const { client } = fakePipedrive(list, served);

    const id = (await startFilePull("admin")).runId;
    const first = await continueFilePull({ runId: id, client, deadline: new Date(Date.now() + 60_000) });
    expect(first).toMatchObject({ done: false, paused: true });
    expect(db.files.map((f) => f.pipedriveId)).toEqual([1]);
    expect((db.runs[0].cursor as { start: number }).start).toBe(1);

    served[2] = ascii("%PDF-2");
    const second = await continueFilePull({ runId: id, client, deadline: new Date(Date.now() + 60_000) });
    expect(second.done).toBe(true);
    expect(db.files.map((f) => f.pipedriveId)).toEqual([1, 2]);
    expect(await loadLatestPullRun()).toMatchObject({ pulled: 2, status: "DONE" });
  });

  it("fails the run in plain words when Pipedrive refuses the list, without the token", async () => {
    const client: PipedriveClient = {
      pages: () => {
        throw new Error("not used");
      },
      async *pageBatches() {
        throw new PipedriveError(401, "Pipedrive request failed (HTTP 401) for /v1/files: Pipedrive did not accept the API token.");
      },
      download: vi.fn(),
    };
    const id = (await startFilePull("admin")).runId;
    const result = await continueFilePull({ runId: id, client, deadline: new Date(Date.now() + 60_000) });
    expect(result.done).toBe(true);
    const run = (await loadLatestPullRun())!;
    expect(run.status).toBe("FAILED");
    expect(run.issues[0].message).toContain("did not accept the API token");
  });

  it("stops with one issue, not one per file, when file storage is not set up", async () => {
    vi.stubEnv("BLOB_READ_WRITE_TOKEN", "");
    const { client, download } = fakePipedrive([file(1), file(2), file(3)], { 1: ascii("%PDF"), 2: ascii("%PDF"), 3: ascii("%PDF") });
    await runToEnd(client);
    expect(download).not.toHaveBeenCalled();
    const run = (await loadLatestPullRun())!;
    expect(run.status).toBe("FAILED");
    expect(run.issues).toHaveLength(1);
    expect(run.issues[0].message).toMatch(/File storage is not set up/);
  });

  it("keeps the stored copy out of the database if the row cannot be saved, and removes it", async () => {
    const { client } = fakePipedrive([file(1)], { 1: ascii("%PDF-1") });
    const create = vi.spyOn(prismaFake.salesFile, "create").mockRejectedValueOnce(new Error("db down with secret name"));
    const logs = vi.spyOn(console, "error").mockImplementation(() => {});
    await runToEnd(client);
    expect(create).toHaveBeenCalled();
    expect(blob.del).toHaveBeenCalledTimes(1);
    expect(await loadLatestPullRun()).toMatchObject({ pulled: 0, errors: 1 });
    // Fixed log lines only: no file name, no error text, no token.
    const text = logs.mock.calls.flat().map(String).join("\n");
    expect(text).not.toContain("file1");
    expect(text).not.toContain("secret name");
    expect(text).not.toContain("test-token");
  });

  it("walks more than one page (250 files) and counts the total up front", async () => {
    const list = Array.from({ length: 250 }, (_, i) => file(i + 1, { deal_id: 3 }));
    const { client } = fakePipedrive(list, {});
    const { id } = await runToEnd(client);
    expect(db.runs.find((r) => r.id === id)).toMatchObject({ status: "DONE" });
    expect(await loadLatestPullRun()).toMatchObject({ total: 250, seen: 250, skipped: 250 });
  });
});
