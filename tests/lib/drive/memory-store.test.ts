import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import { MemoryDriveStore } from "@/lib/drive/memory-store";

import { describeDriveStoreContract, seedViaWrites } from "./store-contract";

describeDriveStoreContract("MemoryDriveStore", () => {
  const store = new MemoryDriveStore();
  return { store, writable: true, seed: (tree) => seedViaWrites(store, tree) };
});

describe("MemoryDriveStore.files()", () => {
  it("returns every live file with its path, name, size, real md5 and bytes", async () => {
    const store = new MemoryDriveStore();
    const daily = await store.ensureFolder(store.rootId, "daily");
    const run = await store.ensureFolder(daily, "2026-12-03");
    await store.upload(run, "manifest.json", Buffer.from("{}"));
    await store.upload(store.rootId, "README.txt", Buffer.from("hi"));

    const files = store.files();

    expect(files.map((f) => f.path)).toEqual(["README.txt", "daily/2026-12-03/manifest.json"]);
    const manifest = files.find((f) => f.name === "manifest.json")!;
    expect(manifest.size).toBe(2);
    expect(manifest.md5).toBe(createHash("md5").update("{}").digest("hex"));
    expect(manifest.bytes.toString()).toBe("{}");
  });

  it("leaves out trashed files and everything inside a trashed folder", async () => {
    const store = new MemoryDriveStore();
    const folder = await store.ensureFolder(store.rootId, "old");
    await store.upload(folder, "inside.txt", Buffer.from("x"));
    const loose = await store.upload(store.rootId, "loose.txt", Buffer.from("y"));
    await store.upload(store.rootId, "kept.txt", Buffer.from("z"));

    await store.trash(folder);
    await store.trash(loose.id);

    expect(store.files().map((f) => f.path)).toEqual(["kept.txt"]);
  });

  it("returns copies, so changing a result never changes the store", async () => {
    const store = new MemoryDriveStore();
    const entry = await store.upload(store.rootId, "a.txt", Buffer.from("abc"), { appProperties: { k: "v" } });
    store.files()[0].bytes.fill(0);
    entry.appProperties.k = "changed";

    expect((await store.download(entry.id)).toString()).toBe("abc");
    expect((await store.list(store.rootId))[0].appProperties).toEqual({ k: "v" });
  });
});

describe("MemoryDriveStore.failNth()", () => {
  it("makes the n-th future call of that operation throw once, counting from 1", async () => {
    const store = new MemoryDriveStore();
    const boom = new Error("drive exploded");
    store.failNth("upload", 2, boom);

    await expect(store.upload(store.rootId, "one.txt", Buffer.from("1"))).resolves.toBeDefined();
    await expect(store.upload(store.rootId, "two.txt", Buffer.from("2"))).rejects.toBe(boom);
    await expect(store.upload(store.rootId, "three.txt", Buffer.from("3"))).resolves.toBeDefined();

    expect(store.files().map((f) => f.name)).toEqual(["one.txt", "three.txt"]);
  });

  it("fails the very next call when n is 1, and only once", async () => {
    const store = new MemoryDriveStore();
    const boom = new Error("flaky");
    store.failNth("list", 1, boom);

    await expect(store.list(store.rootId)).rejects.toBe(boom);
    await expect(store.list(store.rootId)).resolves.toEqual([]);
  });

  it("counts each operation separately", async () => {
    const store = new MemoryDriveStore();
    const boom = new Error("upload only");
    store.failNth("upload", 1, boom);

    await store.list(store.rootId);
    await store.ensureFolder(store.rootId, "f");
    await expect(store.upload(store.rootId, "x.txt", Buffer.from("x"))).rejects.toBe(boom);
  });

  it("starts counting from the moment it is armed", async () => {
    const store = new MemoryDriveStore();
    await store.upload(store.rootId, "before.txt", Buffer.from("x"));
    const boom = new Error("late");
    store.failNth("upload", 1, boom);

    await expect(store.upload(store.rootId, "after.txt", Buffer.from("x"))).rejects.toBe(boom);
  });

  it("supports several armed failures for the same operation", async () => {
    const store = new MemoryDriveStore();
    const first = new Error("first");
    const third = new Error("third");
    store.failNth("download", 1, first);
    store.failNth("download", 3, third);
    const entry = await store.upload(store.rootId, "d.txt", Buffer.from("d"));

    await expect(store.download(entry.id)).rejects.toBe(first);
    await expect(store.download(entry.id)).resolves.toBeDefined();
    await expect(store.download(entry.id)).rejects.toBe(third);
    await expect(store.download(entry.id)).resolves.toBeDefined();
  });

  it("fires two failures armed for the same call on that call and the next, never dropping one", async () => {
    const store = new MemoryDriveStore();
    const a = new Error("a");
    const b = new Error("b");
    store.failNth("list", 1, a);
    store.failNth("list", 1, b);

    await expect(store.list(store.rootId)).rejects.toBe(a);
    await expect(store.list(store.rootId)).rejects.toBe(b);
    await expect(store.list(store.rootId)).resolves.toEqual([]);
  });

  it("refuses an n below 1", () => {
    const store = new MemoryDriveStore();
    expect(() => store.failNth("list", 0, new Error("x"))).toThrow();
    expect(() => store.failNth("list", 1.5, new Error("x"))).toThrow();
  });

  it("changes nothing in the store when a write is made to fail", async () => {
    const store = new MemoryDriveStore();
    const entry = await store.upload(store.rootId, "keep.txt", Buffer.from("original"));
    store.failNth("upload", 1, new Error("nope"));

    await expect(store.upload(store.rootId, "keep.txt", Buffer.from("overwritten"))).rejects.toThrow("nope");

    expect((await store.download(entry.id)).toString()).toBe("original");
  });

  it("applies to every store operation", async () => {
    const store = new MemoryDriveStore();
    const entry = await store.upload(store.rootId, "f.txt", Buffer.from("f"));
    const ops = {
      ensureFolder: () => store.ensureFolder(store.rootId, "x"),
      list: () => store.list(store.rootId),
      upload: () => store.upload(store.rootId, "u.txt", Buffer.from("u")),
      download: () => store.download(entry.id),
      openStream: () => store.openStream(entry.id),
      copy: () => store.copy(entry.id, store.rootId, "c.txt"),
      trash: () => store.trash(entry.id),
      checkWritable: () => store.checkWritable(),
    } as const;

    for (const [op, call] of Object.entries(ops)) {
      const boom = new Error(`${op} failed`);
      store.failNth(op as keyof typeof ops, 1, boom);
      await expect(call()).rejects.toBe(boom);
    }
  });
});
