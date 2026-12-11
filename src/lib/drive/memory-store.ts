import { createHash } from "node:crypto";
import { Readable } from "node:stream";

import type { DriveCapabilities, DriveEntry, DriveOp, DriveStore, UploadOptions } from "./types";

/**
 * An in-memory DriveStore for unit tests. It behaves like the real Drive
 * store (same-name uploads replace, trashed entries disappear from `list`,
 * md5 is the real MD5), and can be told to fail on purpose with `failNth`.
 * Built with `{ canTrash: false }` it behaves like a Drive role that can add
 * files but not trash them: `trash` throws and `capabilities()` says so.
 */

type Node = {
  id: string;
  parentId: string | null;
  name: string;
  isFolder: boolean;
  bytes: Buffer | null;
  appProperties: Record<string, string>;
  modifiedTime: string;
  trashed: boolean;
};

export type MemoryFile = {
  /** Path from the root with "/" separators, e.g. "daily/2026-12-03/manifest.json". */
  path: string;
  name: string;
  size: number;
  md5: string;
  bytes: Buffer;
};

type PendingFailure = { callsLeft: number; error: Error };

export class MemoryDriveStore implements DriveStore {
  readonly rootId = "root";

  private readonly nodes = new Map<string, Node>();
  private nextId = 1;
  private readonly failures = new Map<DriveOp, PendingFailure[]>();
  private readonly canTrash: boolean;

  /** `canTrash` defaults to true. */
  constructor(opts: { canTrash?: boolean } = {}) {
    this.canTrash = opts.canTrash ?? true;
    this.nodes.set(this.rootId, {
      id: this.rootId,
      parentId: null,
      name: "",
      isFolder: true,
      bytes: null,
      appProperties: {},
      modifiedTime: new Date().toISOString(),
      trashed: false,
    });
  }

  /**
   * Makes the n-th future call of `op` (counting from 1, from now) reject with
   * `error`, once. The failed call changes nothing in the store. May be called
   * several times for one operation.
   */
  failNth(op: DriveOp, n: number, error: Error): void {
    if (!Number.isInteger(n) || n < 1) throw new Error("failNth needs a whole number 1 or higher");
    const pending = this.failures.get(op) ?? [];
    pending.push({ callsLeft: n, error });
    this.failures.set(op, pending);
  }

  /** Every live (not trashed, not inside a trashed folder) file, sorted by path. Copies, so edits do not reach the store. */
  files(): MemoryFile[] {
    const result: MemoryFile[] = [];
    for (const node of this.nodes.values()) {
      if (node.isFolder || this.isTrashed(node)) continue;
      const bytes = node.bytes ?? Buffer.alloc(0);
      result.push({
        path: this.pathOf(node),
        name: node.name,
        size: bytes.length,
        md5: md5Hex(bytes),
        bytes: Buffer.from(bytes),
      });
    }
    return result.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  }

  async ensureFolder(parentId: string, name: string): Promise<string> {
    this.maybeFail("ensureFolder");
    this.requireFolder(parentId);
    const existing = this.childrenOf(parentId).find((n) => n.isFolder && n.name === name);
    if (existing) return existing.id;
    return this.addNode(parentId, name, true, null, {}).id;
  }

  async list(folderId: string): Promise<DriveEntry[]> {
    this.maybeFail("list");
    const folder = this.requireFolder(folderId);
    if (this.isTrashed(folder)) return [];
    return this.childrenOf(folderId).map((n) => this.toEntry(n));
  }

  async upload(
    folderId: string,
    name: string,
    body: Buffer | Readable,
    opts?: UploadOptions // knownNew is ignored: there is no lookup to skip
  ): Promise<DriveEntry> {
    this.maybeFail("upload");
    this.requireFolder(folderId);
    const bytes = await readAll(body);
    return this.toEntry(this.putFile(folderId, name, bytes, opts?.appProperties ?? {}));
  }

  async download(fileId: string): Promise<Buffer> {
    this.maybeFail("download");
    return Buffer.from(this.requireFile(fileId).bytes ?? Buffer.alloc(0));
  }

  async openStream(fileId: string): Promise<Readable> {
    this.maybeFail("openStream");
    return Readable.from([Buffer.from(this.requireFile(fileId).bytes ?? Buffer.alloc(0))]);
  }

  async copy(fileId: string, folderId: string, name: string): Promise<DriveEntry> {
    this.maybeFail("copy");
    const source = this.requireFile(fileId);
    this.requireFolder(folderId);
    return this.toEntry(this.putFile(folderId, name, Buffer.from(source.bytes ?? Buffer.alloc(0)), { ...source.appProperties }));
  }

  async trash(id: string): Promise<void> {
    this.maybeFail("trash");
    if (!this.canTrash) throw new Error("This store may not trash files or folders (it can only add).");
    const node = this.nodes.get(id);
    if (!node) throw new Error(`No file or folder with id "${id}"`);
    if (node.parentId === null) throw new Error("The root folder cannot be trashed");
    node.trashed = true;
  }

  async checkWritable(): Promise<void> {
    this.maybeFail("checkWritable");
  }

  async capabilities(): Promise<DriveCapabilities> {
    this.maybeFail("capabilities");
    return { canAdd: true, canTrash: this.canTrash };
  }

  private maybeFail(op: DriveOp): void {
    const pending = this.failures.get(op);
    if (!pending) return;
    for (const entry of pending) entry.callsLeft -= 1;
    const due = pending.find((entry) => entry.callsLeft === 0);
    if (!due) return;
    // Two failures armed for the same call: the first fires now, the next one on the following call.
    for (const entry of pending) if (entry !== due && entry.callsLeft === 0) entry.callsLeft = 1;
    this.failures.set(
      op,
      pending.filter((entry) => entry !== due)
    );
    throw due.error;
  }

  /** Creates the file, or replaces the bytes of a live same-name file in the folder (keeping its id). */
  private putFile(folderId: string, name: string, bytes: Buffer, appProperties: Record<string, string>): Node {
    const existing = this.childrenOf(folderId).find((n) => !n.isFolder && n.name === name);
    if (existing) {
      existing.bytes = bytes;
      existing.appProperties = { ...appProperties };
      existing.modifiedTime = new Date().toISOString();
      return existing;
    }
    return this.addNode(folderId, name, false, bytes, appProperties);
  }

  private addNode(parentId: string, name: string, isFolder: boolean, bytes: Buffer | null, appProperties: Record<string, string>): Node {
    const node: Node = {
      id: `mem-${this.nextId++}`,
      parentId,
      name,
      isFolder,
      bytes,
      appProperties: { ...appProperties },
      modifiedTime: new Date().toISOString(),
      trashed: false,
    };
    this.nodes.set(node.id, node);
    return node;
  }

  private childrenOf(folderId: string): Node[] {
    return [...this.nodes.values()].filter((n) => n.parentId === folderId && !n.trashed);
  }

  private requireFolder(id: string): Node {
    const node = this.nodes.get(id);
    if (!node) throw new Error(`No folder with id "${id}"`);
    if (!node.isFolder) throw new Error(`"${node.name}" is a file, not a folder`);
    return node;
  }

  private requireFile(id: string): Node {
    const node = this.nodes.get(id);
    if (!node) throw new Error(`No file with id "${id}"`);
    if (node.isFolder) throw new Error(`"${node.name}" is a folder, not a file`);
    return node;
  }

  /** Trashed itself, or inside a trashed folder. */
  private isTrashed(node: Node): boolean {
    for (let current: Node | undefined = node; current; current = current.parentId ? this.nodes.get(current.parentId) : undefined) {
      if (current.trashed) return true;
    }
    return false;
  }

  private pathOf(node: Node): string {
    const names: string[] = [];
    for (let current: Node | undefined = node; current && current.parentId !== null; current = this.nodes.get(current.parentId)) {
      names.unshift(current.name);
    }
    return names.join("/");
  }

  private toEntry(node: Node): DriveEntry {
    return {
      id: node.id,
      name: node.name,
      isFolder: node.isFolder,
      size: node.isFolder ? null : (node.bytes?.length ?? 0),
      md5: node.isFolder ? null : md5Hex(node.bytes ?? Buffer.alloc(0)),
      modifiedTime: node.modifiedTime,
      appProperties: { ...node.appProperties },
    };
  }
}

function md5Hex(bytes: Buffer): string {
  return createHash("md5").update(bytes).digest("hex");
}

async function readAll(body: Buffer | Readable): Promise<Buffer> {
  if (Buffer.isBuffer(body)) return Buffer.from(body);
  const chunks: Buffer[] = [];
  for await (const chunk of body) chunks.push(Buffer.from(chunk as Uint8Array));
  return Buffer.concat(chunks);
}
