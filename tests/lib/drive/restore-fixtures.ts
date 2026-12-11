import { randomBytes } from "node:crypto";

import { aadBlobIndex, aadPart, aadPoolFile, createVaultKey, encryptBuffer } from "@/lib/drive/crypto";
import { OMITTED_TABLES, gzipJson, partFileName, poolFileName, sha256Hex } from "@/lib/drive/format";
import { MemoryDriveStore } from "@/lib/drive/memory-store";
import type { BlobIndexEntry, CryptInfo, Manifest, PartEntry, TableEntry } from "@/lib/drive/types";
import { SNAPSHOT_TABLE_KEYS } from "@/lib/restore-snapshot";

/**
 * Builds a finished backup run by hand (the same bytes the backup writer
 * makes: gzip JSON, optionally AES-256-GCM encrypted with the real crypto
 * helpers) inside a MemoryDriveStore, so the restore code is tested against
 * the real format without depending on the writer.
 *
 * Every key here is made fresh with randomBytes. No real key is read from anywhere.
 */

type Row = Record<string, unknown>;

export type FixtureBlob = { store: "main" | "assets"; pathname: string; bytes: Buffer };

export type FixtureOptions = {
  runId?: string;
  /** Which folder the run lives in. A monthly copy is named YYYY-MM and keeps the daily run's own `runId` in its manifest. */
  folder?: "daily" | "monthly";
  /** Encrypt every file (default true). */
  encrypt?: boolean;
  /** Add the run to an existing store, so one store can hold several runs. */
  store?: MemoryDriveStore;
  /** Reuse a master key (to build a second run of the same vault). */
  masterKey?: Buffer;
  tables?: Record<string, Row[]>;
  /**
   * The snapshot version the manifest claims (default 2, an older one: the restore only requires the full table list
   * of a backup of the current version, which the two-table default does not have; see `fullTables`).
   */
  snapshotVersion?: number;
  /** Rows per part file (default 2). */
  partRows?: number;
  blobs?: FixtureBlob[];
  /** Write no manifest.json: an unfinished run. */
  skipManifest?: boolean;
  status?: Manifest["status"];
};

export type Fixture = {
  store: MemoryDriveStore;
  runId: string;
  /** Path of the run folder inside the store, "daily/2026-12-03". */
  runPath: string;
  masterKey: Buffer;
  dataKey: Buffer;
  manifest: Manifest;
  blobEntries: BlobIndexEntry[];
};

export const DEFAULT_TABLES: Record<string, Row[]> = {
  teamMembers: [
    { id: "tm1", name: "Ada", createdAt: new Date("2026-08-12T10:30:00.000Z") },
    { id: "tm2", name: "Grace", createdAt: new Date("2026-08-13T09:00:00.000Z") },
    { id: "tm3", name: "Linus", createdAt: new Date("2026-08-14T08:15:00.000Z") },
  ],
  clients: [{ id: "c1", name: "Acme", createdAt: new Date("2026-09-01T00:00:00.000Z") }],
};

/** Every table a backup of the current snapshot version holds (all but the two the Drive copy leaves out), the default ones filled, the rest empty. */
export function fullTables(filled: Record<string, Row[]> = DEFAULT_TABLES): Record<string, Row[]> {
  const tables: Record<string, Row[]> = {};
  for (const key of SNAPSHOT_TABLE_KEYS) if (!OMITTED_TABLES.includes(key)) tables[key] = filled[key] ?? [];
  return tables;
}

/** Splits "daily/2026-12-03/tables/x" and creates the folders, returning the last folder's id and the file name. */
async function folderFor(store: MemoryDriveStore, path: string): Promise<{ folderId: string; name: string }> {
  const parts = path.split("/");
  const name = parts.pop() as string;
  let folderId = store.rootId;
  for (const part of parts) folderId = await store.ensureFolder(folderId, part);
  return { folderId, name };
}

export async function putFile(store: MemoryDriveStore, path: string, bytes: Buffer): Promise<void> {
  const { folderId, name } = await folderFor(store, path);
  await store.upload(folderId, name, bytes);
}

export function readFile(store: MemoryDriveStore, path: string): Buffer {
  const file = store.files().find((f) => f.path === path);
  if (!file) throw new Error(`fixture has no file ${path}`);
  return file.bytes;
}

/**
 * Adds a second file with the same name next to an existing one, listed after it (what a lost Drive answer
 * leaves behind). MemoryDriveStore.upload would replace the first, so the node is added directly.
 */
export async function addDuplicate(store: MemoryDriveStore, path: string, bytes: Buffer): Promise<void> {
  const { folderId, name } = await folderFor(store, path);
  (store as unknown as { addNode(parent: string, name: string, isFolder: boolean, bytes: Buffer, props: Record<string, string>): unknown }).addNode(
    folderId,
    name,
    false,
    bytes,
    {}
  );
}

/** Replaces the bytes of an existing file, or trashes it when `change` returns null. */
export async function changeFile(store: MemoryDriveStore, path: string, change: (bytes: Buffer) => Buffer | null): Promise<void> {
  const { folderId, name } = await folderFor(store, path);
  const entry = (await store.list(folderId)).find((e) => e.name === name);
  if (!entry) throw new Error(`fixture has no file ${path}`);
  const next = change(await store.download(entry.id));
  if (next === null) await store.trash(entry.id);
  else await store.upload(folderId, name, next);
}

export function flipByte(bytes: Buffer, at = 0): Buffer {
  const copy = Buffer.from(bytes);
  copy[at] = copy[at] ^ 0xff;
  return copy;
}

export async function rewriteManifest(fixture: Fixture, change: (manifest: Manifest) => void): Promise<void> {
  const manifest = JSON.parse(readFile(fixture.store, `${fixture.runPath}/manifest.json`).toString("utf8")) as Manifest;
  change(manifest);
  await putFile(fixture.store, `${fixture.runPath}/manifest.json`, Buffer.from(JSON.stringify(manifest), "utf8"));
}

export async function buildRun(options: FixtureOptions = {}): Promise<Fixture> {
  const store = options.store ?? new MemoryDriveStore();
  const runId = options.runId ?? "2026-12-03";
  const folder = options.folder ?? "daily";
  const encrypt = options.encrypt ?? true;
  const runPath = `${folder}/${folder === "monthly" ? runId.slice(0, 7) : runId}`;
  const masterKey = options.masterKey ?? randomBytes(32);
  const { dataKey, encryption } = createVaultKey(masterKey);
  const partRows = options.partRows ?? 2;

  /** Stores `plain`, encrypting it when the run is encrypted. Returns the stored bytes and, if encrypted, the crypt info. */
  const seal = (plain: Buffer, aad: string): { stored: Buffer; crypt?: CryptInfo } => {
    if (!encrypt) return { stored: plain };
    const sealed = encryptBuffer(dataKey, plain, aad);
    return { stored: sealed.data, crypt: sealed.crypt };
  };

  let totalBytes = 0;
  const tables: Record<string, TableEntry> = {};
  for (const [table, rows] of Object.entries(options.tables ?? DEFAULT_TABLES)) {
    const parts: PartEntry[] = [];
    const chunks: Row[][] = [];
    for (let i = 0; i < rows.length; i += partRows) chunks.push(rows.slice(i, i + partRows));
    for (const [index, chunk] of (chunks.length > 0 ? chunks : [[]]).entries()) {
      const file = partFileName(table, index + 1);
      const { stored, crypt } = seal(gzipJson(chunk), aadPart(runId, file));
      await putFile(store, `${runPath}/tables/${file}`, stored);
      parts.push({ file, rows: chunk.length, bytes: stored.length, sha256: sha256Hex(stored), ...(crypt ? { crypt } : {}) });
      totalBytes += stored.length;
    }
    tables[table] = { rows: rows.length, parts };
  }

  const blobEntries: BlobIndexEntry[] = [];
  for (const blob of options.blobs ?? []) {
    const etag = `"${sha256Hex(blob.bytes).slice(0, 12)}"`;
    const driveFileName = poolFileName({ pathname: blob.pathname, etag });
    const { stored, crypt } = seal(blob.bytes, aadPoolFile(blob.store, driveFileName));
    await putFile(store, `blobs/${blob.store}/${driveFileName}`, stored);
    blobEntries.push({
      store: blob.store,
      pathname: blob.pathname,
      size: blob.bytes.length,
      etag,
      uploadedAt: "2026-11-30T12:00:00.000Z",
      sha256: sha256Hex(blob.bytes),
      driveFileId: `blobs/${blob.store}/${driveFileName}`,
      driveFileName,
      ...(crypt ? { crypt } : {}),
    });
    totalBytes += stored.length;
  }

  let index: Manifest["blobs"]["index"] = null;
  if (options.blobs) {
    const { stored, crypt } = seal(gzipJson(blobEntries), aadBlobIndex(runId));
    await putFile(store, `${runPath}/blobs-index.json.gz`, stored);
    index = { file: "blobs-index.json.gz", bytes: stored.length, sha256: sha256Hex(stored), ...(crypt ? { crypt } : {}) };
    totalBytes += stored.length;
  }

  const manifest: Manifest = {
    formatVersion: 1,
    snapshotVersion: options.snapshotVersion ?? 2,
    runId,
    startedAt: `${runId}T06:00:00.000Z`,
    completedAt: `${runId}T06:04:30.000Z`,
    status: options.status ?? "complete",
    commitSha: "abc1234",
    encryption: encrypt ? encryption : "none",
    omittedTables: ["sessions", "verificationTokens"],
    tables,
    blobs: { index, count: blobEntries.length, totalBytes: blobEntries.reduce((sum, e) => sum + e.size, 0), skipped: [] },
    totalBytes,
  };
  if (!options.skipManifest) await putFile(store, `${runPath}/manifest.json`, Buffer.from(JSON.stringify(manifest), "utf8"));

  return { store, runId, runPath, masterKey, dataKey, manifest, blobEntries };
}

/**
 * Replaces the run's blob index with an edited copy, sealed correctly (with the
 * run's real data key) and listed correctly in the manifest, so only the
 * edit itself is wrong.
 */
export async function rewriteBlobIndex(fixture: Fixture, change: (entries: BlobIndexEntry[]) => void): Promise<void> {
  const entries = fixture.blobEntries.map((entry) => ({ ...entry }));
  change(entries);
  const plain = gzipJson(entries);
  const encrypted = fixture.manifest.encryption !== "none";
  const sealed = encrypted ? encryptBuffer(fixture.dataKey, plain, aadBlobIndex(fixture.runId)) : null;
  const stored = sealed ? sealed.data : plain;
  await putFile(fixture.store, `${fixture.runPath}/blobs-index.json.gz`, stored);
  await rewriteManifest(fixture, (manifest) => {
    manifest.blobs.index = {
      file: "blobs-index.json.gz",
      bytes: stored.length,
      sha256: sha256Hex(stored),
      ...(sealed ? { crypt: sealed.crypt } : {}),
    };
  });
}
