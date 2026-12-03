import { createHash } from "node:crypto";
import { Readable } from "node:stream";

import { describe, expect, it, type TestContext } from "vitest";

import type { DriveEntry, DriveStore } from "@/lib/drive/types";

/**
 * The shared behaviour every DriveStore must have: MemoryDriveStore,
 * LocalFolderStore, and the Google store (Task 2 reuses this file).
 *
 * `makeStore` is called once per test and must return a fresh, empty store.
 * Each store supplies its own `seed`, because a read-only store cannot be
 * filled through its own interface: LocalFolderStore writes into a temp
 * directory, the others use `seedViaWrites`.
 *
 * Tests are split in two groups. "reading" runs against every store.
 * "writing" runs only when the harness says `writable: true`; a read-only
 * store skips that whole group.
 */

/** A folder tree to pre-populate: a string or Buffer is a file, an object is a folder. */
export type SeedTree = { [name: string]: Buffer | string | SeedTree };

export type StoreHarness = {
  store: DriveStore;
  writable: boolean;
  /** Puts `tree` under the store's root. Called at most once per store. */
  seed(tree: SeedTree): Promise<void>;
  cleanup?(): Promise<void>;
};

export type MakeStore = () => Promise<StoreHarness> | StoreHarness;

/** Fills a writable store through its own public methods. */
export async function seedViaWrites(store: DriveStore, tree: SeedTree, parentId: string = store.rootId): Promise<void> {
  for (const [name, node] of Object.entries(tree)) {
    if (typeof node === "string" || Buffer.isBuffer(node)) {
      await store.upload(parentId, name, Buffer.from(node));
    } else {
      const folderId = await store.ensureFolder(parentId, name);
      await seedViaWrites(store, node, folderId);
    }
  }
}

const md5Hex = (b: Buffer): string => createHash("md5").update(b).digest("hex");

async function readAll(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk as Uint8Array));
  return Buffer.concat(chunks);
}

async function entryNamed(store: DriveStore, folderId: string, name: string): Promise<DriveEntry> {
  const found = (await store.list(folderId)).find((e) => e.name === name);
  if (!found) throw new Error(`expected "${name}" in folder "${folderId}"`);
  return found;
}

const names = (entries: DriveEntry[]): string[] => entries.map((e) => e.name).sort();

export function describeDriveStoreContract(name: string, makeStore: MakeStore): void {
  describe(`DriveStore contract: ${name}`, () => {
    function contractTest(
      title: string,
      kind: "read" | "write",
      body: (h: StoreHarness) => Promise<void>
    ): void {
      it(title, async (ctx: TestContext) => {
        const harness = await makeStore();
        try {
          if (kind === "write" && !harness.writable) ctx.skip("store is read-only");
          await body(harness);
        } finally {
          await harness.cleanup?.();
        }
      });
    }

    describe("reading (every store)", () => {
      contractTest("lists files and folders with sizes, checksums and times", "read", async ({ store, seed }) => {
        const bytes = Buffer.from([0, 1, 2, 255, 254]);
        await seed({ "a.txt": "hello", sub: { "b.bin": bytes } });

        const root = await store.list(store.rootId);
        expect(names(root)).toEqual(["a.txt", "sub"]);

        const file = root.find((e) => e.name === "a.txt")!;
        expect(file.isFolder).toBe(false);
        expect(file.size).toBe(5);
        expect(file.md5 === null || file.md5 === md5Hex(Buffer.from("hello"))).toBe(true);
        expect(Number.isNaN(Date.parse(file.modifiedTime))).toBe(false);
        expect(file.appProperties).toEqual({});

        const folder = root.find((e) => e.name === "sub")!;
        expect(folder.isFolder).toBe(true);
        expect(folder.size).toBeNull();
        expect(folder.md5).toBeNull();
      });

      contractTest("an empty store lists nothing", "read", async ({ store }) => {
        expect(await store.list(store.rootId)).toEqual([]);
      });

      contractTest("walks nested folders using the ids list returns", "read", async ({ store, seed }) => {
        await seed({ daily: { "2026-12-03": { "manifest.json": "{}" } } });
        const daily = await entryNamed(store, store.rootId, "daily");
        const run = await entryNamed(store, daily.id, "2026-12-03");
        expect(names(await store.list(run.id))).toEqual(["manifest.json"]);
      });

      contractTest("download returns the exact bytes, including non-text bytes", "read", async ({ store, seed }) => {
        const bytes = Buffer.from([0, 255, 128, 10, 13, 0, 200]);
        await seed({ "blob.bin": bytes });
        const entry = await entryNamed(store, store.rootId, "blob.bin");
        expect((await store.download(entry.id)).equals(bytes)).toBe(true);
      });

      contractTest("openStream yields the same bytes as download", "read", async ({ store, seed }) => {
        const bytes = Buffer.alloc(200_000, 7);
        await seed({ "big.bin": bytes });
        const entry = await entryNamed(store, store.rootId, "big.bin");
        const streamed = await readAll(await store.openStream(entry.id));
        expect(streamed.equals(bytes)).toBe(true);
      });

      contractTest("download of an unknown id rejects", "read", async ({ store }) => {
        await expect(store.download("does-not-exist")).rejects.toThrow();
      });

      contractTest("download of a folder rejects", "read", async ({ store, seed }) => {
        await seed({ sub: { "x.txt": "x" } });
        const folder = await entryNamed(store, store.rootId, "sub");
        await expect(store.download(folder.id)).rejects.toThrow();
      });

      contractTest("list of an unknown folder id rejects", "read", async ({ store }) => {
        await expect(store.list("does-not-exist")).rejects.toThrow();
      });

      contractTest("capabilities says whether the store can add and trash files", "read", async ({ store, writable }) => {
        const expected = writable ? { canAdd: true, canTrash: true } : { canAdd: false, canTrash: false };
        expect(await store.capabilities()).toEqual(expected);
      });
    });

    describe("writing (skipped for read-only stores)", () => {
      contractTest("upload creates a file that list reports with its real size and md5", "write", async ({ store }) => {
        const bytes = Buffer.from("backup bytes");
        const entry = await store.upload(store.rootId, "one.txt", bytes);
        expect(entry.name).toBe("one.txt");
        expect(entry.isFolder).toBe(false);
        expect(entry.size).toBe(bytes.length);
        expect(entry.md5).toBe(md5Hex(bytes));

        const listed = await entryNamed(store, store.rootId, "one.txt");
        expect(listed.id).toBe(entry.id);
        expect(listed.size).toBe(bytes.length);
        expect(listed.md5).toBe(md5Hex(bytes));
        expect((await store.download(entry.id)).equals(bytes)).toBe(true);
      });

      contractTest("upload accepts a stream", "write", async ({ store }) => {
        const bytes = Buffer.alloc(150_000, 3);
        const entry = await store.upload(store.rootId, "streamed.bin", Readable.from([bytes.subarray(0, 70_000), bytes.subarray(70_000)]));
        expect(entry.size).toBe(bytes.length);
        expect(entry.md5).toBe(md5Hex(bytes));
        expect((await store.download(entry.id)).equals(bytes)).toBe(true);
      });

      contractTest("upload keeps appProperties", "write", async ({ store }) => {
        await store.upload(store.rootId, "tagged.json", Buffer.from("{}"), {
          mimeType: "application/json",
          appProperties: { runId: "2026-12-03", kind: "manifest" },
        });
        const listed = await entryNamed(store, store.rootId, "tagged.json");
        expect(listed.appProperties).toEqual({ runId: "2026-12-03", kind: "manifest" });
      });

      contractTest("uploading the same name again replaces the file", "write", async ({ store }) => {
        await store.upload(store.rootId, "same.txt", Buffer.from("first version"));
        const second = await store.upload(store.rootId, "same.txt", Buffer.from("v2"));

        const listed = (await store.list(store.rootId)).filter((e) => e.name === "same.txt");
        expect(listed).toHaveLength(1);
        expect(listed[0].size).toBe(2);
        expect(listed[0].md5).toBe(md5Hex(Buffer.from("v2")));
        expect((await store.download(second.id)).toString()).toBe("v2");
      });

      contractTest("the same name in a different folder is a different file", "write", async ({ store }) => {
        const a = await store.ensureFolder(store.rootId, "a");
        const b = await store.ensureFolder(store.rootId, "b");
        const inA = await store.upload(a, "x.txt", Buffer.from("in a"));
        const inB = await store.upload(b, "x.txt", Buffer.from("in b"));
        expect((await store.download(inA.id)).toString()).toBe("in a");
        expect((await store.download(inB.id)).toString()).toBe("in b");
      });

      contractTest("list hides trashed files and trashed folders", "write", async ({ store }) => {
        const file = await store.upload(store.rootId, "gone.txt", Buffer.from("x"));
        await store.upload(store.rootId, "kept.txt", Buffer.from("y"));
        const folderId = await store.ensureFolder(store.rootId, "gone-folder");

        await store.trash(file.id);
        await store.trash(folderId);

        expect(names(await store.list(store.rootId))).toEqual(["kept.txt"]);
      });

      contractTest("uploading a name whose old file was trashed creates a fresh file", "write", async ({ store }) => {
        const first = await store.upload(store.rootId, "again.txt", Buffer.from("old"));
        await store.trash(first.id);
        const second = await store.upload(store.rootId, "again.txt", Buffer.from("new"));

        const listed = (await store.list(store.rootId)).filter((e) => e.name === "again.txt");
        expect(listed).toHaveLength(1);
        expect((await store.download(listed[0].id)).toString()).toBe("new");
        expect(second.id).toBe(listed[0].id);
      });

      contractTest("copy duplicates the bytes under a new name and leaves the original", "write", async ({ store }) => {
        const bytes = Buffer.from("copy me");
        const src = await store.ensureFolder(store.rootId, "daily");
        const dst = await store.ensureFolder(store.rootId, "monthly");
        const original = await store.upload(src, "manifest.json", bytes);

        const copied = await store.copy(original.id, dst, "manifest-copy.json");

        expect(copied.id).not.toBe(original.id);
        expect(copied.name).toBe("manifest-copy.json");
        expect(copied.size).toBe(bytes.length);
        expect(copied.md5).toBe(md5Hex(bytes));
        expect((await store.download(copied.id)).equals(bytes)).toBe(true);
        expect(names(await store.list(dst))).toEqual(["manifest-copy.json"]);
        expect(names(await store.list(src))).toEqual(["manifest.json"]);
        expect((await store.download(original.id)).equals(bytes)).toBe(true);
      });

      contractTest("copy onto an existing name replaces it, like upload", "write", async ({ store }) => {
        const dst = await store.ensureFolder(store.rootId, "dst");
        const src = await store.upload(store.rootId, "src.txt", Buffer.from("fresh"));
        await store.upload(dst, "target.txt", Buffer.from("stale"));

        await store.copy(src.id, dst, "target.txt");

        const listed = await store.list(dst);
        expect(listed).toHaveLength(1);
        expect((await store.download(listed[0].id)).toString()).toBe("fresh");
      });

      contractTest("ensureFolder is idempotent", "write", async ({ store }) => {
        const first = await store.ensureFolder(store.rootId, "daily");
        const second = await store.ensureFolder(store.rootId, "daily");
        expect(second).toBe(first);
        const folders = (await store.list(store.rootId)).filter((e) => e.name === "daily");
        expect(folders).toHaveLength(1);
        expect(folders[0].isFolder).toBe(true);
        expect(folders[0].id).toBe(first);
      });

      contractTest("ensureFolder makes a fresh folder when the old one was trashed", "write", async ({ store }) => {
        const first = await store.ensureFolder(store.rootId, "daily");
        await store.trash(first);
        const second = await store.ensureFolder(store.rootId, "daily");
        expect(second).not.toBe(first);
        expect(names(await store.list(store.rootId))).toEqual(["daily"]);
      });

      contractTest("upload into an unknown folder rejects", "write", async ({ store }) => {
        await expect(store.upload("does-not-exist", "x.txt", Buffer.from("x"))).rejects.toThrow();
      });

      contractTest("trash of an unknown id rejects", "write", async ({ store }) => {
        await expect(store.trash("does-not-exist")).rejects.toThrow();
      });

      contractTest("checkWritable resolves when the store accepts writes", "write", async ({ store }) => {
        await expect(store.checkWritable()).resolves.toBeUndefined();
      });
    });
  });
}
