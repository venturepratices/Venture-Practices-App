import { Readable } from "node:stream";

import type { DatabaseSnapshot } from "@/lib/backup";
import { MemoryDriveStore } from "@/lib/drive/memory-store";
import type { BlobItem, BlobSource, DriveStore } from "@/lib/drive/types";

/** `n` small rows for a fake table. */
export function rows(n: number, prefix = "row"): { id: string; name: string }[] {
  return Array.from({ length: n }, (_, i) => ({ id: `${prefix}-${i}`, name: `${prefix} number ${i}` }));
}

/**
 * A snapshot with exactly these tables (keys are the plural snapshot names). It claims snapshot version 2, an older
 * version, because the restore holds a backup of the CURRENT version (3) to the full table list of a real snapshot and
 * these small ones do not have it. The real createDatabaseSnapshot (version 3, every table) is used where a test needs one.
 */
export function fakeSnapshot(tables: Record<string, unknown[]>): DatabaseSnapshot {
  return {
    version: 2,
    createdAt: "2026-12-03T09:59:00.000Z",
    counts: Object.fromEntries(Object.entries(tables).map(([key, value]) => [key, value.length])),
    tables,
  } as unknown as DatabaseSnapshot;
}

/** The snapshot most tests use: two real tables and the two login tables that are left out. */
export function defaultTables(): Record<string, unknown[]> {
  return { teamMembers: rows(2, "member"), clients: rows(3, "client"), sessions: rows(5, "session"), verificationTokens: rows(1, "token") };
}

/**
 * A BlobSource with in-memory files. `opened` counts open() calls per pathname,
 * and `onOpen` can replace what open() does (throw, hang, stream too few bytes).
 */
export class FakeBlobSource implements BlobSource {
  readonly opened = new Map<string, number>();
  onOpen: ((item: BlobItem, content: Buffer) => Promise<Readable> | Readable) | null = null;
  /** When set, list() throws it (a BlobListError carries what the other store returned). */
  listError: Error | null = null;
  private readonly entries: { item: BlobItem; content: Buffer }[] = [];

  add(pathname: string, content: string | Buffer, opts: { store?: "main" | "assets"; etag?: string; size?: number } = {}): BlobItem {
    const bytes = Buffer.from(content);
    const item: BlobItem = {
      store: opts.store ?? "main",
      pathname,
      size: opts.size ?? bytes.length,
      etag: opts.etag ?? `"etag-${pathname.replace(/[^A-Za-z0-9]/g, "")}-v1"`,
      uploadedAt: "2026-12-01T10:00:00.000Z",
    };
    this.entries.push({ item, content: bytes });
    return item;
  }

  /** A new version of a file: same pathname, new etag and bytes. */
  replace(pathname: string, content: string | Buffer, etag: string): void {
    const index = this.entries.findIndex((e) => e.item.pathname === pathname);
    const bytes = Buffer.from(content);
    this.entries[index] = { item: { ...this.entries[index].item, etag, size: bytes.length }, content: bytes };
  }

  async list(): Promise<BlobItem[]> {
    if (this.listError) throw this.listError;
    return this.entries.map((e) => ({ ...e.item }));
  }

  async open(item: BlobItem): Promise<Readable> {
    this.opened.set(item.pathname, (this.opened.get(item.pathname) ?? 0) + 1);
    const entry = this.entries.find((e) => e.item.pathname === item.pathname && e.item.store === item.store);
    if (!entry) throw new Error(`No such blob: ${item.pathname}`);
    if (this.onOpen) return this.onOpen(item, entry.content);
    return Readable.from([entry.content]);
  }
}

/** Wraps a store so every upload (by file name) is recorded, in call order, whether it succeeds or not. */
export function recordUploads(store: MemoryDriveStore): { store: DriveStore; names: string[] } {
  const names: string[] = [];
  const wrapped = new Proxy(store, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (prop === "upload") {
        return (folderId: string, name: string, ...rest: unknown[]) => {
          names.push(name);
          return (value as (...args: unknown[]) => unknown).call(target, folderId, name, ...rest);
        };
      }
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { store: wrapped as DriveStore, names };
}
