import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getDriveConfig, type DriveConfig } from "@/lib/drive/config";
import * as sharedErrors from "@/lib/drive/errors";
import { createGoogleDriveStore, DriveAccessError, DriveIntegrityError, type DriveRawRequest, type DriveRawResponse } from "@/lib/drive/google-store";

import { driveError, FOLDER_MIME, makeFakeDrive, type Params } from "./google-fake";
import { describeDriveStoreContract, seedViaWrites } from "./store-contract";

// The real googleapis library is only loaded when no fake Drive is injected. These
// tests stand in for it, to see how the store signs in and sends raw requests.
const mocks = vi.hoisted(() => ({
  jwtOptions: [] as Record<string, unknown>[],
  jwtInstances: [] as object[],
  driveOptions: [] as Record<string, unknown>[],
  authRequests: [] as Params[],
  drive: null as unknown,
  respond: null as null | ((options: Params) => Promise<unknown>),
}));

vi.mock("googleapis", () => {
  class JWT {
    constructor(options: Record<string, unknown>) {
      mocks.jwtOptions.push(options);
      mocks.jwtInstances.push(this);
    }
    async request(options: Params): Promise<unknown> {
      mocks.authRequests.push(options);
      if (!mocks.respond) throw new Error("no answer prepared for the mocked JWT.request");
      return mocks.respond(options);
    }
  }
  return {
    google: {
      auth: { JWT },
      drive: (options: Record<string, unknown>) => {
        mocks.driveOptions.push(options);
        return mocks.drive;
      },
    },
  };
});

// Every value here is fake.
const CLIENT_EMAIL = "backup-bot@fake-project.iam.gserviceaccount.com";
const FAKE_KEY_BODY = "FAKE-DISTINCTIVE-KEY-BODY-9f3a7c1e";
const FAKE_PRIVATE_KEY = `-----BEGIN PRIVATE KEY-----\n${FAKE_KEY_BODY}\n-----END PRIVATE KEY-----\n`;
const ROOT_ID = "fake-root-folder-id";

const md5Hex = (b: Buffer): string => createHash("md5").update(b).digest("hex");

function makeConfig(env: Record<string, string> = {}): DriveConfig {
  const config = getDriveConfig({
    GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON: JSON.stringify({ type: "service_account", client_email: CLIENT_EMAIL, private_key: FAKE_PRIVATE_KEY }),
    GOOGLE_DRIVE_BACKUP_FOLDER_ID: ROOT_ID,
    ...env,
  });
  if (!config) throw new Error("test config should not be null");
  return config;
}

/** A store on top of a fresh fake Drive. `sleeps` records every backoff delay the store asked for. */
function setup(
  opts: {
    maxPageSize?: number;
    config?: DriveConfig;
    fakeRootId?: string;
    /** Puts a wrapper around the fake's raw HTTP, to observe or tamper with resumable requests. */
    wrapRequest?: (inner: (req: DriveRawRequest) => Promise<DriveRawResponse>) => (req: DriveRawRequest) => Promise<DriveRawResponse>;
  } = {}
) {
  const fake = makeFakeDrive({ rootId: opts.fakeRootId ?? ROOT_ID, maxPageSize: opts.maxPageSize });
  const sleeps: number[] = [];
  const store = createGoogleDriveStore(opts.config ?? makeConfig(), {
    drive: fake.drive,
    request: opts.wrapRequest ? opts.wrapRequest(fake.request) : fake.request,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });
  return { fake, store, sleeps };
}

/**
 * What gaxios 7 really throws when a request times out (checked on Node 24 against a server that never answers):
 * no code, no status, the message "The operation was aborted.", and a cause that is an AbortError, not a DOMException.
 */
function realTimeoutError(): Error {
  const cause = Object.assign(new Error("The operation was aborted."), { name: "AbortError", type: "aborted" });
  return Object.assign(new Error("The operation was aborted.", { cause }), { code: undefined, status: undefined });
}

async function readAll(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk as Uint8Array));
  return Buffer.concat(chunks);
}

describeDriveStoreContract("GoogleDriveStore over a fake Drive", () => {
  const { store } = setup();
  return { store, writable: true, seed: (tree) => seedViaWrites(store, tree) };
});

describe("GoogleDriveStore basics", () => {
  it("uses the configured folder id as its root", () => {
    const { store } = setup();
    expect(store.rootId).toBe(ROOT_ID);
  });

  it("passes supportsAllDrives: true on every Drive call, and includeItemsFromAllDrives on list", async () => {
    const { fake, store } = setup();
    const folder = await store.ensureFolder(store.rootId, "daily");
    const created = await store.upload(folder, "a.txt", Buffer.from("one"));
    await store.upload(folder, "a.txt", Buffer.from("two"));
    await store.list(folder);
    await store.download(created.id);
    await readAll(await store.openStream(created.id));
    await store.copy(created.id, store.rootId, "a-copy.txt");
    await store.capabilities();
    await store.checkWritable();
    await store.trash(created.id);

    expect(fake.calls.length).toBeGreaterThan(10);
    for (const call of fake.calls) expect(call.params.supportsAllDrives, call.method).toBe(true);
    for (const call of fake.callsTo("files.list")) expect(call.params.includeItemsFromAllDrives).toBe(true);
    for (const raw of fake.rawCalls) expect(raw.request.params?.supportsAllDrives ?? true).toBe(true);
  });

  it("switches off googleapis's own retry on every call, so the store's retry is the only one", async () => {
    const { fake, store } = setup();
    const folder = await store.ensureFolder(store.rootId, "daily");
    const created = await store.upload(folder, "a.txt", Buffer.from("one"));
    await store.upload(folder, "a.txt", Buffer.from("two"));
    await store.list(folder);
    await readAll(await store.openStream(created.id));
    await store.copy(created.id, store.rootId, "a-copy.txt");
    await store.capabilities();
    await store.trash(created.id);

    expect(fake.calls.length).toBeGreaterThan(10);
    for (const call of fake.calls) expect(call.options?.retry, call.method).toBe(false);
  });

  it("gives every googleapis call a 30 s timeout, a server-side copy 120 s, and a streamed download none (it is bounded to headers instead)", async () => {
    const { fake, store } = setup();
    const folder = await store.ensureFolder(store.rootId, "daily");
    const created = await store.upload(folder, "a.txt", Buffer.from("one"));
    await store.upload(folder, "a.txt", Buffer.from("two"));
    await store.list(folder);
    await readAll(await store.openStream(created.id));
    await store.copy(created.id, store.rootId, "a-copy.txt");
    await store.capabilities();
    await store.trash(created.id);

    expect(fake.calls.length).toBeGreaterThan(10);
    for (const call of fake.calls) {
      const label = `${call.method} ${String(call.params.alt ?? "")}`;
      if (call.params.alt === "media") {
        // gaxios's `timeout` also cuts the body read, so a download carries a signal (time to headers) and no timeout.
        expect(call.options, label).not.toHaveProperty("timeout");
        expect(call.options?.signal, label).toBeInstanceOf(AbortSignal);
      } else {
        expect(call.options?.timeout, label).toBe(call.method === "files.copy" ? 120_000 : 30_000);
      }
    }
  });

  it("never calls files.delete, even when it trashes", async () => {
    const { fake, store } = setup();
    const file = await store.upload(store.rootId, "x.txt", Buffer.from("x"));
    await store.trash(file.id);
    expect(fake.callsTo("files.delete")).toEqual([]);
  });

  it("trash sets trashed: true with files.update", async () => {
    const { fake, store } = setup();
    const file = await store.upload(store.rootId, "x.txt", Buffer.from("x"));
    await store.trash(file.id);

    const trashCall = fake.callsTo("files.update").find((c) => c.params.requestBody?.trashed !== undefined);
    expect(trashCall?.params.fileId).toBe(file.id);
    expect(trashCall?.params.requestBody).toEqual({ trashed: true });
    expect(fake.isTrashed(file.id)).toBe(true);
  });
});

describe("GoogleDriveStore.list", () => {
  it("pages through nextPageToken until every entry is read", async () => {
    const { fake, store } = setup({ maxPageSize: 2 });
    for (let i = 1; i <= 5; i++) fake.addFile(ROOT_ID, `file-${i}.txt`, Buffer.from(String(i)));

    const entries = await store.list(store.rootId);

    expect(entries.map((e) => e.name).sort()).toEqual(["file-1.txt", "file-2.txt", "file-3.txt", "file-4.txt", "file-5.txt"]);
    const listCalls = fake.callsTo("files.list");
    expect(listCalls).toHaveLength(3);
    expect(listCalls.map((c) => c.params.pageToken)).toEqual([undefined, "2", "4"]);
    for (const call of listCalls) expect(call.params.pageSize).toBe(1000);
  });

  it("asks for a query on the folder, hiding trashed entries, and for the fields it needs", async () => {
    const { fake, store } = setup();
    await store.list(store.rootId);
    const call = fake.callsTo("files.list")[0];
    expect(call.params.q).toBe(`'${ROOT_ID}' in parents and trashed = false`);
    expect(call.params.fields).toBe("files(id,name,mimeType,size,md5Checksum,modifiedTime,appProperties),nextPageToken");
  });

  it("reports sizes as numbers, folders without size or md5, and the real md5", async () => {
    const { store } = setup();
    await store.ensureFolder(store.rootId, "sub");
    await store.upload(store.rootId, "f.bin", Buffer.from([1, 2, 3]), { appProperties: { kind: "x" } });
    const entries = await store.list(store.rootId);
    const file = entries.find((e) => e.name === "f.bin")!;
    expect(file).toMatchObject({ isFolder: false, size: 3, md5: md5Hex(Buffer.from([1, 2, 3])), appProperties: { kind: "x" } });
    expect(entries.find((e) => e.name === "sub")).toMatchObject({ isFolder: true, size: null, md5: null, appProperties: {} });
  });
});

describe("GoogleDriveStore.upload", () => {
  it("creates a new file with the name, parent, mime type and properties it was given", async () => {
    const { fake, store } = setup();
    const folder = await store.ensureFolder(store.rootId, "daily");
    await store.upload(folder, "manifest.json", Buffer.from("{}"), { mimeType: "application/json", appProperties: { runId: "2026-12-03" } });

    const create = fake.callsTo("files.create").find((c) => c.params.requestBody.name === "manifest.json")!;
    expect(create.params.requestBody).toEqual({ name: "manifest.json", parents: [folder], mimeType: "application/json", appProperties: { runId: "2026-12-03" } });
    expect(create.params.media.mimeType).toBe("application/json");
  });

  it("replaces a same-name file with files.update, never delete then create, so a Contributor can do it", async () => {
    const { fake, store } = setup();
    fake.rights.canTrash = false;
    const first = await store.upload(store.rootId, "same.txt", Buffer.from("first version"));
    const creates = fake.callsTo("files.create").length;
    const second = await store.upload(store.rootId, "same.txt", Buffer.from("v2"));

    expect(second.id).toBe(first.id);
    expect(fake.callsTo("files.create")).toHaveLength(creates);
    const update = fake.callsTo("files.update").at(-1)!;
    expect(update.params.fileId).toBe(first.id);
    expect(fake.callsTo("files.delete")).toEqual([]);
    expect(fake.liveFiles().map((f) => [f.path, f.bytes.toString()])).toEqual([["same.txt", "v2"]]);
  });

  it("replaces appProperties as a whole, like the other stores, by clearing keys that are no longer given", async () => {
    const { store } = setup();
    await store.upload(store.rootId, "tagged.json", Buffer.from("{}"), { appProperties: { runId: "1", kind: "manifest" } });
    await store.upload(store.rootId, "tagged.json", Buffer.from("{}"), { appProperties: { runId: "2" } });
    const listed = (await store.list(store.rootId)).find((e) => e.name === "tagged.json")!;
    expect(listed.appProperties).toEqual({ runId: "2" });
  });

  it("finds an existing file even when the name has a single quote or a backslash", async () => {
    const { fake, store } = setup();
    const name = "it's a \\ file.json";
    const first = await store.upload(store.rootId, name, Buffer.from("1"));
    const second = await store.upload(store.rootId, name, Buffer.from("22"));
    expect(second.id).toBe(first.id);
    expect(fake.liveFiles().map((f) => f.path)).toEqual([name]);
  });

  it("does not mistake a folder of the same name for the file to replace", async () => {
    const { fake, store } = setup();
    fake.addFolder(ROOT_ID, "clash");
    const file = await store.upload(store.rootId, "clash", Buffer.from("data"));
    expect(file.isFolder).toBe(false);
    expect(fake.liveFiles().map((f) => f.path)).toEqual(["clash"]);
  });

  it("only matches the exact name, not one that differs by case", async () => {
    const { fake, store } = setup();
    fake.addFile(ROOT_ID, "Manifest.json", Buffer.from("old"));
    await store.upload(store.rootId, "manifest.json", Buffer.from("new"));
    expect(fake.liveFiles().map((f) => f.path).sort()).toEqual(["Manifest.json", "manifest.json"]);
  });
});

describe("GoogleDriveStore reading", () => {
  it("opens a stream with alt: media and downloads by buffering it", async () => {
    const { fake, store } = setup();
    const bytes = Buffer.from([0, 255, 128, 10, 13]);
    const file = await store.upload(store.rootId, "b.bin", bytes);

    expect((await readAll(await store.openStream(file.id))).equals(bytes)).toBe(true);
    expect((await store.download(file.id)).equals(bytes)).toBe(true);
    const mediaCalls = fake.callsTo("files.get").filter((c) => c.params.alt === "media");
    expect(mediaCalls).toHaveLength(2);
    for (const call of mediaCalls) expect(call.params.fileId).toBe(file.id);
  });
});

describe("GoogleDriveStore.ensureFolder", () => {
  it("creates a folder with the folder mime type under the parent, once", async () => {
    const { fake, store } = setup();
    const id = await store.ensureFolder(store.rootId, "daily");
    await store.ensureFolder(store.rootId, "daily");
    const creates = fake.callsTo("files.create");
    expect(creates).toHaveLength(1);
    expect(creates[0].params.requestBody).toEqual({ name: "daily", mimeType: FOLDER_MIME, parents: [ROOT_ID] });
    expect(id).toMatch(/^fake-/);
  });

  it("ignores a plain file with the same name", async () => {
    const { fake, store } = setup();
    fake.addFile(ROOT_ID, "daily", Buffer.from("not a folder"));
    const id = await store.ensureFolder(store.rootId, "daily");
    expect(fake.callsTo("files.create")).toHaveLength(1);
    expect((await store.list(store.rootId)).filter((e) => e.name === "daily")).toHaveLength(2);
    expect((await store.list(store.rootId)).find((e) => e.id === id)?.isFolder).toBe(true);
  });

  it("uses the oldest folder when duplicates exist, so every caller agrees", async () => {
    const { fake, store } = setup();
    const oldest = fake.addFolder(ROOT_ID, "daily");
    fake.addFolder(ROOT_ID, "daily");
    expect(await store.ensureFolder(store.rootId, "daily")).toBe(oldest);
  });
});

describe("GoogleDriveStore.capabilities", () => {
  it("maps canAddChildren and canTrashChildren of the root folder, asking only for those", async () => {
    const { fake, store } = setup();
    fake.rights.canTrash = false;
    expect(await store.capabilities()).toEqual({ canAdd: true, canTrash: false });

    const call = fake.callsTo("files.get")[0];
    expect(call.params).toMatchObject({ fileId: ROOT_ID, fields: "capabilities(canAddChildren,canTrashChildren)", supportsAllDrives: true });
  });

  it("maps each flag separately and caches nothing", async () => {
    const { fake, store } = setup();
    expect(await store.capabilities()).toEqual({ canAdd: true, canTrash: true });
    fake.rights.canAdd = false;
    fake.rights.canTrash = false;
    expect(await store.capabilities()).toEqual({ canAdd: false, canTrash: false });
    fake.rights.canAdd = true;
    expect(await store.capabilities()).toEqual({ canAdd: true, canTrash: false });
    expect(fake.callsTo("files.get")).toHaveLength(3);
  });
});

describe("GoogleDriveStore.checkWritable", () => {
  it("uploads a 1 byte .write-probe and trashes it when the role can trash", async () => {
    const { fake, store } = setup();
    await store.checkWritable();

    const create = fake.callsTo("files.create").find((c) => c.params.requestBody.name === ".write-probe")!;
    expect(create.params.requestBody.parents).toEqual([ROOT_ID]);
    expect(fake.liveFiles()).toEqual([]);
    expect(fake.callsTo("files.update").some((c) => c.params.requestBody?.trashed === true)).toBe(true);
  });

  it("leaves the probe in place for a Contributor, and a second probe updates it in place", async () => {
    const { fake, store } = setup();
    fake.rights.canTrash = false;
    await store.checkWritable();
    await store.checkWritable();

    const live = fake.liveFiles();
    expect(live.map((f) => [f.path, f.bytes.length])).toEqual([[".write-probe", 1]]);
    expect(fake.callsTo("files.create").filter((c) => c.params.requestBody.name === ".write-probe")).toHaveLength(1);
    expect(fake.callsTo("files.update").some((c) => c.params.requestBody?.trashed === true)).toBe(false);
  });
});

describe("GoogleDriveStore.copy", () => {
  it("returns the existing destination file unchanged when it already has the same md5", async () => {
    const { fake, store } = setup();
    const src = await store.upload(store.rootId, "src.txt", Buffer.from("same bytes"));
    const dst = await store.ensureFolder(store.rootId, "dst");
    const existing = await store.upload(dst, "target.txt", Buffer.from("same bytes"));

    const result = await store.copy(src.id, dst, "target.txt");

    expect(result.id).toBe(existing.id);
    expect(fake.callsTo("files.copy")).toHaveLength(0);
    expect(fake.callsTo("files.update").some((c) => c.params.requestBody?.trashed === true)).toBe(false);
  });

  it("trashes a different same-name file, then copies, when the role can trash", async () => {
    const { fake, store } = setup();
    const src = await store.upload(store.rootId, "src.txt", Buffer.from("fresh"));
    const dst = await store.ensureFolder(store.rootId, "dst");
    const stale = await store.upload(dst, "target.txt", Buffer.from("stale"));

    const copied = await store.copy(src.id, dst, "target.txt");

    expect(fake.isTrashed(stale.id)).toBe(true);
    expect(copied.id).not.toBe(stale.id);
    expect(copied.md5).toBe(md5Hex(Buffer.from("fresh")));
    expect(fake.liveFiles().filter((f) => f.path === "dst/target.txt")).toHaveLength(1);
  });

  it("copies the source's appProperties along, with the destination name and parent", async () => {
    const { fake, store } = setup();
    const src = await store.upload(store.rootId, "src.json", Buffer.from("{}"), { appProperties: { runId: "2026-12-03" } });
    const dst = await store.ensureFolder(store.rootId, "monthly");

    const copied = await store.copy(src.id, dst, "manifest.json");

    expect(copied.appProperties).toEqual({ runId: "2026-12-03" });
    expect(fake.callsTo("files.copy")[0].params.requestBody).toEqual({ name: "manifest.json", parents: [dst], appProperties: { runId: "2026-12-03" } });
  });
});

describe("GoogleDriveStore retry", () => {
  it("retries a 429 and then succeeds, waiting 500 ms first", async () => {
    const { fake, store, sleeps } = setup();
    fake.failNext("files.list", driveError(429, "rateLimitExceeded"));

    await expect(store.list(store.rootId)).resolves.toEqual([]);

    expect(fake.callsTo("files.list")).toHaveLength(2);
    expect(sleeps).toEqual([500]);
  });

  it("gives up after 3 attempts, backing off 500 then 1000 ms, and throws the last error", async () => {
    const { fake, store, sleeps } = setup();
    const last = driveError(503, "backendError", "third failure");
    fake.failNext("files.list", driveError(503, "backendError"), driveError(503, "backendError"), last);

    await expect(store.list(store.rootId)).rejects.toBe(last);

    expect(fake.callsTo("files.list")).toHaveLength(3);
    expect(sleeps).toEqual([500, 1000]);
  });

  it.each([
    [429, "rateLimitExceeded"],
    [500, "backendError"],
    [502, "backendError"],
    [503, "backendError"],
    [504, "backendError"],
    [403, "rateLimitExceeded"],
    [403, "userRateLimitExceeded"],
  ])("retries HTTP %i (%s)", async (status, reason) => {
    const { fake, store, sleeps } = setup();
    fake.failNext("files.list", driveError(status, reason));
    await expect(store.list(store.rootId)).resolves.toEqual([]);
    expect(sleeps).toEqual([500]);
  });

  it.each([
    [400, "badRequest"],
    [401, "authError"],
    [404, "notFound"],
    [409, "conflict"],
    [403, "dailyLimitExceeded"],
    [403, "forbidden"],
    [403, "storageQuotaExceeded"],
  ])("does not retry HTTP %i (%s)", async (status, reason) => {
    const { fake, store, sleeps } = setup();
    fake.failNext("files.list", driveError(status, reason));
    await expect(store.list(store.rootId)).rejects.toThrow();
    expect(fake.callsTo("files.list")).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });

  it("does not retry an error that has no HTTP status", async () => {
    const { fake, store, sleeps } = setup();
    fake.failNext("files.list", new Error("socket hang up"));
    await expect(store.list(store.rootId)).rejects.toThrow("socket hang up");
    expect(fake.callsTo("files.list")).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });

  it.each(["ECONNRESET", "EPIPE", "EAI_AGAIN", "ECONNREFUSED", "ENOTFOUND"])("retries a dropped connection (%s)", async (code) => {
    const { fake, store, sleeps } = setup();
    fake.failNext("files.list", Object.assign(new Error(`network ${code}`), { code }));
    await expect(store.list(store.rootId)).resolves.toEqual([]);
    expect(fake.callsTo("files.list")).toHaveLength(2);
    expect(sleeps).toEqual([500]);
  });

  it("does not retry some other network code", async () => {
    const { fake, store, sleeps } = setup();
    fake.failNext("files.list", Object.assign(new Error("network EACCES"), { code: "EACCES" }));
    await expect(store.list(store.rootId)).rejects.toThrow("EACCES");
    expect(fake.callsTo("files.list")).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });

  it("a write retried after a dropped connection whose create had worked leaves no duplicate", async () => {
    const { fake, store } = setup();
    fake.failNextAfterEffect("files.create", Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }));
    await store.upload(store.rootId, "a.txt", Buffer.from("hello"));
    expect(fake.liveFiles().map((f) => f.path)).toEqual(["a.txt"]);
  });

  it.each(["TimeoutError", "ETIMEDOUT"])("retries a call that timed out (%s)", async (code) => {
    const { fake, store, sleeps } = setup();
    fake.failNext("files.list", Object.assign(new Error("The operation timed out"), { code }));
    await expect(store.list(store.rootId)).resolves.toEqual([]);
    expect(fake.callsTo("files.list")).toHaveLength(2);
    expect(sleeps).toEqual([500]);
  });

  it("retries the timeout error gaxios really throws (no code, no status, an AbortError cause)", async () => {
    const { fake, store, sleeps } = setup();
    fake.failNext("files.list", realTimeoutError());
    await expect(store.list(store.rootId)).resolves.toEqual([]);
    expect(fake.callsTo("files.list")).toHaveLength(2);
    expect(sleeps).toEqual([500]);
  });

  it.each([
    ["an AbortError name on the error", () => Object.assign(new Error("aborted"), { name: "AbortError" })],
    ["an AbortError name on the cause", () => new Error("aborted", { cause: Object.assign(new Error("x"), { name: "AbortError" }) })],
    ["type aborted on the error", () => Object.assign(new Error("aborted"), { type: "aborted" })],
    ["type aborted on the cause", () => new Error("aborted", { cause: Object.assign(new Error("x"), { type: "aborted" }) })],
    ["a TimeoutError name on the cause", () => new Error("timed out", { cause: Object.assign(new Error("x"), { name: "TimeoutError" }) })],
  ])("recognises a timeout from %s", async (_label, make) => {
    const { fake, store, sleeps } = setup();
    fake.failNext("files.list", make());
    await expect(store.list(store.rootId)).resolves.toEqual([]);
    expect(sleeps).toEqual([500]);
  });

  it("does not take an error with some other cause for a timeout", async () => {
    const { fake, store, sleeps } = setup();
    fake.failNext("files.list", new Error("fetch failed", { cause: Object.assign(new Error("boom"), { name: "TypeError" }) }));
    await expect(store.list(store.rootId)).rejects.toThrow("fetch failed");
    expect(fake.callsTo("files.list")).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });

  it("gives up on a call that keeps timing out after 3 attempts", async () => {
    const { fake, store, sleeps } = setup();
    fake.failNext("files.list", realTimeoutError(), realTimeoutError(), realTimeoutError());
    await expect(store.list(store.rootId)).rejects.toThrow("The operation was aborted.");
    expect(fake.callsTo("files.list")).toHaveLength(3);
    expect(sleeps).toEqual([500, 1000]);
  });

  it("reads the status and reason from older googleapis error shapes too", async () => {
    const { fake, store, sleeps } = setup();
    const onlyResponse = Object.assign(new Error("older shape"), { response: { status: 429, data: {} } });
    const errorsOnError = Object.assign(new Error("flat shape"), { status: 403, errors: [{ reason: "userRateLimitExceeded" }] });
    fake.failNext("files.list", onlyResponse, errorsOnError);
    await expect(store.list(store.rootId)).resolves.toEqual([]);
    expect(sleeps).toEqual([500, 1000]);
  });

  it("retries a failed write once and uploads the file", async () => {
    const { fake, store, sleeps } = setup();
    fake.failNext("files.create", driveError(500, "backendError"));
    await store.upload(store.rootId, "a.txt", Buffer.from("hello"));
    expect(sleeps).toEqual([500]);
    expect(fake.liveFiles().map((f) => [f.path, f.bytes.toString()])).toEqual([["a.txt", "hello"]]);
  });

  it("does not leave a duplicate when a create worked but its answer was lost", async () => {
    const { fake, store } = setup();
    fake.failNextAfterEffect("files.create", driveError(503, "backendError"));

    const entry = await store.upload(store.rootId, "a.txt", Buffer.from("hello"));

    expect(fake.liveFiles().map((f) => f.path)).toEqual(["a.txt"]);
    expect(entry.md5).toBe(md5Hex(Buffer.from("hello")));
    expect(fake.callsTo("files.create")).toHaveLength(1);
  });

  describe("the knownNew hint", () => {
    it("skips the name lookup on the first attempt of a small upload", async () => {
      const { fake, store } = setup();
      const folder = await store.ensureFolder(store.rootId, "tables");
      const listsBefore = fake.callsTo("files.list").length;
      await store.upload(folder, "a.json.gz", Buffer.from("hello"), { knownNew: true });
      expect(fake.callsTo("files.list")).toHaveLength(listsBefore);
      expect(fake.liveFiles().map((f) => f.path)).toEqual(["tables/a.json.gz"]);
    });

    it("skips it on the first attempt of a resumable upload too", async () => {
      const { fake, store } = setup();
      const folder = await store.ensureFolder(store.rootId, "tables");
      const listsBefore = fake.callsTo("files.list").length;
      await store.upload(folder, "big.bin", Buffer.alloc(6 * 1024 * 1024, 1), { knownNew: true });
      expect(fake.callsTo("files.list")).toHaveLength(listsBefore);
    });

    it("still looks the name up on a retry, so a create whose answer was lost leaves no duplicate", async () => {
      const { fake, store } = setup();
      const folder = await store.ensureFolder(store.rootId, "tables");
      const createsBefore = fake.callsTo("files.create").length; // the folder's own create
      fake.failNextAfterEffect("files.create", driveError(503, "backendError"));
      await store.upload(folder, "a.json.gz", Buffer.from("hello"), { knownNew: true });
      expect(fake.liveFiles().map((f) => f.path)).toEqual(["tables/a.json.gz"]);
      expect(fake.callsTo("files.create")).toHaveLength(createsBefore + 1);
    });

    it("without the hint, the first attempt looks the name up as before", async () => {
      const { fake, store } = setup();
      const folder = await store.ensureFolder(store.rootId, "tables");
      const listsBefore = fake.callsTo("files.list").length;
      await store.upload(folder, "a.json.gz", Buffer.from("hello"));
      expect(fake.callsTo("files.list").length).toBeGreaterThan(listsBefore);
    });
  });

  it("does not leave a duplicate when a folder create worked but its answer was lost", async () => {
    const { fake, store } = setup();
    fake.failNextAfterEffect("files.create", driveError(503, "backendError"));
    const id = await store.ensureFolder(store.rootId, "daily");
    expect((await store.list(store.rootId)).filter((e) => e.name === "daily").map((e) => e.id)).toEqual([id]);
  });

  it("does not leave a duplicate when a copy worked but its answer was lost", async () => {
    const { fake, store } = setup();
    const src = await store.upload(store.rootId, "src.txt", Buffer.from("payload"));
    const dst = await store.ensureFolder(store.rootId, "dst");
    fake.failNextAfterEffect("files.copy", driveError(503, "backendError"));

    const copied = await store.copy(src.id, dst, "src-copy.txt");

    expect(copied.md5).toBe(md5Hex(Buffer.from("payload")));
    expect(fake.liveFiles().filter((f) => f.path === "dst/src-copy.txt")).toHaveLength(1);
  });

  it("retries each page of list on its own", async () => {
    const { fake, store, sleeps } = setup({ maxPageSize: 2 });
    for (let i = 1; i <= 3; i++) fake.addFile(ROOT_ID, `f${i}.txt`, Buffer.from("x"));
    fake.failNext("files.list", null, driveError(503, "backendError"));
    expect(await store.list(store.rootId)).toHaveLength(3);
    expect(sleeps).toEqual([500]);
  });
});

describe("GoogleDriveStore access errors", () => {
  const MY_DRIVE_HINT =
    "This looks like a normal My Drive folder. Google service accounts cannot own files there. Put the backup folder in a Shared Drive and add the service account as Contributor or higher.";
  const ROLE_HINT = "The service account needs Contributor or higher on the Shared Drive, and the backup folder must be inside it.";

  async function failure(promise: Promise<unknown>): Promise<DriveAccessError> {
    try {
      await promise;
    } catch (error) {
      expect(error).toBeInstanceOf(DriveAccessError);
      return error as DriveAccessError;
    }
    throw new Error("expected a DriveAccessError");
  }

  it("exports the shared error classes from ./errors, not copies, so instanceof works across modules", () => {
    expect(DriveAccessError).toBe(sharedErrors.DriveAccessError);
    expect(DriveIntegrityError).toBe(sharedErrors.DriveIntegrityError);
  });

  it("uses the shared hint constants, which hold the exact sentences", () => {
    expect(sharedErrors.HINT_SHARED_DRIVE).toBe(MY_DRIVE_HINT);
    expect(sharedErrors.HINT_CONTRIBUTOR).toBe(ROLE_HINT);
  });

  it("turns storageQuotaExceeded into a hint about Shared Drives, with a short fixed message", async () => {
    const { fake, store, sleeps } = setup();
    fake.failNext("files.create", driveError(403, "storageQuotaExceeded"));

    const error = await failure(store.checkWritable());

    expect(error.name).toBe("DriveAccessError");
    expect(error.hint).toBe(MY_DRIVE_HINT);
    expect(error.hint).toContain("Shared Drive");
    expect(error.message).toBe("Google Drive would not store the file.");
    expect(sleeps).toEqual([]);
  });

  it.each(["insufficientFilePermissions", "forbidden"])("turns a 403 %s into a hint about Contributor access", async (reason) => {
    const { fake, store } = setup();
    fake.failNext("files.create", driveError(403, reason));

    const error = await failure(store.checkWritable());

    expect(error.hint).toBe(ROLE_HINT);
    expect(error.hint).toContain("Contributor or higher");
    expect(error.message).toBe("Google Drive says this account is not allowed to do that.");
  });

  it("explains a role that cannot add files when an upload is refused", async () => {
    const { fake, store } = setup();
    fake.rights.canAdd = false;
    expect((await failure(store.upload(store.rootId, "a.txt", Buffer.from("x")))).hint).toBe(ROLE_HINT);
  });

  it("explains a role that cannot trash when trash is refused", async () => {
    const { fake, store } = setup();
    const file = await store.upload(store.rootId, "a.txt", Buffer.from("x"));
    fake.rights.canTrash = false;
    expect((await failure(store.trash(file.id))).hint).toBe(ROLE_HINT);
    expect(fake.isTrashed(file.id)).toBe(false);
  });

  it("names the service account when the root folder is not found or not shared", async () => {
    const { store } = setup({ fakeRootId: "some-other-folder" });

    const fromProbe = await failure(store.checkWritable());
    const fromCapabilities = await failure(store.capabilities());

    for (const error of [fromProbe, fromCapabilities]) {
      expect(error.message).toBe("Google Drive cannot find the backup folder.");
      expect(error.hint).toBe(`Folder not found, or not shared with ${CLIENT_EMAIL}.`);
    }
  });

  it("leaves a 404 for any other file as the plain error", async () => {
    const { store } = setup();
    await expect(store.download("no-such-file")).rejects.not.toBeInstanceOf(DriveAccessError);
    await expect(store.trash("no-such-file")).rejects.not.toBeInstanceOf(DriveAccessError);
  });

  it("leaves an unrelated 403, such as downloading a folder, as the plain error", async () => {
    const { fake, store } = setup();
    const folder = fake.addFolder(ROOT_ID, "sub");
    await expect(store.download(folder)).rejects.not.toBeInstanceOf(DriveAccessError);
  });

  it("never puts the private key, or any part of it, in an error", async () => {
    const { fake, store } = setup();
    fake.failNext("files.create", driveError(403, "storageQuotaExceeded"));
    const error = await failure(store.checkWritable());
    for (const text of [error.message, error.hint, error.stack ?? "", String(error)]) {
      expect(text).not.toContain(FAKE_KEY_BODY);
      expect(text).not.toContain("PRIVATE KEY");
    }
  });
});

describe("GoogleDriveStore integrity check", () => {
  it("throws DriveIntegrityError when the md5 Drive reports differs from the bytes sent, and trashes the bad file", async () => {
    const { fake, store } = setup();
    fake.corruptNextStoredFile();

    await expect(store.upload(store.rootId, "a.txt", Buffer.from("precious"))).rejects.toBeInstanceOf(DriveIntegrityError);

    expect(fake.liveFiles()).toEqual([]);
    expect(fake.callsTo("files.update").some((c) => c.params.requestBody?.trashed === true)).toBe(true);
  });

  it("still reports the integrity failure when the role cannot trash the bad file", async () => {
    const { fake, store } = setup();
    fake.rights.canTrash = false;
    fake.corruptNextStoredFile();

    await expect(store.upload(store.rootId, "a.txt", Buffer.from("precious"))).rejects.toBeInstanceOf(DriveIntegrityError);
  });

  it("does not retry an integrity failure inside the store", async () => {
    const { fake, store, sleeps } = setup();
    fake.corruptNextStoredFile();
    await expect(store.upload(store.rootId, "a.txt", Buffer.from("precious"))).rejects.toBeInstanceOf(DriveIntegrityError);
    expect(fake.callsTo("files.create")).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });

  it("checks an in-place replacement too, and names the file and the expected checksum in the message", async () => {
    const { fake, store } = setup();
    await store.upload(store.rootId, "a.txt", Buffer.from("first"));
    fake.corruptNextStoredFile();
    const error = await store.upload(store.rootId, "a.txt", Buffer.from("second")).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DriveIntegrityError);
    expect((error as Error).message).toContain("a.txt");
    expect((error as Error).message).toContain(md5Hex(Buffer.from("second")));
  });

  it("treats a missing md5Checksum as a failure, since nothing can be proven", async () => {
    const { fake, store } = setup();
    fake.hideMd5();
    await expect(store.upload(store.rootId, "a.txt", Buffer.from("x"))).rejects.toBeInstanceOf(DriveIntegrityError);
  });

  it("checks a server-side copy against its source", async () => {
    const { fake, store } = setup();
    const src = await store.upload(store.rootId, "src.txt", Buffer.from("payload"));
    fake.corruptNextStoredFile();
    await expect(store.copy(src.id, store.rootId, "copy.txt")).rejects.toBeInstanceOf(DriveIntegrityError);
  });
});

describe("GoogleDriveStore.copy when the role cannot trash", () => {
  it("refuses to replace a different same-name file, and changes nothing", async () => {
    const { fake, store } = setup();
    const src = await store.upload(store.rootId, "src.txt", Buffer.from("fresh"));
    const dst = await store.ensureFolder(store.rootId, "dst");
    await store.upload(dst, "target.txt", Buffer.from("stale"));
    fake.rights.canTrash = false;

    const error = await store.copy(src.id, dst, "target.txt").catch((e: unknown) => e);

    expect(error).toBeInstanceOf(DriveAccessError);
    expect((error as DriveAccessError).hint).toContain("Content manager");
    expect(fake.callsTo("files.copy")).toHaveLength(0);
    expect(fake.liveFiles().find((f) => f.path === "dst/target.txt")?.bytes.toString()).toBe("stale");
  });

  it("still returns an identical same-name file unchanged", async () => {
    const { fake, store } = setup();
    const src = await store.upload(store.rootId, "src.txt", Buffer.from("same"));
    const dst = await store.ensureFolder(store.rootId, "dst");
    const existing = await store.upload(dst, "target.txt", Buffer.from("same"));
    fake.rights.canTrash = false;
    expect((await store.copy(src.id, dst, "target.txt")).id).toBe(existing.id);
  });

  it("copies normally into a name that is free", async () => {
    const { fake, store } = setup();
    const src = await store.upload(store.rootId, "src.txt", Buffer.from("fresh"));
    fake.rights.canTrash = false;
    expect((await store.copy(src.id, store.rootId, "free.txt")).md5).toBe(md5Hex(Buffer.from("fresh")));
  });
});

const MiB = 1024 * 1024;

/** Deterministic bytes that are not all the same, so a swapped or repeated chunk changes the md5. */
function payload(size: number): Buffer {
  const bytes = Buffer.allocUnsafe(size);
  for (let i = 0; i < size; i++) bytes[i] = (i * 31 + (i >>> 8) * 7) & 0xff;
  return bytes;
}

/** A stream that hands `bytes` out in pieces of `pieceSize`. */
function streamOf(bytes: Buffer, pieceSize = 64 * 1024): Readable {
  return Readable.from(
    (function* () {
      for (let i = 0; i < bytes.length; i += pieceSize) yield bytes.subarray(i, i + pieceSize);
    })()
  );
}

const putRanges = (fake: ReturnType<typeof setup>["fake"]): (string | undefined)[] =>
  fake.rawCalls.filter((c) => c.kind === "put").map((c) => c.request.headers?.["Content-Range"]);

describe("GoogleDriveStore resumable uploads", () => {
  it("sends a Buffer of exactly 5 MB as a plain upload and one byte more as a resumable one", async () => {
    const { fake, store } = setup();
    await store.upload(store.rootId, "five.bin", payload(5 * MiB));
    expect(fake.callsTo("files.create")).toHaveLength(1);
    expect(fake.rawCalls).toHaveLength(0);

    await store.upload(store.rootId, "bigger.bin", payload(5 * MiB + 1));
    expect(fake.callsTo("files.create")).toHaveLength(1);
    expect(fake.rawCalls.map((c) => c.kind)).toEqual(["init", "put"]);
    expect(fake.liveFiles().find((f) => f.path === "bigger.bin")?.bytes.equals(payload(5 * MiB + 1))).toBe(true);
  });

  it("sends any stream as a resumable upload, even a tiny one", async () => {
    const { fake, store } = setup();
    const entry = await store.upload(store.rootId, "tiny.bin", Readable.from([Buffer.from("tiny")]));
    expect(entry).toMatchObject({ name: "tiny.bin", size: 4, md5: md5Hex(Buffer.from("tiny")) });
    expect(fake.callsTo("files.create")).toHaveLength(0);
    expect(fake.rawCalls.map((c) => c.kind)).toEqual(["init", "put"]);
  });

  it("starts the session with the file's metadata and every query parameter Drive needs", async () => {
    const { fake, store } = setup();
    const folder = await store.ensureFolder(store.rootId, "daily");
    await store.upload(folder, "part.bin", streamOf(payload(1000)), { mimeType: "application/gzip", appProperties: { runId: "2026-12-03" } });

    const init = fake.rawCalls.find((c) => c.kind === "init")!.request;
    expect(init.method).toBe("POST");
    expect(init.url).toBe("https://www.googleapis.com/upload/drive/v3/files");
    expect(init.params).toEqual({ uploadType: "resumable", supportsAllDrives: true, fields: "id,name,mimeType,size,md5Checksum,modifiedTime,appProperties" });
    expect(init.headers).toMatchObject({ "Content-Type": "application/json; charset=UTF-8", "X-Upload-Content-Type": "application/gzip" });
    expect(JSON.parse(String(init.body))).toEqual({ name: "part.bin", parents: [folder], mimeType: "application/gzip", appProperties: { runId: "2026-12-03" } });
  });

  it("cuts a stream into 8 MiB chunks, in order, and marks the total only on the last one", async () => {
    const { fake, store } = setup();
    const bytes = payload(17 * MiB);

    const entry = await store.upload(store.rootId, "big.bin", streamOf(bytes));

    expect(putRanges(fake)).toEqual([`bytes 0-${8 * MiB - 1}/*`, `bytes ${8 * MiB}-${16 * MiB - 1}/*`, `bytes ${16 * MiB}-${17 * MiB - 1}/${17 * MiB}`]);
    expect(entry.size).toBe(17 * MiB);
    expect(entry.md5).toBe(md5Hex(bytes));
    expect(fake.liveFiles()[0].bytes.equals(bytes)).toBe(true);
  });

  it.each([
    [1, [`bytes 0-0/1`]],
    [8 * MiB - 1, [`bytes 0-${8 * MiB - 2}/${8 * MiB - 1}`]],
    [8 * MiB, [`bytes 0-${8 * MiB - 1}/${8 * MiB}`]],
    [8 * MiB + 1, [`bytes 0-${8 * MiB - 1}/*`, `bytes ${8 * MiB}-${8 * MiB}/${8 * MiB + 1}`]],
    [16 * MiB, [`bytes 0-${8 * MiB - 1}/*`, `bytes ${8 * MiB}-${16 * MiB - 1}/${16 * MiB}`]],
  ])("marks the last chunk correctly for a stream of %i bytes", async (size, expected) => {
    const { fake, store } = setup();
    const bytes = payload(size);
    const entry = await store.upload(store.rootId, "edge.bin", streamOf(bytes, 1 * MiB));
    expect(putRanges(fake)).toEqual(expected);
    expect(entry.md5).toBe(md5Hex(bytes));
  });

  it("splits a big Buffer the same way", async () => {
    const { fake, store } = setup();
    const bytes = payload(9 * MiB);
    await store.upload(store.rootId, "buf.bin", bytes);
    expect(putRanges(fake)).toEqual([`bytes 0-${8 * MiB - 1}/*`, `bytes ${8 * MiB}-${9 * MiB - 1}/${9 * MiB}`]);
    expect(fake.liveFiles()[0].bytes.equals(bytes)).toBe(true);
  });

  it("uploads an empty stream as an empty file", async () => {
    const { fake, store } = setup();
    const entry = await store.upload(store.rootId, "empty.bin", Readable.from([]));
    expect(putRanges(fake)).toEqual(["bytes */0"]);
    expect(entry).toMatchObject({ size: 0, md5: md5Hex(Buffer.alloc(0)) });
  });

  it("replaces a same-name file in place through a PATCH session, so a Contributor can do it", async () => {
    const { fake, store } = setup();
    fake.rights.canTrash = false;
    const first = await store.upload(store.rootId, "same.bin", Buffer.from("small"));
    const bytes = payload(6 * MiB);

    const second = await store.upload(store.rootId, "same.bin", streamOf(bytes), { appProperties: { v: "2" } });

    const init = fake.rawCalls.find((c) => c.kind === "init")!.request;
    expect(init.method).toBe("PATCH");
    expect(init.url).toBe(`https://www.googleapis.com/upload/drive/v3/files/${first.id}`);
    expect(second.id).toBe(first.id);
    expect(second.appProperties).toEqual({ v: "2" });
    expect(fake.liveFiles().map((f) => [f.path, f.bytes.length])).toEqual([["same.bin", 6 * MiB]]);
  });

  it("checks a streamed upload's md5, computed while the stream was read, and trashes the bad file", async () => {
    const { fake, store } = setup();
    fake.corruptNextStoredFile();
    await expect(store.upload(store.rootId, "a.bin", streamOf(payload(300_000)))).rejects.toBeInstanceOf(DriveIntegrityError);
    expect(fake.liveFiles()).toEqual([]);
  });

  it("checks a big Buffer's md5 too", async () => {
    const { fake, store } = setup();
    fake.corruptNextStoredFile();
    await expect(store.upload(store.rootId, "a.bin", payload(6 * MiB))).rejects.toBeInstanceOf(DriveIntegrityError);
  });

  it("explains an access problem at the start of a session", async () => {
    const { fake, store } = setup();
    fake.failNextRaw("init", { status: 403, reason: "storageQuotaExceeded" });
    const error = await store.upload(store.rootId, "a.bin", streamOf(payload(10))).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DriveAccessError);
    expect((error as DriveAccessError).hint).toContain("Shared Drive");
  });

  describe("retry", () => {
    it("retries the start of a session while no byte of the stream has been read yet", async () => {
      let reads = 0;
      const readsAtInit: number[] = [];
      const { fake, store, sleeps } = setup({
        wrapRequest: (inner) => async (req) => {
          if (req.params?.uploadType === "resumable") readsAtInit.push(reads);
          return inner(req);
        },
      });
      fake.failNextRaw("init", { status: 503 }, { status: 503 });
      const bytes = payload(1000);
      const stream = new Readable({
        read() {
          reads += 1;
          this.push(reads === 1 ? bytes : null);
        },
      });

      const entry = await store.upload(store.rootId, "a.bin", stream);

      expect(readsAtInit).toEqual([0, 0, 0]);
      expect(sleeps).toEqual([500, 1000]);
      expect(entry.md5).toBe(md5Hex(bytes));
    });

    it("gives up on a session that never starts, after 3 attempts", async () => {
      const { fake, store, sleeps } = setup();
      fake.failNextRaw("init", { status: 503 }, { status: 503 }, { status: 503 });
      await expect(store.upload(store.rootId, "a.bin", streamOf(payload(10)))).rejects.toMatchObject({ status: 503 });
      expect(fake.rawCalls.filter((c) => c.kind === "init")).toHaveLength(3);
      expect(sleeps).toEqual([500, 1000]);
    });

    it("resends a chunk Drive did not keep, after asking Drive how much it has", async () => {
      const { fake, store, sleeps } = setup();
      const bytes = payload(300_000);
      fake.failNextRaw("put", { status: 503 });

      const entry = await store.upload(store.rootId, "a.bin", streamOf(bytes));

      expect(fake.rawCalls.map((c) => c.kind)).toEqual(["init", "put", "status", "put"]);
      expect(putRanges(fake)).toEqual(["bytes 0-299999/300000", "bytes 0-299999/300000"]);
      expect(sleeps).toEqual([500]);
      expect(entry.md5).toBe(md5Hex(bytes));
    });

    it("resumes from the byte Drive reports when it kept only the start of a chunk", async () => {
      const { fake, store } = setup();
      const bytes = payload(900_000);
      fake.failNextRaw("put", { status: 503, persistBytes: 262_144 * 2 });

      const entry = await store.upload(store.rootId, "a.bin", streamOf(bytes));

      expect(putRanges(fake)).toEqual(["bytes 0-899999/900000", "bytes 524288-899999/900000"]);
      expect(entry.md5).toBe(md5Hex(bytes));
      expect(fake.liveFiles()).toHaveLength(1);
    });

    it("resumes inside a later chunk without resending the earlier ones", async () => {
      const { fake, store } = setup();
      const bytes = payload(9 * MiB);
      // The first chunk goes through; the second is cut after 256 KiB.
      fake.failNextRaw("put", null, { status: 502, persistBytes: 262_144 });

      const entry = await store.upload(store.rootId, "a.bin", streamOf(bytes));

      expect(putRanges(fake)).toEqual([`bytes 0-${8 * MiB - 1}/*`, `bytes ${8 * MiB}-${9 * MiB - 1}/${9 * MiB}`, `bytes ${8 * MiB + 262_144}-${9 * MiB - 1}/${9 * MiB}`]);
      expect(entry.md5).toBe(md5Hex(bytes));
      expect(fake.liveFiles()[0].bytes.equals(bytes)).toBe(true);
    });

    it("accepts the answer to the status question when the last chunk had in fact arrived", async () => {
      const { fake, store } = setup();
      const bytes = payload(300_000);
      fake.failNextRaw("put", { status: 503, persistBytes: 300_000 });

      const entry = await store.upload(store.rootId, "a.bin", streamOf(bytes));

      expect(fake.rawCalls.map((c) => c.kind)).toEqual(["init", "put", "status"]);
      expect(entry.md5).toBe(md5Hex(bytes));
      expect(fake.liveFiles()).toHaveLength(1);
    });

    it("gives up on a chunk after 3 attempts and throws the last error", async () => {
      const { fake, store, sleeps } = setup();
      fake.failNextRaw("put", { status: 503 }, { status: 503 }, { status: 504 });
      await expect(store.upload(store.rootId, "a.bin", streamOf(payload(300_000)))).rejects.toMatchObject({ status: 504 });
      expect(fake.rawCalls.filter((c) => c.kind === "put")).toHaveLength(3);
      expect(sleeps).toEqual([500, 1000]);
      expect(fake.liveFiles()).toEqual([]);
    });

    it("does not retry a chunk that failed for a reason retrying cannot fix", async () => {
      const { fake, store, sleeps } = setup();
      fake.failNextRaw("put", { status: 400 });
      await expect(store.upload(store.rootId, "a.bin", streamOf(payload(300_000)))).rejects.toMatchObject({ status: 400 });
      expect(fake.rawCalls.map((c) => c.kind)).toEqual(["init", "put"]);
      expect(sleeps).toEqual([]);
    });

    it("stops when the session cannot be asked about", async () => {
      const { fake, store } = setup();
      fake.failNextRaw("put", { status: 503 });
      fake.failNextRaw("status", { status: 404 });
      await expect(store.upload(store.rootId, "a.bin", streamOf(payload(300_000)))).rejects.toMatchObject({ status: 404 });
    });

    it("stops when Drive reports fewer bytes than it already confirmed for earlier chunks", async () => {
      const { fake, store } = setup({
        wrapRequest: (inner) => async (req) => {
          const response = await inner(req);
          return req.headers?.["Content-Range"]?.startsWith("bytes */") ? { ...response, headers: new Headers({ range: "bytes=0-9" }) } : response;
        },
      });
      fake.failNextRaw("put", null, { status: 503, persistBytes: 0 });
      await expect(store.upload(store.rootId, "a.bin", streamOf(payload(9 * MiB)))).rejects.toThrow(/lost/i);
    });

    it("throws a stream's own error and leaves no file behind", async () => {
      const { fake, store, sleeps } = setup();
      const broken = new Readable({
        read() {
          this.destroy(new Error("source went away"));
        },
      });
      await expect(store.upload(store.rootId, "a.bin", broken)).rejects.toThrow("source went away");
      expect(sleeps).toEqual([]);
      expect(fake.liveFiles()).toEqual([]);
    });
  });
});

describe("GoogleDriveStore with the real client library (mocked)", () => {
  beforeEach(() => {
    mocks.jwtOptions.length = 0;
    mocks.jwtInstances.length = 0;
    mocks.driveOptions.length = 0;
    mocks.authRequests.length = 0;
    mocks.drive = null;
    mocks.respond = null;
  });

  it("builds nothing until the first call", () => {
    createGoogleDriveStore(makeConfig());
    expect(mocks.jwtOptions).toEqual([]);
  });

  it("signs in as the service account with the Drive scope, reading the key by name, and builds one client", async () => {
    const fake = makeFakeDrive({ rootId: ROOT_ID });
    mocks.drive = fake.drive;
    const store = createGoogleDriveStore(makeConfig());

    await store.capabilities();
    await store.list(store.rootId);

    expect(mocks.jwtOptions).toEqual([{ email: CLIENT_EMAIL, key: FAKE_PRIVATE_KEY, scopes: ["https://www.googleapis.com/auth/drive"], subject: undefined }]);
    expect(mocks.driveOptions).toHaveLength(1);
    expect(mocks.driveOptions[0].version).toBe("v3");
    expect(mocks.driveOptions[0].auth).toBe(mocks.jwtInstances[0]);
  });

  it("acts as the impersonated user when domain-wide delegation is configured", async () => {
    mocks.drive = makeFakeDrive({ rootId: ROOT_ID }).drive;
    const store = createGoogleDriveStore(makeConfig({ GOOGLE_DRIVE_IMPERSONATE_EMAIL: "owner@example.com" }));
    await store.capabilities();
    expect(mocks.jwtOptions[0]).toMatchObject({ email: CLIENT_EMAIL, subject: "owner@example.com" });
  });

  it("sends resumable requests through the signed-in client without its own retry, and reads text answers", async () => {
    const fake = makeFakeDrive({ rootId: ROOT_ID });
    mocks.respond = async (options) => {
      const answer = await fake.request({ method: options.method, url: options.url, params: options.params, headers: options.headers, body: options.data });
      return { status: answer.status, headers: answer.headers, data: typeof answer.data === "string" ? answer.data : JSON.stringify(answer.data) };
    };
    const store = createGoogleDriveStore(makeConfig(), { drive: fake.drive, sleep: async () => undefined });
    const bytes = payload(300_000);

    const entry = await store.upload(store.rootId, "a.bin", streamOf(bytes));

    expect(entry.md5).toBe(md5Hex(bytes));
    expect(mocks.authRequests.map((r) => r.method)).toEqual(["POST", "PUT"]);
    for (const request of mocks.authRequests) {
      expect(request.retry).toBe(false);
      expect(request.responseType).toBe("text");
      expect(request.validateStatus(308)).toBe(true);
      expect(request.validateStatus(503)).toBe(true);
    }
    expect(mocks.authRequests[1].data.equals(bytes)).toBe(true);
  });

  it("reports an HTTP failure from the signed-in client as an error with its status and reason, and nothing secret", async () => {
    const fake = makeFakeDrive({ rootId: ROOT_ID });
    mocks.respond = async () => ({ status: 403, headers: new Headers(), data: JSON.stringify({ error: { errors: [{ reason: "storageQuotaExceeded" }] } }) });
    const store = createGoogleDriveStore(makeConfig(), { drive: fake.drive, sleep: async () => undefined });

    const error = await store.upload(store.rootId, "a.bin", streamOf(payload(10))).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(DriveAccessError);
    expect(String((error as Error).stack)).not.toContain(FAKE_KEY_BODY);
  });

  it("passes the request timeout on to the signed-in client: 30 s to start a session, 120 s per chunk", async () => {
    const fake = makeFakeDrive({ rootId: ROOT_ID });
    mocks.respond = async (options) => {
      const answer = await fake.request({ method: options.method, url: options.url, params: options.params, headers: options.headers, body: options.data });
      return { status: answer.status, headers: answer.headers, data: typeof answer.data === "string" ? answer.data : JSON.stringify(answer.data) };
    };
    const store = createGoogleDriveStore(makeConfig(), { drive: fake.drive, sleep: async () => undefined });
    await store.upload(store.rootId, "a.bin", streamOf(payload(300_000)));
    expect(mocks.authRequests.map((r) => r.timeout)).toEqual([30_000, 120_000]);
  });

  describe("the upload session address never leaves the store in an error", () => {
    const SESSION = "https://fake-upload.example/session-1?upload_id=SECRET";
    const MUST_NOT_APPEAR = ["SECRET", "upload_id", "fake-upload.example", "googleapis.com/upload", "ya29.FAKE-BEARER"];

    /** What a failed gaxios call carries: the URL in the message, config, response config, request and cause, plus an auth header. */
    function nasty(url: string, code: string = "ECONNRESET"): Error {
      return Object.assign(new Error(`request to ${url} failed, reason: socket hang up`), {
        code,
        reason: url,
        config: { url, method: "PUT", headers: { authorization: "Bearer ya29.FAKE-BEARER" } },
        response: { config: { url } },
        request: { url },
        cause: new Error(`fetch failed for ${url}`),
      });
    }

    /** Every place a caller or a logger could read text from an error. */
    function everythingAbout(error: Error): string {
      return [error.message, error.stack ?? "", JSON.stringify(error), inspect(error, { depth: 10, showHidden: true })].join("\n");
    }

    function expectClean(error: unknown): void {
      expect(error).toBeInstanceOf(Error);
      const text = everythingAbout(error as Error);
      for (const secret of MUST_NOT_APPEAR) expect(text, secret).not.toContain(secret);
      expect((error as { cause?: unknown }).cause).toBeUndefined();
    }

    const fail = (store: ReturnType<typeof createGoogleDriveStore>): Promise<unknown> =>
      store.upload(store.rootId, "a.bin", streamOf(payload(300_000))).catch((e: unknown) => e);

    /** Answers the session start like Drive, with an address that carries a secret, and lets `onChunk` decide what a PUT does. */
    function answerLikeDrive(fake: ReturnType<typeof makeFakeDrive>, onPut: (options: Params) => Promise<unknown>) {
      mocks.respond = async (options) => {
        if (options.params?.uploadType === "resumable") {
          const answer = await fake.request({ method: options.method, url: options.url, params: options.params, headers: options.headers, body: options.data });
          return { status: answer.status, headers: new Headers({ location: SESSION }), data: "" };
        }
        return onPut(options);
      };
    }

    it("when the session cannot be started", async () => {
      const fake = makeFakeDrive({ rootId: ROOT_ID });
      mocks.respond = async (options) => {
        throw nasty(`${String(options.url)}?upload_id=SECRET`);
      };
      const error = await fail(createGoogleDriveStore(makeConfig(), { drive: fake.drive, sleep: async () => undefined }));
      expectClean(error);
      expect(error).toMatchObject({ status: 0, code: "ECONNRESET" });
    });

    it("when a chunk cannot be sent", async () => {
      const fake = makeFakeDrive({ rootId: ROOT_ID });
      answerLikeDrive(fake, async (options) => {
        throw nasty(String(options.url));
      });
      const error = await fail(createGoogleDriveStore(makeConfig(), { drive: fake.drive, sleep: async () => undefined }));
      expectClean(error);
      expect(error).toMatchObject({ status: 0, code: "ECONNRESET" });
    });

    it("when Drive cannot be asked how much of a chunk it has", async () => {
      const fake = makeFakeDrive({ rootId: ROOT_ID });
      answerLikeDrive(fake, async (options) => {
        const question = String((options.headers as Record<string, string>)["Content-Range"]).startsWith("bytes */");
        // The chunk times out (worth retrying), then the question fails for good.
        throw nasty(String(options.url), question ? "ECONNRESET" : "TimeoutError");
      });
      expectClean(await fail(createGoogleDriveStore(makeConfig(), { drive: fake.drive, sleep: async () => undefined })));
    });

    it("when the library puts the address in the error's code or reason", async () => {
      const fake = makeFakeDrive({ rootId: ROOT_ID });
      answerLikeDrive(fake, async (options) => {
        throw nasty(String(options.url), SESSION);
      });
      const error = await fail(createGoogleDriveStore(makeConfig(), { drive: fake.drive, sleep: async () => undefined }));
      expectClean(error);
      expect((error as { code?: unknown }).code).toBeUndefined();
    });

    it("when the raw request is injected rather than signed in", async () => {
      const { store } = setup({
        wrapRequest: (inner) => async (req) => {
          if (req.method === "PUT") throw nasty(`${req.url}?upload_id=SECRET`);
          return inner(req);
        },
      });
      expectClean(await fail(store));
    });

    it("when Drive's own error answer carries the address in its reason (signed-in client)", async () => {
      const fake = makeFakeDrive({ rootId: ROOT_ID });
      answerLikeDrive(fake, async () => ({ status: 403, headers: new Headers(), data: JSON.stringify({ error: { errors: [{ reason: SESSION }] } }) }));
      const error = await fail(createGoogleDriveStore(makeConfig(), { drive: fake.drive, sleep: async () => undefined }));
      expectClean(error);
      expect(error).toMatchObject({ name: "DriveHttpError", status: 403 });
      expect((error as { reason?: unknown }).reason).toBeUndefined();
    });

    it("when Drive's own error answer carries the address in its reason (injected request)", async () => {
      const { store } = setup({
        wrapRequest: (inner) => async (req) => {
          if (req.method === "PUT") return { status: 400, headers: new Headers(), data: { error: { errors: [{ reason: SESSION }] } } };
          return inner(req);
        },
      });
      const error = await fail(store);
      expectClean(error);
      expect(error).toMatchObject({ name: "DriveHttpError", status: 400 });
      expect((error as { reason?: unknown }).reason).toBeUndefined();
    });

    it("and nothing is logged on the way", async () => {
      const spies = (["log", "info", "warn", "error", "debug"] as const).map((method) => vi.spyOn(console, method).mockImplementation(() => undefined));
      try {
        const fake = makeFakeDrive({ rootId: ROOT_ID });
        answerLikeDrive(fake, async (options) => {
          throw nasty(String(options.url));
        });
        expectClean(await fail(createGoogleDriveStore(makeConfig(), { drive: fake.drive, sleep: async () => undefined })));
        for (const spy of spies) expect(spy).not.toHaveBeenCalled();
      } finally {
        for (const spy of spies) spy.mockRestore();
      }
    });

    it("and the store's source has no logging call at all", () => {
      const source = readFileSync(fileURLToPath(new URL("../../../src/lib/drive/google-store.ts", import.meta.url)), "utf8");
      expect(source).not.toMatch(/\bconsole\s*\./);
      expect(source).not.toMatch(/process\.(stdout|stderr)/);
    });
  });
});

describe("GoogleDriveStore resumable details", () => {
  it("states the file's size when the body is a Buffer, and leaves it out for a stream", async () => {
    const { fake, store } = setup();
    await store.upload(store.rootId, "buffer.bin", payload(6 * MiB));
    await store.upload(store.rootId, "stream.bin", streamOf(payload(1000)));

    const inits = fake.rawCalls.filter((c) => c.kind === "init").map((c) => c.request.headers);
    expect(inits[0]?.["X-Upload-Content-Length"]).toBe(String(6 * MiB));
    expect(inits[1]).not.toHaveProperty("X-Upload-Content-Length");
  });

  it("explains a quota or role refusal on a chunk as a DriveAccessError with the fix", async () => {
    const { fake, store } = setup();
    fake.failNextRaw("put", { status: 403, reason: "storageQuotaExceeded" });
    const error = await store.upload(store.rootId, "a.bin", streamOf(payload(300_000))).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DriveAccessError);
    expect((error as DriveAccessError).hint).toBe(sharedErrors.HINT_SHARED_DRIVE);
  });

  it("explains a refusal when Drive is asked how much of a chunk it has", async () => {
    const { fake, store } = setup();
    fake.failNextRaw("put", { status: 503 });
    fake.failNextRaw("status", { status: 403, reason: "forbidden" });
    const error = await store.upload(store.rootId, "a.bin", streamOf(payload(300_000))).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DriveAccessError);
    expect((error as DriveAccessError).hint).toBe(sharedErrors.HINT_CONTRIBUTOR);
  });

  it("leaves a stream's own failure alone, not as an access error", async () => {
    const { store } = setup();
    const broken = new Readable({
      read() {
        this.destroy(new Error("source went away"));
      },
    });
    const error = await store.upload(store.rootId, "a.bin", broken).catch((e: unknown) => e);
    expect(error).not.toBeInstanceOf(DriveAccessError);
    expect((error as Error).message).toBe("source went away");
  });

  it("sends two full chunks and a partial third as /* ranges, with the total only on the last, however the stream is cut into pieces", async () => {
    const { fake, store } = setup();
    const bytes = payload(17 * MiB);

    const entry = await store.upload(store.rootId, "pieces.bin", streamOf(bytes, 5 * MiB));

    expect(putRanges(fake)).toEqual([`bytes 0-${8 * MiB - 1}/*`, `bytes ${8 * MiB}-${16 * MiB - 1}/*`, `bytes ${16 * MiB}-${17 * MiB - 1}/${17 * MiB}`]);
    expect(entry.md5).toBe(md5Hex(bytes));
  });
});

describe("GoogleDriveStore resumable timeouts", () => {
  const timeout = (): Error => Object.assign(new Error("The operation was aborted due to timeout"), { code: "TimeoutError" });

  it("allows 30 s to start a session and to ask what Drive has, and 120 s for each chunk", async () => {
    const { fake, store } = setup();
    fake.failNextRaw("put", { status: 503 });
    await store.upload(store.rootId, "a.bin", streamOf(payload(300_000)));
    expect(fake.rawCalls.map((c) => [c.kind, c.request.timeoutMs])).toEqual([
      ["init", 30_000],
      ["put", 120_000],
      ["status", 30_000],
      ["put", 120_000],
    ]);
  });

  it("retries a session start that timed out", async () => {
    let first = true;
    const { fake, store, sleeps } = setup({
      wrapRequest: (inner) => async (req) => {
        if (req.params?.uploadType === "resumable" && first) {
          first = false;
          throw timeout();
        }
        return inner(req);
      },
    });
    await store.upload(store.rootId, "a.bin", streamOf(payload(1000)));
    expect(sleeps).toEqual([500]);
    expect(fake.liveFiles()).toHaveLength(1);
  });

  it("retries a chunk that timed out by asking Drive what it has, then sending the rest", async () => {
    let first = true;
    const { fake, store, sleeps } = setup({
      wrapRequest: (inner) => async (req) => {
        if (req.method === "PUT" && req.headers?.["Content-Range"]?.startsWith("bytes 0-") && first) {
          first = false;
          throw timeout();
        }
        return inner(req);
      },
    });
    const bytes = payload(300_000);
    const entry = await store.upload(store.rootId, "a.bin", streamOf(bytes));
    expect(sleeps).toEqual([500]);
    expect(fake.rawCalls.map((c) => c.kind)).toEqual(["init", "status", "put"]);
    expect(entry.md5).toBe(md5Hex(bytes));
  });
});

describe("GoogleDriveStore real timeout errors on raw requests", () => {
  it("retries a session start that timed out the way gaxios really reports it", async () => {
    let first = true;
    const { fake, store, sleeps } = setup({
      wrapRequest: (inner) => async (req) => {
        if (req.params?.uploadType === "resumable" && first) {
          first = false;
          throw realTimeoutError();
        }
        return inner(req);
      },
    });
    await store.upload(store.rootId, "a.bin", streamOf(payload(1000)));
    expect(sleeps).toEqual([500]);
    expect(fake.liveFiles()).toHaveLength(1);
  });

  it("retries a chunk that timed out the way gaxios really reports it, by asking Drive what it has", async () => {
    let first = true;
    const { fake, store, sleeps } = setup({
      wrapRequest: (inner) => async (req) => {
        if (req.method === "PUT" && req.headers?.["Content-Range"]?.startsWith("bytes 0-") && first) {
          first = false;
          throw realTimeoutError();
        }
        return inner(req);
      },
    });
    const bytes = payload(300_000);
    const entry = await store.upload(store.rootId, "a.bin", streamOf(bytes));
    expect(sleeps).toEqual([500]);
    expect(fake.rawCalls.map((c) => c.kind)).toEqual(["init", "status", "put"]);
    expect(entry.md5).toBe(md5Hex(bytes));
  });

  it("retries each failed attempt once, not twice: 3 chunk attempts, 2 status questions, then a clean timeout error", async () => {
    const { fake, store, sleeps } = setup({
      wrapRequest: (inner) => async (req) => {
        if (req.method === "PUT" && req.headers?.["Content-Range"]?.startsWith("bytes 0-")) throw realTimeoutError();
        return inner(req);
      },
    });

    const error = (await store.upload(store.rootId, "a.bin", streamOf(payload(300_000))).catch((e: unknown) => e)) as Error & { status?: number; code?: string };

    expect(fake.rawCalls.map((c) => c.kind)).toEqual(["init", "status", "status"]);
    expect(sleeps).toEqual([500, 1000]);
    expect(error).toMatchObject({ name: "DriveHttpError", status: 0, code: "TimeoutError" });
    expect(error.message).toBe("Google Drive could not be reached (TimeoutError).");
    expect((error as { cause?: unknown }).cause).toBeUndefined();
  });

  it("retries a session start that timed out through the signed-in client too", async () => {
    mocks.jwtOptions.length = 0;
    mocks.authRequests.length = 0;
    const fake = makeFakeDrive({ rootId: ROOT_ID });
    let first = true;
    mocks.respond = async (options) => {
      if (first) {
        first = false;
        throw realTimeoutError();
      }
      const answer = await fake.request({ method: options.method, url: options.url, params: options.params, headers: options.headers, body: options.data });
      return { status: answer.status, headers: answer.headers, data: typeof answer.data === "string" ? answer.data : JSON.stringify(answer.data) };
    };
    const sleeps: number[] = [];
    const store = createGoogleDriveStore(makeConfig(), {
      drive: fake.drive,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    const bytes = payload(300_000);
    const entry = await store.upload(store.rootId, "a.bin", streamOf(bytes));
    expect(entry.md5).toBe(md5Hex(bytes));
    expect(sleeps).toEqual([500]);
    expect(mocks.authRequests).toHaveLength(3);
  });
});

describe("GoogleDriveStore streamed downloads are bounded by time to headers, not by the whole transfer", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const mediaGets = (fake: ReturnType<typeof setup>["fake"]) => fake.callsTo("files.get").filter((c) => c.params.alt === "media");

  async function stored(store: ReturnType<typeof setup>["store"], bytes: Buffer): Promise<string> {
    return (await store.upload(store.rootId, "big.bin", bytes)).id;
  }

  it("aborts a download whose headers take 30 s, retries it, and returns the second attempt's stream", async () => {
    const { fake, store, sleeps } = setup();
    const bytes = payload(200_000);
    const id = await stored(store, bytes);
    fake.holdNextDownloadHeaders();

    const pending = store.openStream(id);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(mediaGets(fake)).toHaveLength(1);
    expect((mediaGets(fake)[0].options?.signal as AbortSignal).aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    const stream = await pending;

    const gets = mediaGets(fake);
    expect(gets).toHaveLength(2);
    expect((gets[0].options?.signal as AbortSignal).aborted).toBe(true);
    expect((gets[1].options?.signal as AbortSignal).aborted).toBe(false);
    expect(sleeps).toEqual([500]);
    expect((await readAll(stream)).equals(bytes)).toBe(true);
  });

  it("gives up after 3 attempts and throws a timeout error", async () => {
    const { fake, store, sleeps } = setup();
    const id = await stored(store, payload(1000));
    fake.holdNextDownloadHeaders();
    fake.holdNextDownloadHeaders();
    fake.holdNextDownloadHeaders();

    const settled = store.openStream(id).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(30_000);
    await vi.advanceTimersByTimeAsync(30_000);
    await vi.advanceTimersByTimeAsync(30_000);
    const error = (await settled) as Error & { code?: string };

    expect(mediaGets(fake)).toHaveLength(3);
    expect(sleeps).toEqual([500, 1000]);
    expect(error.code).toBe("TimeoutError");
  });

  it("calls it a timeout (and retries) even when the library rejects the aborted call with something unrecognisable", async () => {
    const { fake, store, sleeps } = setup();
    const id = await stored(store, payload(1000));
    fake.holdNextDownloadHeaders(() => new Error("socket closed"));

    const pending = store.openStream(id);
    await vi.advanceTimersByTimeAsync(30_000);
    await pending;

    expect(mediaGets(fake)).toHaveLength(2);
    expect(sleeps).toEqual([500]);
  });

  it("does not abort a download whose headers came at once but whose body trickles in for over a minute", async () => {
    const { fake, store, sleeps } = setup();
    const bytes = payload(300_000);
    const id = await stored(store, bytes);
    fake.slowNextDownloadBody(20_000);

    const stream = await store.openStream(id);
    const body = readAll(stream);
    for (let elapsed = 0; elapsed < 90_000; elapsed += 10_000) await vi.advanceTimersByTimeAsync(10_000);

    expect((await body).equals(bytes)).toBe(true);
    const gets = mediaGets(fake);
    expect(gets).toHaveLength(1);
    expect((gets[0].options?.signal as AbortSignal).aborted).toBe(false);
    expect(sleeps).toEqual([]);
  });

  it("download buffers a slow body the same way", async () => {
    const { fake, store } = setup();
    const bytes = payload(300_000);
    const id = await stored(store, bytes);
    fake.slowNextDownloadBody(25_000);

    const pending = store.download(id);
    for (let elapsed = 0; elapsed < 100_000; elapsed += 10_000) await vi.advanceTimersByTimeAsync(10_000);

    expect((await pending).equals(bytes)).toBe(true);
  });
});

describe("GoogleDriveStore.copy timing", () => {
  it("looks for the destination name again before every attempt, so a copy that landed late is found by its md5", async () => {
    const { fake, store, sleeps } = setup();
    const src = await store.upload(store.rootId, "src.txt", Buffer.from("payload"));
    const dst = await store.ensureFolder(store.rootId, "dst");
    // The first attempt times out on our side but Drive finished it anyway: the retry must find that file, not copy again.
    fake.failNextAfterEffect("files.copy", realTimeoutError());

    const copied = await store.copy(src.id, dst, "target.txt");

    expect(sleeps).toEqual([500]);
    expect(fake.callsTo("files.copy")).toHaveLength(1);
    expect(fake.liveFiles().filter((f) => f.path === "dst/target.txt")).toHaveLength(1);
    expect(copied.md5).toBe(md5Hex(Buffer.from("payload")));
  });
});
