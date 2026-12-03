import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { LocalFolderStore } from "@/lib/drive/local-folder-store";

import type { SeedTree } from "./store-contract";

/** Writes a SeedTree to disk: a string or Buffer becomes a file, an object a directory. */
export async function writeSeedTree(dir: string, tree: SeedTree): Promise<void> {
  await mkdir(dir, { recursive: true });
  for (const [name, node] of Object.entries(tree)) {
    if (typeof node === "string" || Buffer.isBuffer(node)) {
      await writeFile(join(dir, name), node);
    } else {
      await writeSeedTree(join(dir, name), node);
    }
  }
}

/**
 * A LocalFolderStore over a fresh temp directory. Fill it with `seed`, and
 * call `cleanup` when the test is done (the directory is deleted).
 */
export async function createTempFolderStore(
  tree: SeedTree = {}
): Promise<{ store: LocalFolderStore; dir: string; seed: (t: SeedTree) => Promise<void>; cleanup: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), "local-folder-store-"));
  await writeSeedTree(dir, tree);
  return {
    store: new LocalFolderStore(dir),
    dir,
    seed: (t) => writeSeedTree(dir, t),
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}
