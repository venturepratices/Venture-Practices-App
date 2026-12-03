import { createReadStream } from "node:fs";
import type { Stats } from "node:fs";
import { readFile, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import type { Readable } from "node:stream";

import type { DriveCapabilities, DriveEntry, DriveStore } from "./types";

/**
 * A read-only DriveStore over a copy of the Drive vault folder that someone
 * downloaded to disk, so a restore works with no Google access at all.
 *
 * Each Drive folder is a directory and each file is a file. An entry's id is
 * its path from the downloaded folder, written with "/" (for example
 * "daily/2026-12-03/manifest.json"); the root's id is the empty string.
 *
 * Every write method throws. `md5` is always null: nothing is hashed just to
 * list a folder, and the manifest's sha256 values are the integrity check.
 */
export class LocalFolderStore implements DriveStore {
  readonly rootId = "";

  private readonly rootDir: string;

  /** `rootDir` is the downloaded vault folder (the one that holds `daily/` and `monthly/`). */
  constructor(rootDir: string) {
    this.rootDir = rootDir;
  }

  async list(folderId: string): Promise<DriveEntry[]> {
    const dir = this.resolve(folderId);
    const info = await statOrNull(dir);
    if (!info) throw new Error(`No folder with id "${folderId}" in the backup folder`);
    if (!info.isDirectory()) throw new Error(`"${folderId}" is a file, not a folder`);

    const names = await readdir(dir);
    const entries = await Promise.all(
      names.map(async (name): Promise<DriveEntry | null> => {
        const child = await statOrNull(join(dir, name));
        if (!child || (!child.isFile() && !child.isDirectory())) return null;
        return {
          id: folderId === "" ? name : `${folderId}/${name}`,
          name,
          isFolder: child.isDirectory(),
          size: child.isDirectory() ? null : child.size,
          md5: null,
          modifiedTime: child.mtime.toISOString(),
          appProperties: {},
        };
      })
    );
    return entries.filter((e): e is DriveEntry => e !== null).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  }

  async download(fileId: string): Promise<Buffer> {
    const path = await this.fileOnDisk(fileId);
    return readFile(path);
  }

  async openStream(fileId: string): Promise<Readable> {
    const path = await this.fileOnDisk(fileId);
    return createReadStream(path);
  }

  /** A downloaded copy can only be read. */
  async capabilities(): Promise<DriveCapabilities> {
    return { canAdd: false, canTrash: false };
  }

  // Write methods: every one refuses. They are typed from DriveStore so callers see the full signatures.
  readonly ensureFolder: DriveStore["ensureFolder"] = async () => {
    throw readOnlyError("create a folder");
  };

  readonly upload: DriveStore["upload"] = async () => {
    throw readOnlyError("upload a file");
  };

  readonly copy: DriveStore["copy"] = async () => {
    throw readOnlyError("copy a file");
  };

  readonly trash: DriveStore["trash"] = async () => {
    throw readOnlyError("trash anything");
  };

  readonly checkWritable: DriveStore["checkWritable"] = async () => {
    throw readOnlyError("write");
  };

  private async fileOnDisk(fileId: string): Promise<string> {
    const path = this.resolve(fileId);
    const info = await statOrNull(path);
    if (!info) throw new Error(`No file with id "${fileId}" in the backup folder`);
    if (!info.isFile()) throw new Error(`"${fileId}" is a folder, not a file`);
    return path;
  }

  /** The path on disk for an id, refusing any id that could point outside the downloaded folder. */
  private resolve(id: string): string {
    if (id === "") return this.rootDir;
    const unsafe =
      id.includes("\0") ||
      id.includes("\\") ||
      id.startsWith("/") ||
      /^[A-Za-z]:/.test(id) ||
      id.split("/").some((segment) => segment === "" || segment === "." || segment === "..");
    if (unsafe) throw new Error(`"${id}" does not point to a place inside the backup folder`);
    return join(this.rootDir, ...id.split("/"));
  }
}

function readOnlyError(action: string): Error {
  return new Error(`This backup folder is read-only (a downloaded copy), so it cannot ${action}.`);
}

async function statOrNull(path: string): Promise<Stats | null> {
  try {
    return await stat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" || (error as NodeJS.ErrnoException).code === "ENOTDIR") return null;
    throw error;
  }
}
