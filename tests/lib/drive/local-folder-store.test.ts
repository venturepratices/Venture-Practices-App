import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";

import { afterEach, describe, expect, it } from "vitest";

import { LocalFolderStore } from "@/lib/drive/local-folder-store";

import { createTempFolderStore } from "./local-store-helper";
import { describeDriveStoreContract } from "./store-contract";

// Only the read-side contract tests run here: the writing group skips itself
// because the harness says the store is not writable.
describeDriveStoreContract("LocalFolderStore", async () => {
  const { store, seed, cleanup } = await createTempFolderStore();
  return { store, writable: false, seed, cleanup };
});

describe("LocalFolderStore", () => {
  let cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    await Promise.all(cleanups.map((fn) => fn()));
    cleanups = [];
  });
  async function make(tree: Parameters<typeof createTempFolderStore>[0]) {
    const made = await createTempFolderStore(tree);
    cleanups.push(made.cleanup);
    return made;
  }

  it("uses the empty string as the root id", async () => {
    const { store } = await make({});
    expect(store.rootId).toBe("");
  });

  it("gives entries relative POSIX paths as ids", async () => {
    const { store } = await make({ daily: { "2026-12-03": { "manifest.json": "{}" } } });

    const [daily] = await store.list("");
    expect(daily.id).toBe("daily");
    const [run] = await store.list(daily.id);
    expect(run.id).toBe("daily/2026-12-03");
    const [manifest] = await store.list(run.id);
    expect(manifest.id).toBe("daily/2026-12-03/manifest.json");
    expect((await store.download("daily/2026-12-03/manifest.json")).toString()).toBe("{}");
  });

  it("lists entries in name order so results do not depend on the operating system", async () => {
    const { store } = await make({ c: "3", a: "1", b: "2" });
    expect((await store.list("")).map((e) => e.name)).toEqual(["a", "b", "c"]);
  });

  it("opens a stream by path", async () => {
    const { store } = await make({ sub: { "f.txt": "streamed" } });
    const chunks: Buffer[] = [];
    for await (const chunk of (await store.openStream("sub/f.txt")) as Readable) chunks.push(Buffer.from(chunk));
    expect(Buffer.concat(chunks).toString()).toBe("streamed");
  });

  it("works on a directory it was not seeded through (a downloaded Drive folder)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "downloaded-folder-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    await writeFile(join(dir, "README.txt"), "from a person's download");

    const store = new LocalFolderStore(dir);

    expect((await store.list("")).map((e) => e.name)).toEqual(["README.txt"]);
  });

  describe("read-only", () => {
    it("refuses every write with a message that says it is read-only", async () => {
      const { store } = await make({ "a.txt": "a", sub: {} });
      const readOnly = /read-only/i;

      await expect(store.ensureFolder("", "new")).rejects.toThrow(readOnly);
      await expect(store.upload("", "x.txt", Buffer.from("x"))).rejects.toThrow(readOnly);
      await expect(store.copy("a.txt", "sub", "b.txt")).rejects.toThrow(readOnly);
      await expect(store.trash("a.txt")).rejects.toThrow(readOnly);
      await expect(store.checkWritable()).rejects.toThrow(readOnly);
    });

    it("changes nothing on disk when a write is refused", async () => {
      const { store } = await make({ "a.txt": "original" });
      await expect(store.upload("", "a.txt", Buffer.from("overwritten"))).rejects.toThrow();
      await expect(store.trash("a.txt")).rejects.toThrow();
      expect((await store.download("a.txt")).toString()).toBe("original");
    });
  });

  describe("ids that point outside the folder", () => {
    it.each([
      ["parent directory", "../secret.txt"],
      ["parent directory inside a path", "sub/../../secret.txt"],
      ["current directory segment", "./a.txt"],
      ["absolute path", "/etc/passwd"],
      ["windows drive path", "C:/Windows/win.ini"],
      ["backslash separator", "sub\\..\\x"],
      ["empty segment", "sub//a.txt"],
      ["trailing slash", "sub/"],
      ["null byte", "a.txt\0"],
    ])("rejects a %s", async (_label, id) => {
      const { store } = await make({ "a.txt": "a", sub: { "b.txt": "b" } });
      await expect(store.download(id)).rejects.toThrow(/folder/i);
      await expect(store.list(id)).rejects.toThrow(/folder/i);
      await expect(store.openStream(id)).rejects.toThrow(/folder/i);
    });
  });

  it("rejects a file id passed to list and a missing path passed to download", async () => {
    const { store } = await make({ "a.txt": "a" });
    await expect(store.list("a.txt")).rejects.toThrow();
    await expect(store.download("nope/missing.txt")).rejects.toThrow();
  });
});
