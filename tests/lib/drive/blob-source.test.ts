import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The Blob SDK is mocked: no test here reaches a real store.
vi.mock("@vercel/blob", () => ({ list: vi.fn(), get: vi.fn() }));

import { get, list } from "@vercel/blob";

import { BlobListError, createBlobSource } from "@/lib/drive/blob-source";

const listMock = vi.mocked(list);
const getMock = vi.mocked(get);

type FakeBlob = { pathname: string; size: number; etag: string; uploadedAt: Date };

function blob(pathname: string, size = 10, etag = `"etag-${pathname}"`): FakeBlob {
  return { pathname, size, etag, uploadedAt: new Date("2026-12-01T10:00:00.000Z") };
}

/** One page of a listing, as the SDK returns it. */
function page(blobs: FakeBlob[], cursor?: string) {
  return { blobs, cursor, hasMore: cursor !== undefined } as never;
}

function webStream(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });
}

async function readAll(stream: AsyncIterable<Buffer | Uint8Array>): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

const BOTH = { BLOB_READ_WRITE_TOKEN: "main-token-value", ASSETS_READ_WRITE_TOKEN: "assets-token-value" };

beforeEach(() => {
  listMock.mockReset();
  getMock.mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("createBlobSource list", () => {
  it("follows the cursor until the listing has no more pages", async () => {
    listMock
      .mockResolvedValueOnce(page([blob("a.png"), blob("b.png")], "cursor-1"))
      .mockResolvedValueOnce(page([blob("c.png")]));

    const items = await createBlobSource({ BLOB_READ_WRITE_TOKEN: "x" }).list();

    expect(items.map((i) => i.pathname)).toEqual(["a.png", "b.png", "c.png"]);
    expect(listMock).toHaveBeenCalledTimes(2);
    expect(listMock.mock.calls[0][0]).toMatchObject({ limit: 1000 });
    expect(listMock.mock.calls[0][0]?.cursor).toBeUndefined();
    expect(listMock.mock.calls[1][0]).toMatchObject({ cursor: "cursor-1" });
  });

  it("maps a listing entry to a BlobItem with an ISO upload time", async () => {
    listMock.mockResolvedValueOnce(page([blob("sales-files/deal.pdf", 1234, '"abc123"')]));

    const [item] = await createBlobSource({ BLOB_READ_WRITE_TOKEN: "x" }).list();

    expect(item).toEqual({
      store: "main",
      pathname: "sales-files/deal.pdf",
      size: 1234,
      etag: '"abc123"',
      uploadedAt: "2026-12-01T10:00:00.000Z",
    });
  });

  it("skips the backups/ prefix so the daily JSON backups are not copied again", async () => {
    listMock.mockResolvedValueOnce(page([blob("backups/2026-12-01.json"), blob("sales-files/a.pdf"), blob("backups-notes.txt")]));

    const items = await createBlobSource({ BLOB_READ_WRITE_TOKEN: "x" }).list();

    expect(items.map((i) => i.pathname)).toEqual(["sales-files/a.pdf", "backups-notes.txt"]);
  });

  it("lists the main store with the SDK's own credentials and the assets store with its own token", async () => {
    listMock.mockImplementation((async (options?: { token?: string }) =>
      page([blob(options?.token ? "assets/x.png" : "sales-files/y.pdf")])) as never);

    const items = await createBlobSource(BOTH).list();

    expect(items.map((i) => `${i.store}:${i.pathname}`).sort()).toEqual(["assets:assets/x.png", "main:sales-files/y.pdf"]);
    const optionsSeen = listMock.mock.calls.map((call) => call[0] as { token?: string });
    expect(optionsSeen.filter((o) => o.token === undefined)).toHaveLength(1);
    expect(optionsSeen.filter((o) => o.token === "assets-token-value")).toHaveLength(1);
  });

  it("treats BLOB_STORE_ID (the OIDC setup) as main-store credentials", async () => {
    listMock.mockResolvedValueOnce(page([blob("a.png")]));
    const items = await createBlobSource({ BLOB_STORE_ID: "store_abc" }).list();
    expect(items).toHaveLength(1);
    expect(listMock).toHaveBeenCalledTimes(1);
  });

  it("skips a store whose credentials are unset, warning once per skipped store and never printing a value", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    listMock.mockResolvedValue(page([blob("assets/x.png")]));

    const items = await createBlobSource({ ASSETS_READ_WRITE_TOKEN: "assets-token-value" }).list();

    expect(items.map((i) => i.store)).toEqual(["assets"]);
    expect(listMock).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain("main");
    expect(JSON.stringify(warn.mock.calls)).not.toContain("assets-token-value");
  });

  it("lists nothing, with one warning for each store, when neither store has credentials", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await createBlobSource({}).list()).toEqual([]);
    expect(listMock).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it("does not loop forever when a page says there is more but gives no cursor", async () => {
    listMock.mockResolvedValue({ blobs: [blob("a.png")], hasMore: true } as never);
    await expect(createBlobSource({ BLOB_READ_WRITE_TOKEN: "x" }).list()).rejects.toThrow(/cursor/i);
  });
});

describe("createBlobSource list when a store cannot be listed", () => {
  it("throws a BlobListError that names the failed store and carries what the other store returned", async () => {
    listMock.mockImplementation((async (options?: { token?: string }) => {
      if (options?.token) throw new Error("assets store is down");
      return page([blob("sales-files/a.pdf")]);
    }) as never);

    const error = await createBlobSource(BOTH).list().catch((e: unknown) => e);

    expect(error).toBeInstanceOf(BlobListError);
    const listError = error as BlobListError;
    expect(listError.failedStores).toEqual(["assets"]);
    expect(listError.items.map((i) => i.pathname)).toEqual(["sales-files/a.pdf"]);
    expect(listError.message).toMatch(/assets/);
  });

  it("names both stores when neither can be listed", async () => {
    listMock.mockRejectedValue(new Error("everything is down"));

    const error = (await createBlobSource(BOTH).list().catch((e: unknown) => e)) as BlobListError;

    expect(error).toBeInstanceOf(BlobListError);
    expect(error.failedStores).toEqual(["main", "assets"]);
    expect(error.items).toEqual([]);
  });
});

describe("createBlobSource open", () => {
  it("streams the file from the private main store without the CDN cache", async () => {
    getMock.mockResolvedValueOnce({ statusCode: 200, stream: webStream("hello bytes"), headers: new Headers(), blob: {} } as never);
    const source = createBlobSource(BOTH);

    const stream = await source.open({ store: "main", pathname: "sales-files/a.pdf", size: 11, etag: '"e"', uploadedAt: "2026-12-01T10:00:00.000Z" });

    expect(await readAll(stream)).toBe("hello bytes");
    expect(getMock).toHaveBeenCalledWith("sales-files/a.pdf", { access: "private", useCache: false });
  });

  it("reads the public assets store with the assets token", async () => {
    getMock.mockResolvedValueOnce({ statusCode: 200, stream: webStream("png"), headers: new Headers(), blob: {} } as never);

    const stream = await createBlobSource(BOTH).open({ store: "assets", pathname: "assets/x.png", size: 3, etag: '"e"', uploadedAt: "2026-12-01T10:00:00.000Z" });

    expect(await readAll(stream)).toBe("png");
    expect(getMock).toHaveBeenCalledWith("assets/x.png", { access: "public", useCache: false, token: "assets-token-value" });
  });

  it("throws when the file is gone", async () => {
    getMock.mockResolvedValueOnce(null);
    await expect(
      createBlobSource(BOTH).open({ store: "main", pathname: "gone.pdf", size: 1, etag: '"e"', uploadedAt: "2026-12-01T10:00:00.000Z" })
    ).rejects.toThrow(/gone\.pdf/);
  });

  it("throws on a response that is not a full 200 with a body", async () => {
    getMock.mockResolvedValueOnce({ statusCode: 304, stream: null, headers: new Headers(), blob: {} } as never);
    await expect(
      createBlobSource(BOTH).open({ store: "main", pathname: "a.pdf", size: 1, etag: '"e"', uploadedAt: "2026-12-01T10:00:00.000Z" })
    ).rejects.toThrow(/a\.pdf/);
  });

  it("throws for a file of a store that is not configured", async () => {
    await expect(
      createBlobSource({ BLOB_READ_WRITE_TOKEN: "x" }).open({
        store: "assets",
        pathname: "assets/x.png",
        size: 1,
        etag: '"e"',
        uploadedAt: "2026-12-01T10:00:00.000Z",
      })
    ).rejects.toThrow(/assets/);
    expect(getMock).not.toHaveBeenCalled();
  });
});
