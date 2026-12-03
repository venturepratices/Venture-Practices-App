import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { gunzipSync } from "node:zlib";

import { MemoryDriveStore } from "@/lib/drive/memory-store";
import type { DriveEntry, DriveStore } from "@/lib/drive/types";

/** Helpers for inspecting, copying and damaging Drive stores in the round-trip test. */

/**
 * True when `needle` can be read out of the stored bytes, either directly or after
 * gunzipping them (a plaintext part is gzip, so a plain byte search alone would
 * prove nothing). An encrypted file is neither readable nor gzip.
 */
export function readableIn(bytes: Buffer, needle: string): boolean {
  const wanted = Buffer.from(needle, "utf8");
  if (bytes.includes(wanted)) return true;
  try {
    return gunzipSync(bytes).includes(wanted);
  } catch {
    return false;
  }
}

type Visit = (path: string, entry: DriveEntry) => Promise<void>;

/** Walks every file and folder under the root, depth first, calling `visit` with its path from the root. */
async function walk(store: DriveStore, visit: Visit, folderId = store.rootId, prefix = ""): Promise<void> {
  for (const entry of await store.list(folderId)) {
    const path = `${prefix}${entry.name}`;
    await visit(path, entry);
    if (entry.isFolder) await walk(store, visit, entry.id, `${path}/`);
  }
}

/** Every folder and file with its size and md5: two vaults with the same fingerprint hold the same bytes in the same places. */
export async function fingerprint(store: DriveStore): Promise<string[]> {
  const lines: string[] = [];
  await walk(store, async (path, entry) => {
    lines.push(entry.isFolder ? `${path}/` : `${path}|${entry.size}|${entry.md5}`);
  });
  return lines.sort();
}

/** A full copy of a store in a new MemoryDriveStore, keeping each file's appProperties (the pool files carry their etag and checksum there). */
export async function cloneStore(source: DriveStore): Promise<MemoryDriveStore> {
  const copy = new MemoryDriveStore();

  async function copyFolder(sourceId: string, targetId: string): Promise<void> {
    for (const entry of await source.list(sourceId)) {
      if (entry.isFolder) {
        await copyFolder(entry.id, await copy.ensureFolder(targetId, entry.name));
      } else {
        await copy.upload(targetId, entry.name, await source.download(entry.id), { appProperties: entry.appProperties });
      }
    }
  }
  await copyFolder(source.rootId, copy.rootId);
  return copy;
}

/** The entry at `path` (names from the root, "/" separated) and the id of the folder it is in. */
export async function locate(store: DriveStore, path: string): Promise<{ entry: DriveEntry; folderId: string }> {
  const names = path.split("/");
  let folderId = store.rootId;
  for (const [i, name] of names.entries()) {
    const entry = (await store.list(folderId)).find((e) => e.name === name);
    if (!entry) throw new Error(`The test vault has no ${names.slice(0, i + 1).join("/")}`);
    if (i === names.length - 1) return { entry, folderId };
    folderId = entry.id;
  }
  throw new Error("unreachable");
}

/** Flips one byte of a stored file (replacing it in place) and returns the new bytes. */
export async function flipByte(store: DriveStore, path: string, offset: number): Promise<Buffer> {
  const { entry, folderId } = await locate(store, path);
  const bytes = await store.download(entry.id);
  const at = Math.min(offset, bytes.length - 1);
  bytes[at] = bytes[at] ^ 0xff;
  await store.upload(folderId, entry.name, bytes, { appProperties: entry.appProperties });
  return bytes;
}

/** The parts of a run's plain manifest.json that the tamper checks edit. */
export type ManifestJson = { tables: Record<string, { parts: { file: string; rows: number; bytes: number; sha256: string; crypt?: { nonce: string; tag: string } }[] }> };

/**
 * Rewrites a run's plain manifest.json, the way an attacker who also changed a stored file would
 * (the manifest is not secret and not locked; only its files are).
 */
export async function editManifest(store: DriveStore, runId: string, edit: (manifest: ManifestJson) => void): Promise<void> {
  const { entry, folderId } = await locate(store, `daily/${runId}/manifest.json`);
  const manifest = JSON.parse((await store.download(entry.id)).toString("utf8")) as ManifestJson;
  edit(manifest);
  await store.upload(folderId, "manifest.json", Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8"));
}

export async function trashFile(store: DriveStore, path: string): Promise<void> {
  await store.trash((await locate(store, path)).entry.id);
}

/** Writes a store to a folder on disk, the way a downloaded copy of the Drive vault looks. */
export async function writeStoreToDir(store: DriveStore, dir: string): Promise<void> {
  await walk(store, async (path, entry) => {
    const target = join(dir, ...path.split("/"));
    if (entry.isFolder) {
      await mkdir(target, { recursive: true });
    } else {
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, await store.download(entry.id));
    }
  });
}
