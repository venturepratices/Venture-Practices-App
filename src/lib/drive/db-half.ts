import type { BackupTickDeps } from "./backup-run";
import { aadPart, decryptBuffer, encryptBuffer } from "./crypto";
import { DriveAccessError, DriveIntegrityError } from "./errors";
import { OMITTED_TABLES, TABLES_FOLDER, gzipJson, partFileName, sha256Hex, splitParts } from "./format";
import { dataKeyId } from "./pool-copy";
import { json, md5Hex, type Ctx } from "./run-ctx";
import type { DbIndex, DriveEntry, DriveStore, PartEntry, TableEntry } from "./types";

/** The database half of a backup run: its resume marker, writing the table parts, and making sure no readable older part is left beside locked ones. */

/** Internal resume marker: the database half of a run is finished. Plain JSON, written last of the database files. */
export const DB_INDEX_FILE = "db-index.json";

/**
 * The database half did not finish inside its time box, so the tick stopped on purpose
 * (rather than be killed by the platform mid-write) and wrote no manifest.
 */
export class DatabaseHalfTooSlowError extends Error {
  constructor() {
    super(
      "The database copy did not finish inside its time box, so this backup tick stopped before the function would have been cut off. Nothing was marked finished; the next tick starts the database copy again."
    );
    this.name = "DatabaseHalfTooSlowError";
  }
}

/**
 * A locked tick found a file in today's run folder (a database table part, or the list of
 * uploaded files saved by an earlier tick) that is not locked with the current key and that
 * it could not replace or prove harmless (the backup account cannot delete it). The run
 * stops rather than finish with possibly readable data next to the locked files.
 */
export class StaleTablePartError extends Error {
  constructor() {
    super(
      "Today's backup folder holds a file (a database table or the list of uploaded files) that could not be checked or replaced, so the backup stopped rather than leave it next to the locked files. " +
        "Move today's run folder out of the vault by hand (or give the service account the Content manager role) and run the backup again."
    );
    this.name = "StaleTablePartError";
  }
}

/** A replacement that failed: Drive's own access and integrity errors keep their hint; anything else is a StaleTablePartError. */
export function replaceFailure(error: unknown): Error {
  return error instanceof DriveAccessError || error instanceof DriveIntegrityError ? error : new StaleTablePartError();
}

/**
 * The finished database half of a run, or null when it must be (re)written: no marker,
 * a damaged marker, a listed part that is gone or the wrong size, or parts not locked the
 * way this tick is: unlocked parts (written before the key existed) or parts locked with
 * another data key (the vault key was recreated) for a keyed tick, locked parts for an
 * unkeyed one.
 */
export async function readDbIndex(store: DriveStore, runFolder: string, dataKey: Buffer | null): Promise<DbIndex | null> {
  const inRun = await store.list(runFolder);
  const marker = inRun.find((e) => !e.isFolder && e.name === DB_INDEX_FILE);
  const tablesFolder = inRun.find((e) => e.isFolder && e.name === TABLES_FOLDER);
  if (!marker || !tablesFolder) return null;

  let index: DbIndex;
  let parts: PartEntry[];
  try {
    index = JSON.parse((await store.download(marker.id)).toString("utf8")) as DbIndex;
    if (typeof index.snapshotVersion !== "number" || typeof index.createdAt !== "string") return null;
    // A staleParts that is not a list of names would make every manifest invalid, so the run could never finish.
    if (index.staleParts !== undefined && !(Array.isArray(index.staleParts) && index.staleParts.every((n) => typeof n === "string" && n.length > 0))) return null;
    parts = Object.values(index.tables).flatMap((table) => table.parts);
  } catch {
    return null; // damaged marker (a failed download throws the same way, and rewriting is then harmless)
  }

  const sizes = new Map((await store.list(tablesFolder.id)).map((e) => [e.name, e.size]));
  const sameLock = dataKey ? index.dataKeyId === dataKeyId(dataKey) && parts.every((part) => part.crypt) : !index.dataKeyId && parts.every((part) => !part.crypt);
  const intact = sameLock && parts.every((part) => sizes.get(part.file) === part.bytes);
  return intact ? index : null;
}

/**
 * The database half must be done within this much function time, or the tick stops with DatabaseHalfTooSlowError.
 * It counts from the tick's startedAt, which is the FUNCTION start (advance.ts), so it includes everything before the
 * half: the lease with its LEASE_SETTLE_MS wait (4 s, tick-lease.ts), the Drive probe and the prelude (root listing,
 * vault key, README). The half itself therefore gets only what is left, about 28 s, not 35 s. Day-one test: time the
 * first real database half on production data from the function start; it must end before about 35 s (the
 * DatabaseHalfTooSlowError alert is the signal it did not), with a few seconds to spare.
 */
export const DB_HALF_LIMIT_MS = 35_000;
/** Part uploads at once: enough to hide Drive's per-call delay, few enough not to trip its rate limits. */
const PART_WORKERS = 4;

/**
 * Snapshot once, then write every table as gzip (and encrypted) parts; db-index.json goes
 * up last. Inside a time box: if it is not done by `deadline` (epoch ms) it throws
 * DatabaseHalfTooSlowError, a hung upload included, and nothing more is written after that
 * (no marker, so the half is never marked done; a snapshot cannot span ticks).
 */
export async function writeDatabase(ctx: Ctx, deps: BackupTickDeps, deadline: number): Promise<DbIndex> {
  const box = { closed: false };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      box.closed = true;
      reject(new DatabaseHalfTooSlowError());
    }, Math.max(0, deadline - Date.now()));
  });
  late.catch(() => undefined);
  const boxed: Ctx = {
    ...ctx,
    put: (...args) => {
      if (box.closed || Date.now() >= deadline) {
        box.closed = true;
        return Promise.reject(new DatabaseHalfTooSlowError());
      }
      return ctx.put(...args);
    },
  };
  try {
    return await Promise.race([writeDatabaseNow(boxed, deps), late]);
  } finally {
    box.closed = true; // a failed or late half leaves no worker writing behind it
    clearTimeout(timer);
  }
}

async function writeDatabaseNow(ctx: Ctx, deps: BackupTickDeps): Promise<DbIndex> {
  const snapshot = await deps.snapshot();
  // A part whose name is not in the tables folder can skip the name lookup on its first try (retries still look). A
  // folder this tick makes is empty; on a resumed tick ONE listing tells which names are already there.
  const fresh = !(await ctx.store.list(ctx.runFolder)).some((e) => e.isFolder && e.name === TABLES_FOLDER);
  const tablesFolder = await ctx.store.ensureFolder(ctx.runFolder, TABLES_FOLDER);
  const present = new Set(fresh ? [] : (await ctx.store.list(tablesFolder)).filter((e) => !e.isFolder).map((e) => e.name));
  const tables: Record<string, TableEntry> = {};
  /** File name to the md5 of what this tick wrote there, to check every other copy of that name. */
  const written = new Map<string, string>();

  // Every part, in snapshot order; parts go up a few at a time but land in their fixed place.
  const jobs: { table: string; index: number; chunk: unknown[] }[] = [];
  for (const [table, tableRows] of Object.entries(snapshot.tables)) {
    if (OMITTED_TABLES.includes(table)) continue;
    const chunks = splitParts(tableRows);
    tables[table] = { rows: tableRows.length, parts: new Array<PartEntry>(chunks.length) };
    chunks.forEach((chunk, index) => jobs.push({ table, index, chunk }));
  }

  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < jobs.length) {
      const { table, index, chunk } = jobs[next++];
      const file = partFileName(table, index + 1);
      const gzipped = gzipJson(chunk);
      const sealed = ctx.dataKey ? encryptBuffer(ctx.dataKey, gzipped, aadPart(ctx.runId, file)) : { data: gzipped, crypt: undefined };
      // A locked part carries its nonce and tag, so any copy of it can later be proven to open under the current key.
      await ctx.put(tablesFolder, file, sealed.data, sealed.crypt, present.has(file) ? undefined : { knownNew: true });
      written.set(file, md5Hex(sealed.data));
      tables[table].parts[index] = { file, rows: chunk.length, bytes: sealed.data.length, sha256: sha256Hex(sealed.data), ...(sealed.crypt && { crypt: sealed.crypt }) };
    }
  };
  await Promise.all(Array.from({ length: Math.min(PART_WORKERS, jobs.length) }, worker));

  const staleParts = ctx.dataKey ? await lockStaleParts(ctx, ctx.dataKey, tablesFolder, written) : [];
  const dbIndex: DbIndex = {
    snapshotVersion: snapshot.version,
    createdAt: deps.now().toISOString(),
    tables,
    ...(ctx.dataKey && { dataKeyId: dataKeyId(ctx.dataKey) }),
    ...(staleParts.length > 0 && { staleParts }),
  };
  await ctx.put(ctx.runFolder, DB_INDEX_FILE, json(dbIndex));
  return dbIndex;
}

/**
 * A locked redo can find files in `tables/` that it did not write this time: parts of an
 * earlier unlocked attempt of the same run whose names the new part list no longer has (a
 * table that shrank or went away). The backup account cannot delete them, so each one is
 * overwritten in place with a tiny locked stub, leaving no readable table data. Runs before
 * the marker is written: if one cannot be replaced the tick stops and the half is never
 * marked done. Returns the stale names, sorted, for the manifest.
 *
 * An upload replaces only one file of a name, and Drive can hold two files with the same
 * name (a create whose answer was lost). So afterwards every file in `tables/` must either
 * hold exactly what this tick wrote under its name, or (for a stale name the manifest does
 * not reference) be a locked file that opens under the current data key (its own nonce and
 * tag verify): a harmless older locked copy. Anything else (plaintext, another key, a
 * different copy of a referenced part, no checksum or tag to prove it) stops the tick.
 */
async function lockStaleParts(ctx: Ctx, dataKey: Buffer, tablesFolder: string, written: Map<string, string>): Promise<string[]> {
  const expected = new Map(written);
  const stale = [...new Set((await ctx.store.list(tablesFolder)).filter((e) => !e.isFolder && !written.has(e.name)).map((e) => e.name))].sort();
  for (const name of stale) {
    const stub = encryptBuffer(dataKey, Buffer.from("stale", "utf8"), aadPart(ctx.runId, name));
    try {
      await ctx.put(tablesFolder, name, stub.data, stub.crypt);
    } catch (error) {
      throw replaceFailure(error);
    }
    expected.set(name, md5Hex(stub.data));
  }
  for (const entry of await ctx.store.list(tablesFolder)) {
    if (entry.isFolder || (entry.md5 !== null && entry.md5 === expected.get(entry.name))) continue;
    // A copy of a name this run references must match byte for byte: a reader picks one same-name copy, and the
    // manifest's checksum pins the bytes, so a different (even locked) copy would make the run fail its read-back.
    if (written.has(entry.name) || !(await opensUnderKey(ctx.store, entry, dataKey, aadPart(ctx.runId, entry.name)))) throw new StaleTablePartError();
  }
  return stale;
}

/** True when the file carries a nonce and tag and its bytes open under `dataKey` with them. A download failure counts as not proven. */
async function opensUnderKey(store: DriveStore, entry: DriveEntry, dataKey: Buffer, aad: string): Promise<boolean> {
  const { nonce, tag } = entry.appProperties;
  if (!nonce || !tag) return false;
  try {
    decryptBuffer(dataKey, await store.download(entry.id), { nonce, tag }, aad);
    return true;
  } catch {
    return false;
  }
}
