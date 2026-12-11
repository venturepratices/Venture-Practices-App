import { createHash } from "node:crypto";
import { Transform, pipeline } from "node:stream";
import type { Readable } from "node:stream";

import { CURRENT_SNAPSHOT_VERSION, type RestorableSnapshot, SNAPSHOT_TABLE_KEYS } from "../restore-snapshot";
import {
  TamperedError,
  WrongKeyError,
  aadBlobIndex,
  aadPart,
  aadPoolFile,
  createDecryptStream,
  decryptBuffer,
  keyIdOf,
  openVaultKey,
} from "./crypto";
import { BLOBS_FOLDER, BLOBS_INDEX_FILE, OMITTED_TABLES, TABLES_FOLDER, gunzipJson, isMonthId, isRunId, partFileName, sha256Hex } from "./format";
import { isFutureRunId, listRuns } from "./runs";
import type { BlobIndexEntry, DriveEntry, DriveStore, EncryptionInfo, Manifest, PartEntry, RunSummary } from "./types";

// Relative imports on purpose: this file also runs under `tsx` from scripts/, which does not know the "@/" alias.

/**
 * Verified restore from a Drive vault run: find a run, check every file
 * against its manifest, open it with the master key, and hand the database
 * rows to restoreSnapshot (src/lib/restore-snapshot.ts) and the Blob files to
 * the new stores. "A backup nobody has restored is not a backup", so this is
 * the proof the vault works.
 *
 * Rules every function here follows:
 * - A wrong master key is never reported as corruption (WrongKeyError), and a
 *   file that fails its checks is never reported as a wrong key.
 * - Messages name the file and never carry file content, key bytes, nonces or tags.
 * - Nothing is written to the vault. It works on a read-only LocalFolderStore.
 */

/** Files at least this big are streamed (never held whole in memory) and checked after the upload. */
const BUFFER_LIMIT_BYTES = 100 * 1024 * 1024;

/** How many files are read from the store at the same time. */
const READS_AT_ONCE = 4;

type Row = Record<string, unknown>;

export type VerifyReport = {
  ok: boolean;
  /**
   * True when the contents were opened and checked (authentication tags,
   * gunzip, row counts): always for a plaintext run, and for an encrypted
   * run only when the master key was given. False means only the stored
   * files' sizes and checksums were checked.
   */
  keyChecked: boolean;
  /** How many files were examined (table parts, the blob index, sampled pool files). */
  checked: number;
  /** One plain sentence per problem, each naming the file. Empty when `ok`. */
  problems: string[];
};

/** A run that listRuns found and that has a valid manifest. */
export type ResolvedRun = RunSummary & { manifest: Manifest };

/** The backup's files do not match its manifest. `problems` has one sentence per problem and the message lists all of them. */
export class BackupIntegrityError extends Error {
  readonly problems: string[];

  constructor(problems: string[]) {
    const noun = problems.length === 1 ? "problem" : "problems";
    super(`The backup failed its integrity check (${problems.length} ${noun}):\n- ${problems.join("\n- ")}`);
    this.name = "BackupIntegrityError";
    this.problems = problems;
  }
}

/** The run is encrypted and no master key was given. */
export class EncryptionKeyRequiredError extends Error {
  constructor() {
    super(
      "This backup is encrypted, so opening it needs the key that locked it. " +
        "Set BACKUP_ENCRYPTION_KEY to that key (the one saved in the password manager when encryption was turned on)."
    );
    this.name = "EncryptionKeyRequiredError";
  }
}

/**
 * The run is NOT encrypted although a master key was given. A vault meant to be locked should
 * never hold an unlocked night, so one that shows up is more likely planted or misplaced than
 * real, and it must not be trusted without being told so. Fixed text: nothing from the manifest.
 */
export class UnencryptedBackupError extends Error {
  constructor() {
    super(
      "This backup is NOT encrypted, but a backup key was given, so this vault is meant to be locked. " +
        "An unlocked night in it is unexpected (it could be an old night from before encryption was turned on, or a copy someone planted). " +
        "If you are sure it is the night you want, run again with --allow-unencrypted. Nothing was changed."
    );
    this.name = "UnencryptedBackupError";
  }
}

/** A one-sentence problem with a single file, already in plain English (the caller adds the file's name). */
class FileProblem extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FileProblem";
  }
}

// ---------------------------------------------------------------------------
// Finding a run
// ---------------------------------------------------------------------------

/** A run is dated in the future (see isFutureRunId) and the caller did not allow that. Fixed text: nothing from the manifest. */
export class FutureRunError extends Error {
  constructor(kind: "daily" | "monthly", ref: string) {
    super(
      `The ${kind} backup ${ref} is dated in the future, and a real backup never is: it may have been planted to pass as the newest one. ` +
        "If this computer's clock is wrong and you are sure the backup is real, run again with --allow-future."
    );
    this.name = "FutureRunError";
  }
}

export type ResolveRunOptions = {
  /** Restore a run dated in the future when it is named outright. It never applies to "latest". */
  allowFuture?: boolean;
  /** The current time, for the future-date rule. A test seam. */
  now?: Date;
};

/**
 * `latest` is the newest COMPLETE daily run (a folder with a valid manifest;
 * an unfinished one is skipped, and so is a monthly copy). A date like
 * 2026-12-03 is that daily run, a month like 2026-12 that monthly copy.
 *
 * "Complete" includes that the manifest names the run it sits in (listRuns): a
 * folder holding another day's manifest counts as unfinished, so it can never
 * make `latest` restore another day's data.
 *
 * A run dated in the future (isFutureRunId) is never `latest`, and naming one
 * is refused with FutureRunError unless `allowFuture`: someone who can add
 * files to the vault could plant a fake "newest" backup dated 2099 to hide the real ones.
 */
export async function resolveRun(store: DriveStore, ref: "latest" | string, opts: ResolveRunOptions = {}): Promise<ResolvedRun> {
  const now = opts.now ?? new Date();
  const runs = await listRuns(store, now);
  const complete = (run: RunSummary): run is ResolvedRun => run.complete && run.manifest !== null;

  if (ref === "latest") {
    const dailies = runs.filter((run): run is ResolvedRun => run.kind === "daily" && complete(run));
    const newest = dailies.find((run) => !isFutureRunId(run.runId, now));
    if (!newest) {
      const future = dailies.length;
      throw new Error(
        "No complete daily backup was found in this vault. A run only counts once its manifest.json has been written." +
          (future > 0
            ? ` (${future} dated in the future ${future === 1 ? "was" : "were"} ignored. If this computer's clock is wrong, name the backup with --run and add --allow-future.)`
            : "")
      );
    }
    return newest;
  }

  const kind = isRunId(ref) ? "daily" : isMonthId(ref) ? "monthly" : null;
  if (!kind) throw new Error(`"${ref}" is not a backup name. Use latest, a date like 2026-12-03, or a month like 2026-12.`);

  const run = runs.find((r) => r.kind === kind && r.runId === ref);
  if (!run) {
    const available = runs
      .filter((r) => r.kind === kind && r.complete && !isFutureRunId(r.runId, now))
      .slice(0, 10)
      .map((r) => r.runId);
    throw new Error(
      `There is no ${kind} backup named ${ref} in this vault. ` +
        (available.length > 0 ? `The newest ${kind} backups are: ${available.join(", ")}.` : `There are no complete ${kind} backups.`)
    );
  }
  if (!complete(run)) {
    throw new Error(
      `The ${kind} backup ${ref} was never finished (it has no manifest.json, or the one in it is damaged or names another backup), so it cannot be restored. Pick another one.`
    );
  }
  if (!opts.allowFuture && isFutureRunId(run.runId, now)) throw new FutureRunError(kind, ref);
  return run;
}

// ---------------------------------------------------------------------------
// Keys
// ---------------------------------------------------------------------------

/**
 * The vault's data key, or WrongKeyError. A key whose id matches the vault but
 * will not unwrap points at a damaged copy of the wrapped key rather than a
 * wrong key, so the message says that and sends the operator to another night.
 * The message never mentions vault-key.json: the restore command reads the
 * wrapped key from manifest.json only, so a good copy of that file would not help.
 */
function openDataKey(masterKey: Buffer, encryption: EncryptionInfo): Buffer {
  try {
    return openVaultKey(masterKey, encryption);
  } catch (error) {
    if (error instanceof WrongKeyError && encryption.keyId === keyIdOf(masterKey)) {
      throw new WrongKeyError(
        "BACKUP_ENCRYPTION_KEY does not open this backup, although it looks like the right key for this vault (this night's copy of the locked data key may be damaged). " +
          "Check that BACKUP_ENCRYPTION_KEY (or --key-file) holds exactly the key from the password manager, then try another night with --run. " +
          "If every night fails, the backups cannot be read without the right key."
      );
    }
    throw error;
  }
}

/**
 * Throws UnencryptedBackupError when the run is plaintext and a master key was given, unless the
 * caller said it is fine. No key at all (the vault never had one) is not refused.
 */
export function assertEncryptionAccepted(manifest: Manifest, masterKey: Buffer | null, allowUnencrypted: boolean | undefined): void {
  if (manifest.encryption === "none" && masterKey && !allowUnencrypted) throw new UnencryptedBackupError();
}

/** The data key to read a run with: null for a plaintext run. Throws when an encrypted run has no key or the wrong one. */
function dataKeyFor(manifest: Manifest, masterKey: Buffer | null): Buffer | null {
  if (manifest.encryption === "none") return null;
  if (!masterKey) throw new EncryptionKeyRequiredError();
  return openDataKey(masterKey, manifest.encryption);
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : "unknown error";
}

/** The plain-English reason a file failed, from the error that was thrown. */
function describeProblem(error: unknown): string {
  if (error instanceof FileProblem || error instanceof TamperedError) return error.message;
  return `could not be read (${describeError(error)})`;
}

/** Control characters (escape sequences, line breaks, the C1 range, line and paragraph separators). */
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;

/**
 * Text read from the backup, made safe to put in a message: control characters are replaced by "?" (an escape
 * sequence must not reach someone's terminal) and a very long value is cut. Used where the text itself is needed to
 * find the file (a pathname in an unlocked blob index); everything else from a manifest is validated or not echoed.
 */
function safeText(text: string): string {
  const clean = text.replace(CONTROL_CHARS, "?");
  return clean.length > 300 ? `${clean.slice(0, 300)}...` : clean;
}

function rowsText(count: number): string {
  return count === 1 ? "1 row" : `${count} rows`;
}

/** Runs `fn` over `items`, `size` at a time, and returns the results in the order of `items`. */
async function inBatches<T, R>(items: T[], size: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  for (let i = 0; i < items.length; i += size) {
    results.push(...(await Promise.all(items.slice(i, i + size).map(fn))));
  }
  return results;
}

/** What is wrong with a file's stored bytes (its size or checksum), or null when they match. */
function storedFileProblem(stored: Buffer, expected: { bytes: number; sha256: string }): string | null {
  if (stored.length !== expected.bytes) {
    return `is ${stored.length} bytes but the manifest says ${expected.bytes}: it was cut short or changed`;
  }
  if (sha256Hex(stored) !== expected.sha256) return "does not match its checksum in the manifest: it was damaged or changed";
  return null;
}

async function downloadFile(store: DriveStore, file: DriveEntry): Promise<Buffer> {
  try {
    return await store.download(file.id);
  } catch (error) {
    throw new FileProblem(`could not be read (${describeError(error)})`);
  }
}

/**
 * The files directly inside the folder `name` of `parentId`, by name, or null when there is no such folder.
 * Drive allows several files with one name (a lost answer can leave a second copy behind), so each name
 * maps to ALL its copies, in the order listed; the caller picks the one that matches what it expects.
 */
async function filesInFolder(store: DriveStore, parentId: string, name: string): Promise<Map<string, DriveEntry[]> | null> {
  const folder = (await store.list(parentId)).find((e) => e.isFolder && e.name === name);
  if (!folder) return null;
  const byName = new Map<string, DriveEntry[]>();
  for (const entry of await store.list(folder.id)) {
    if (!entry.isFolder) byName.set(entry.name, [...(byName.get(entry.name) ?? []), entry]);
  }
  return byName;
}

/**
 * Reads the copies of one stored file until one has the size and sha256 the manifest says (copies whose listed
 * size is already right are tried first). Returns that copy's bytes, or, when none matches, the problem of the
 * last copy tried: damage is reported as damage, never as a missing file.
 */
async function readMatchingCopy(
  store: DriveStore,
  copies: DriveEntry[],
  expected: { bytes: number; sha256: string }
): Promise<{ stored: Buffer; problem: null } | { stored: null; problem: string }> {
  const ordered = [...copies.filter((c) => c.size === expected.bytes), ...copies.filter((c) => c.size !== expected.bytes)];
  let problem = "is missing";
  for (const copy of ordered) {
    try {
      const stored = await downloadFile(store, copy);
      const wrong = storedFileProblem(stored, expected);
      if (!wrong) return { stored, problem: null };
      problem = wrong;
    } catch (error) {
      problem = describeProblem(error);
    }
  }
  return { stored: null, problem };
}

// ---------------------------------------------------------------------------
// The blob index and the pool
// ---------------------------------------------------------------------------

function isBlobIndexEntry(value: unknown): value is BlobIndexEntry {
  if (typeof value !== "object" || value === null) return false;
  const e = value as Record<string, unknown>;
  return (
    (e.store === "main" || e.store === "assets") &&
    typeof e.pathname === "string" &&
    typeof e.driveFileName === "string" &&
    typeof e.sha256 === "string" &&
    typeof e.size === "number"
  );
}

/**
 * Reads the run's blobs-index.json.gz. `entries` is null when the stored file
 * could not be checked or opened (`problems` says why) or, with `deep` false,
 * when only the stored bytes were checked. A run without an index gives [].
 * Dates are NOT revived here: the index's timestamps are plain strings.
 */
async function loadBlobIndex(
  store: DriveStore,
  run: ResolvedRun,
  dataKey: Buffer | null,
  deep: boolean
): Promise<{ problems: string[]; entries: BlobIndexEntry[] | null; present: boolean }> {
  const { manifest } = run;
  const index = manifest.blobs.index;
  if (!index) return { problems: [], entries: [], present: false };

  // The writer always names it BLOBS_INDEX_FILE. A different name in the manifest is never looked up and never printed.
  if (index.file !== BLOBS_INDEX_FILE) {
    return { problems: [`The manifest names a blob index file other than ${BLOBS_INDEX_FILE}, so the blob index cannot be trusted`], entries: null, present: false };
  }
  const fail = (message: string) => ({ problems: [`${BLOBS_INDEX_FILE} ${message}`], entries: null, present: true });
  try {
    const copies = (await store.list(run.folderId)).filter((e) => !e.isFolder && e.name === BLOBS_INDEX_FILE);
    if (copies.length === 0) return fail("is missing from the backup folder");
    const found = await readMatchingCopy(store, copies, index);
    if (found.problem !== null) return fail(found.problem);
    const stored = found.stored;
    if (!deep) return { problems: [], entries: null, present: true };

    let plain = stored;
    if (dataKey) {
      if (!index.crypt) return fail("has no encryption details in the manifest, so it cannot be opened");
      plain = decryptBuffer(dataKey, stored, index.crypt, aadBlobIndex(manifest.runId));
    }
    let entries: unknown;
    try {
      entries = gunzipJson<unknown>(plain);
    } catch {
      return fail("could not be unzipped or read as JSON after it was opened");
    }
    if (!Array.isArray(entries) || !entries.every(isBlobIndexEntry)) return fail("does not hold a valid list of files");
    return { problems: [], entries, present: true };
  } catch (error) {
    return fail(describeProblem(error));
  }
}

/**
 * The files the run's blob index lists. Throws BackupIntegrityError when the
 * index is missing, damaged or fails its authentication check, EncryptionKeyRequiredError
 * for an encrypted run without a key, and WrongKeyError for the wrong key.
 */
export async function readBlobIndex(store: DriveStore, run: ResolvedRun, opts: { masterKey: Buffer | null }): Promise<BlobIndexEntry[]> {
  return readBlobIndexWith(store, run, dataKeyFor(run.manifest, opts.masterKey));
}

async function readBlobIndexWith(store: DriveStore, run: ResolvedRun, dataKey: Buffer | null): Promise<BlobIndexEntry[]> {
  const { problems, entries } = await loadBlobIndex(store, run, dataKey, true);
  if (problems.length > 0 || !entries) throw new BackupIntegrityError(problems);
  return entries;
}

/** Finds pooled files by name. The pool is `blobs/<store>/` in the vault root; each folder is listed once. */
class PoolListings {
  private readonly folders = new Map<"main" | "assets", Promise<Map<string, DriveEntry[]>>>();

  constructor(private readonly store: DriveStore) {}

  /** Every copy of the pooled file (usually one), in listing order; empty when there is none. */
  async find(poolStore: "main" | "assets", driveFileName: string): Promise<DriveEntry[]> {
    let folder = this.folders.get(poolStore);
    if (!folder) {
      folder = this.load(poolStore);
      this.folders.set(poolStore, folder);
    }
    return (await folder).get(driveFileName) ?? [];
  }

  private async load(poolStore: "main" | "assets"): Promise<Map<string, DriveEntry[]>> {
    const blobs = (await this.store.list(this.store.rootId)).find((e) => e.isFolder && e.name === BLOBS_FOLDER);
    if (!blobs) return new Map();
    return (await filesInFolder(this.store, blobs.id, poolStore)) ?? new Map();
  }
}

/** How a pooled file is named in a message: its place in the pool and the original pathname. */
function poolLabel(entry: BlobIndexEntry): string {
  return `blobs/${entry.store}/${safeText(entry.driveFileName)} (${safeText(entry.pathname)})`;
}

/** Why a pooled file's PLAINTEXT does not match the index, or null when it does. */
function poolDigestProblem(digest: { sha256: string; bytes: number }, entry: BlobIndexEntry): string | null {
  if (digest.bytes !== entry.size) return `is ${digest.bytes} bytes but the blob index says ${entry.size}: it was cut short or changed`;
  if (digest.sha256 !== entry.sha256) return "does not match its checksum in the blob index: it was damaged or changed";
  return null;
}

/** The whole pooled file as plaintext, checked against the index BEFORE anyone uses it. Throws FileProblem or TamperedError. */
async function readPoolBuffer(store: DriveStore, file: DriveEntry, entry: BlobIndexEntry, dataKey: Buffer | null): Promise<Buffer> {
  const stored = await downloadFile(store, file);
  if (stored.length !== entry.size) {
    throw new FileProblem(`is ${stored.length} bytes but the blob index says ${entry.size}: it was cut short or changed`);
  }
  let plain = stored;
  if (dataKey) {
    if (!entry.crypt) throw new FileProblem("has no encryption details in the blob index, so it cannot be opened");
    plain = decryptBuffer(dataKey, stored, entry.crypt, aadPoolFile(entry.store, entry.driveFileName));
  }
  const problem = poolDigestProblem({ sha256: sha256Hex(plain), bytes: plain.length }, entry);
  if (problem) throw new FileProblem(problem);
  return plain;
}

/**
 * The pooled file as a plaintext stream in constant memory, hashed as it
 * passes. `digest()` is null until the stream has been read to the end.
 * WARNING (same as createDecryptStream): bytes read before the stream ends are
 * UNVERIFIED; if the stream errors, discard what was read. A damaged nonce or
 * tag throws here, before anything is opened.
 */
async function openPoolStream(
  store: DriveStore,
  file: DriveEntry,
  entry: BlobIndexEntry,
  dataKey: Buffer | null
): Promise<{ body: Readable; digest(): { sha256: string; bytes: number } | null }> {
  let decrypt: Transform | null = null;
  if (dataKey) {
    if (!entry.crypt) throw new FileProblem("has no encryption details in the blob index, so it cannot be opened");
    decrypt = createDecryptStream(dataKey, entry.crypt, aadPoolFile(entry.store, entry.driveFileName));
  }

  const hash = createHash("sha256");
  let bytes = 0;
  let ended = false;
  const hasher = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      hash.update(chunk);
      bytes += chunk.length;
      callback(null, chunk);
    },
    flush(callback) {
      ended = true;
      callback();
    },
  });

  const source = await store.openStream(file.id);
  // pipeline passes an error from any stage to every other, so the last stage (the one the caller reads) fails with it.
  pipeline(decrypt ? [source, decrypt, hasher] : [source, hasher], () => undefined);

  let digest: { sha256: string; bytes: number } | null = null;
  return {
    body: hasher,
    digest() {
      if (!ended) return null;
      digest ??= { sha256: hash.digest("hex"), bytes };
      return digest;
    },
  };
}

/**
 * The copies of a pooled file worth trying: those whose listed size is the one the (locked) blob index
 * gives, or, when none is, all of them, so the real problem is still reported from one.
 */
function candidateCopies(copies: DriveEntry[], size: number): DriveEntry[] {
  const fitting = copies.filter((copy) => copy.size === null || copy.size === size);
  return fitting.length > 0 ? fitting : copies;
}

/** Reads one copy of a pooled file to the end (never holding it whole) and checks it. Returns the problem sentence, or null when it is fine. */
async function checkPoolCopy(store: DriveStore, file: DriveEntry, entry: BlobIndexEntry, dataKey: Buffer | null): Promise<string | null> {
  try {
    const opened = await openPoolStream(store, file, entry, dataKey);
    for await (const chunk of opened.body) void chunk;
    const digest = opened.digest();
    return digest ? poolDigestProblem(digest, entry) : "could not be read to the end";
  } catch (error) {
    return describeProblem(error);
  }
}

/** Checks a pooled file: the first copy that is fine settles it, otherwise the last copy's problem is reported. */
async function checkPoolFile(pool: PoolListings, store: DriveStore, entry: BlobIndexEntry, dataKey: Buffer | null): Promise<string | null> {
  try {
    const copies = await pool.find(entry.store, entry.driveFileName);
    if (copies.length === 0) return "is missing from the pool folder";
    let problem: string | null = "is missing from the pool folder";
    for (const copy of candidateCopies(copies, entry.size)) {
      problem = await checkPoolCopy(store, copy, entry, dataKey);
      if (problem === null) return null;
    }
    return problem;
  } catch (error) {
    return describeProblem(error);
  }
}

/** The first copy that reads, opens and matches the index, held in memory. Throws the last copy's failure when none does. */
async function firstGoodBuffer(store: DriveStore, copies: DriveEntry[], entry: BlobIndexEntry, dataKey: Buffer | null): Promise<Buffer> {
  let failure: unknown = new FileProblem("is missing from the pool folder");
  for (const copy of copies) {
    try {
      return await readPoolBuffer(store, copy, entry, dataKey);
    } catch (error) {
      failure = error;
    }
  }
  throw failure;
}

/**
 * The copy to stream: the only one when there is one, otherwise the first that reads to the end and matches
 * the index (a streamed file cannot be checked before it is used, so with a choice it is checked first).
 */
async function firstGoodStream(store: DriveStore, copies: DriveEntry[], entry: BlobIndexEntry, dataKey: Buffer | null): Promise<DriveEntry> {
  if (copies.length === 1) return copies[0];
  let problem = "is missing from the pool folder";
  for (const copy of copies) {
    const found = await checkPoolCopy(store, copy, entry, dataKey);
    if (found === null) return copy;
    problem = found;
  }
  throw new FileProblem(problem);
}

/** `count` entries picked at random (all of them when there are fewer). */
function pickSample<T>(items: T[], count: number): T[] {
  const pool = [...items];
  const picked: T[] = [];
  while (picked.length < count && pool.length > 0) {
    picked.push(pool.splice(Math.floor(Math.random() * pool.length), 1)[0]);
  }
  return picked;
}

// ---------------------------------------------------------------------------
// Verifying a run
// ---------------------------------------------------------------------------

type PartResult = { problems: string[]; count: number | null; rows: Row[] | null };

type PartContext = {
  store: DriveStore;
  manifest: Manifest;
  /** Null for a plaintext run, and for an encrypted run read without its key. */
  dataKey: Buffer | null;
  /** True when the contents can be opened: a plaintext run, or an encrypted run with its key. */
  deep: boolean;
  keepRows: boolean;
  tableFiles: Map<string, DriveEntry[]>;
};

async function checkPart(ctx: PartContext, part: PartEntry): Promise<PartResult> {
  const label = `${TABLES_FOLDER}/${part.file}`;
  const fail = (message: string): PartResult => ({ problems: [`${label} ${message}`], count: null, rows: null });
  try {
    const copies = ctx.tableFiles.get(part.file);
    if (!copies || copies.length === 0) return fail("is missing from the backup folder");

    const found = await readMatchingCopy(ctx.store, copies, part);
    if (found.problem !== null) return fail(found.problem);
    const stored = found.stored;
    if (!ctx.deep) return { problems: [], count: null, rows: null };

    let plain = stored;
    if (ctx.manifest.encryption !== "none") {
      if (!part.crypt || !ctx.dataKey) return fail("has no encryption details in the manifest, so it cannot be opened");
      plain = decryptBuffer(ctx.dataKey, stored, part.crypt, aadPart(ctx.manifest.runId, part.file));
    }

    let rows: unknown;
    try {
      // Timestamps stay the ISO text they were written as: Prisma reads DateTime strings itself. A reviver
      // that turns every timestamp-shaped string into a Date would also change text and JSON values that
      // merely look like one (a text column then makes Prisma refuse the whole restore).
      rows = gunzipJson<unknown>(plain);
    } catch {
      return fail("could not be unzipped or read as JSON after it was opened");
    }
    if (!Array.isArray(rows)) return fail("does not hold a list of rows");
    if (rows.length !== part.rows) return fail(`holds ${rowsText(rows.length)} but the manifest says ${rowsText(part.rows)}`);
    return { problems: [], count: rows.length, rows: ctx.keepRows ? (rows as Row[]) : null };
  } catch (error) {
    return fail(describeProblem(error));
  }
}

type Inspection = {
  problems: string[];
  checked: number;
  keyChecked: boolean;
  /** Table name to its rows, only when `keepRows` was set. */
  tables: Record<string, Row[]>;
};

/** At most this many missing table names are listed in one message; the rest are counted. */
const MAX_NAMED_TABLES = 5;

function tablesText(count: number): string {
  return count === 1 ? "1 table" : `${count} tables`;
}

/** A table name a backup file can be named after (the same rule partFileName holds a name to). */
const SAFE_TABLE_NAME = /^[A-Za-z0-9_]+$/;

/**
 * Checks that the manifest is whole, using only the manifest (no key and no file reads):
 *  - every table name is plain letters, digits and underscores (anything else is only counted);
 *  - every table lists at least one part: the writer always writes one, an empty table as a single part with no
 *    rows (splitParts), so an entry with no parts would empty the table without a trace;
 *  - every table's parts are named `partFileName(table, 1..n)` in order, with no gap and no swap;
 *  - the parts' row counts add up to the table's own row count (so a part cut from the list shows even without the key);
 *  - a backup of the current snapshot version (or a newer one) holds exactly the tables of a current snapshot
 *    (SNAPSHOT_TABLE_KEYS minus OMITTED_TABLES): a table that was dropped, or one this tool does not know
 *    (a planted `sessions`, say), is a problem. An older version is accepted with any table list, because the
 *    tables it holds are the ones that existed then.
 * Only names from SNAPSHOT_TABLE_KEYS, names that passed the rule above (for an older version), and the expected file
 * names are put in a message; every other name read from the manifest is counted, never echoed.
 *
 * Returns the problems and the set of tables that are sound (their parts may be read); the files of any other table
 * are not read, because their names cannot be trusted or their part list cannot be.
 *
 * LIMIT: manifest.json is not signed. Someone who can rewrite it consistently (the totals, the part list and
 * every checksum) is not stopped by this; a MAC over the manifest is a planned follow-up. What this does catch is a
 * manifest that was edited only partly, or cut short by a bug.
 */
function checkManifestShape(manifest: Manifest): { problems: string[]; sound: Set<string> } {
  const problems: string[] = [];
  const sound = new Set<string>();
  const current = manifest.snapshotVersion >= CURRENT_SNAPSHOT_VERSION;
  const expectedTables = new Set(SNAPSHOT_TABLE_KEYS.filter((key) => !OMITTED_TABLES.includes(key)));
  let badNames = 0;

  for (const [table, entry] of Object.entries(manifest.tables)) {
    if (!SAFE_TABLE_NAME.test(table)) {
      badNames += 1;
      continue;
    }
    // At the current version a table that is not on the list is only counted below, never named.
    if (current && !expectedTables.has(table)) continue;

    if (entry.parts.length === 0) {
      problems.push(`Table ${table} has no part files in the manifest, but every table of a backup has at least one (a table with no rows has one empty part)`);
      continue;
    }

    let tableSound = true;
    let sum = 0;
    entry.parts.forEach((part, index) => {
      sum += part.rows;
      const expected = partFileName(table, index + 1);
      if (part.file !== expected) {
        tableSound = false;
        problems.push(`Table ${table}: part ${index + 1} should be the file ${expected}, but the manifest names another file for it`);
      }
    });
    if (sum !== entry.rows) {
      tableSound = false;
      problems.push(`Table ${table}: its parts add up to ${rowsText(sum)} but the manifest says it has ${rowsText(entry.rows)}`);
    }
    if (tableSound) sound.add(table);
  }
  if (badNames > 0) problems.push(`The manifest lists ${tablesText(badNames)} with a name that no backup file can have`);

  if (current) {
    const listed = new Set(Object.keys(manifest.tables));
    const missing = [...expectedTables].filter((key) => !listed.has(key));
    const unknown = [...listed].filter((key) => !expectedTables.has(key)).length;
    if (missing.length > 0) {
      const named = missing.slice(0, MAX_NAMED_TABLES).join(", ");
      const rest = missing.length > MAX_NAMED_TABLES ? ` and ${missing.length - MAX_NAMED_TABLES} more` : "";
      problems.push(
        `The manifest is missing ${tablesText(missing.length)} that a backup of this version always holds (${named}${rest}), so the backup is incomplete or was changed`
      );
    }
    if (unknown > 0) {
      problems.push(`The manifest lists ${tablesText(unknown)} that this version of the restore tool does not know, so the backup is from a newer version or was changed`);
    }
  }
  return { problems, sound };
}

async function inspectRun(
  store: DriveStore,
  run: ResolvedRun,
  opts: { dataKey: Buffer | null; sampleBlobs: number; sampleMaxBytes?: number; keepRows: boolean; includeBlobs: boolean }
): Promise<Inspection> {
  const { manifest } = run;
  const deep = manifest.encryption === "none" || opts.dataKey !== null;
  const shape = checkManifestShape(manifest);
  const problems: string[] = [...shape.problems];
  let checked = 0;
  const tables: Record<string, Row[]> = {};

  let tableFiles = new Map<string, DriveEntry[]>();
  try {
    tableFiles = (await filesInFolder(store, run.folderId, TABLES_FOLDER)) ?? tableFiles;
  } catch (error) {
    problems.push(`The ${TABLES_FOLDER} folder could not be listed (${describeError(error)})`);
  }

  const ctx: PartContext = { store, manifest, dataKey: opts.dataKey, deep, keepRows: opts.keepRows, tableFiles };
  // Only tables whose names and part lists passed the manifest check are read; the others are already reported.
  const soundTables = Object.entries(manifest.tables).filter(([table]) => shape.sound.has(table));
  const jobs = soundTables.flatMap(([table, entry]) => entry.parts.map((part) => ({ table, part })));
  const results = await inBatches(jobs, READS_AT_ONCE, (job) => checkPart(ctx, job.part));

  let cursor = 0;
  for (const [table, entry] of soundTables) {
    const mine = results.slice(cursor, cursor + entry.parts.length);
    cursor += entry.parts.length;
    checked += mine.length;
    const tableProblems = mine.flatMap((result) => result.problems);
    problems.push(...tableProblems);
    if (tableProblems.length > 0 || !deep) continue;

    const total = mine.reduce((sum, result) => sum + (result.count ?? 0), 0);
    if (total !== entry.rows) {
      problems.push(`Table ${table} holds ${rowsText(total)} in its files but the manifest says ${rowsText(entry.rows)}`);
      continue;
    }
    if (opts.keepRows) tables[table] = mine.flatMap((result) => result.rows ?? []);
  }

  if (opts.includeBlobs) {
    const index = await loadBlobIndex(store, run, opts.dataKey, deep);
    if (index.present) checked += 1;
    problems.push(...index.problems);

    if (index.entries && opts.sampleBlobs > 0) {
      const pool = new PoolListings(store);
      // A pool file bigger than sampleMaxBytes (by the size in the locked index) is never read: a time-boxed caller cannot afford it.
      const limit = opts.sampleMaxBytes;
      const candidates = limit === undefined ? index.entries : index.entries.filter((entry) => entry.size <= limit);
      const sample = pickSample(candidates, opts.sampleBlobs);
      const outcomes = await inBatches(sample, READS_AT_ONCE, (entry) => checkPoolFile(pool, store, entry, opts.dataKey));
      checked += sample.length;
      sample.forEach((entry, i) => {
        const problem = outcomes[i];
        if (problem) problems.push(`${poolLabel(entry)} ${problem}`);
      });
    }
  }

  return { problems, checked, keyChecked: deep, tables };
}

/**
 * Checks a run without changing anything and reports every problem it finds.
 *
 * Without the master key it still checks that every stored file is there with
 * the size and sha256 the manifest says, and reports `keyChecked: false`. With
 * the key (or for a plaintext run) it also checks every authentication tag,
 * unzips each part, compares row counts, checks the blob index, and opens
 * `sampleBlobs` (default 0) random pool files and matches their plaintext sha256.
 * `sampleMaxBytes` (default: no limit) leaves out of that sample every pool file whose
 * size in the blob index is bigger, so a caller with a time limit never opens a huge file.
 *
 * It never throws because of a bad file: those become `problems`. It does throw
 * for a ref that names no run, and WrongKeyError for a key that does not open
 * the vault (that is a key problem, not a damaged backup).
 */
export async function verifyRun(
  store: DriveStore,
  ref: "latest" | string | ResolvedRun,
  opts: { masterKey: Buffer | null; sampleBlobs?: number; sampleMaxBytes?: number }
): Promise<VerifyReport> {
  const run = typeof ref === "string" ? await resolveRun(store, ref) : ref;
  const dataKey = run.manifest.encryption !== "none" && opts.masterKey ? openDataKey(opts.masterKey, run.manifest.encryption) : null;

  const inspection = await inspectRun(store, run, {
    dataKey,
    sampleBlobs: opts.sampleBlobs ?? 0,
    sampleMaxBytes: opts.sampleMaxBytes,
    keepRows: false,
    includeBlobs: true,
  });
  return {
    ok: inspection.problems.length === 0,
    keyChecked: inspection.keyChecked,
    checked: inspection.checked,
    problems: inspection.problems,
  };
}

// ---------------------------------------------------------------------------
// Loading the database
// ---------------------------------------------------------------------------

/**
 * Reads, checks and opens every table of a run and returns it as a snapshot
 * for restoreSnapshot. Everything the database restore needs is checked
 * first; nothing is returned from a run with any problem. (The blob index and
 * the pool files are checked by verifyRun and restoreBlobs, so damage there
 * cannot stop the database from coming back.)
 *
 * Throws BackupIntegrityError listing every problem, EncryptionKeyRequiredError
 * for an encrypted run with no key, WrongKeyError (never a corruption
 * error) for a key that does not open the vault, and UnencryptedBackupError for
 * a plaintext run when a key was given (unless `allowUnencrypted`).
 */
export async function loadSnapshot(
  store: DriveStore,
  run: ResolvedRun,
  opts: { masterKey: Buffer | null; allowUnencrypted?: boolean }
): Promise<{ snapshot: RestorableSnapshot; report: VerifyReport }> {
  assertEncryptionAccepted(run.manifest, opts.masterKey, opts.allowUnencrypted);
  const dataKey = dataKeyFor(run.manifest, opts.masterKey);
  const inspection = await inspectRun(store, run, { dataKey, sampleBlobs: 0, keepRows: true, includeBlobs: false });
  if (inspection.problems.length > 0) throw new BackupIntegrityError(inspection.problems);

  const { manifest } = run;
  const snapshot: RestorableSnapshot = {
    version: manifest.snapshotVersion,
    createdAt: manifest.completedAt,
    counts: Object.fromEntries(Object.entries(manifest.tables).map(([table, entry]) => [table, entry.rows])),
    tables: inspection.tables,
  };
  return { snapshot, report: { ok: true, keyChecked: inspection.keyChecked, checked: inspection.checked, problems: [] } };
}

// ---------------------------------------------------------------------------
// Restoring the Blob files
// ---------------------------------------------------------------------------

/** A new Blob store to put restored files into. Injected so tests need no network. */
export type BlobTarget = {
  put(pathname: string, body: Buffer | Readable, contentType?: string): Promise<{ url: string }>;
};

/** The two Prisma calls the link rewrite needs (a real PrismaClient fits). */
export type AssetLinkClient = {
  assetVersion: {
    updateMany(args: unknown): Promise<unknown>;
    findMany(args: unknown): Promise<{ id: string; blobUrl: string | null }[]>;
  };
};

export type RestoreBlobsOptions = {
  masterKey: Buffer | null;
  /** Accept a plaintext run although a master key was given (see UnencryptedBackupError). */
  allowUnencrypted?: boolean;
  /** When given, AssetVersion.blobUrl values that point at a restored assets file are changed to its new URL. */
  prisma?: AssetLinkClient;
  /** Files above this many bytes are streamed instead of held in memory. Defaults to 100 MB; a test seam. */
  bufferLimit?: number;
};

/** The keys a stored link's path is known by: with and without percent-encoding, minus the leading slash. */
function linkPathKeys(blobUrl: string): string[] {
  let path: string;
  try {
    path = new URL(blobUrl).pathname;
  } catch {
    return [];
  }
  const keys = [path.slice(1)];
  try {
    const decoded = decodeURIComponent(path).slice(1);
    if (decoded !== keys[0]) keys.push(decoded);
  } catch {
    // A path that is not valid percent-encoding is only matched as written.
  }
  return keys;
}

/** AssetVersion rows by the path of the file they link to, read once and updated as files are restored. */
class AssetLinks {
  private byPath: Promise<Map<string, string[]>> | null = null;

  constructor(private readonly db: AssetLinkClient) {}

  async rewrite(pathname: string, newUrl: string): Promise<number> {
    this.byPath ??= this.load();
    const ids = (await this.byPath).get(pathname) ?? [];
    if (ids.length === 0) return 0;
    const result = await this.db.assetVersion.updateMany({ where: { id: { in: ids } }, data: { blobUrl: newUrl } });
    const count = (result as { count?: unknown } | null)?.count;
    return typeof count === "number" ? count : ids.length;
  }

  private async load(): Promise<Map<string, string[]>> {
    const versions = await this.db.assetVersion.findMany({ where: { blobUrl: { not: null } }, select: { id: true, blobUrl: true } });
    const byPath = new Map<string, string[]>();
    for (const version of versions) {
      if (!version.blobUrl) continue;
      for (const key of linkPathKeys(version.blobUrl)) byPath.set(key, [...(byPath.get(key) ?? []), version.id]);
    }
    return byPath;
  }
}

/**
 * Puts every Blob file the run's index lists into the new stores in `targets`
 * (a store with no target is left out), under its original pathname.
 *
 * Each file is fetched from the pool, decrypted, and its plaintext sha256 and
 * size are checked BEFORE it is handed to `put`: a file that fails is skipped
 * and listed in `problems`, and the rest carry on. Files above the buffer limit
 * cannot be held in memory, so they stream, and their hash can only be checked
 * after the upload: a mismatch is reported (the bad file is already in the new
 * store and should be deleted). With `opts.prisma`, AssetVersion links to a
 * restored assets file are rewritten to its new URL (only for files that passed).
 *
 * Throws, before writing anything: EncryptionKeyRequiredError, WrongKeyError,
 * UnencryptedBackupError, or BackupIntegrityError when the blob index itself cannot be trusted.
 */
export async function restoreBlobs(
  store: DriveStore,
  run: ResolvedRun,
  targets: { main?: BlobTarget; assets?: BlobTarget },
  opts: RestoreBlobsOptions
): Promise<{ put: number; rewritten: number; problems: string[] }> {
  assertEncryptionAccepted(run.manifest, opts.masterKey, opts.allowUnencrypted);
  const dataKey = dataKeyFor(run.manifest, opts.masterKey);
  const entries = await readBlobIndexWith(store, run, dataKey);
  const limit = opts.bufferLimit ?? BUFFER_LIMIT_BYTES;
  const pool = new PoolListings(store);
  const links = opts.prisma ? new AssetLinks(opts.prisma) : null;

  let put = 0;
  let rewritten = 0;
  const problems: string[] = [];

  for (const entry of entries) {
    const target = targets[entry.store];
    if (!target) continue;
    const label = poolLabel(entry);

    try {
      const copies = await pool.find(entry.store, entry.driveFileName);
      if (copies.length === 0) throw new FileProblem("is missing from the pool folder");
      const candidates = candidateCopies(copies, entry.size);

      let url: string;
      if (entry.size <= limit) {
        const bytes = await firstGoodBuffer(store, candidates, entry, dataKey);
        url = (await putFile(target, entry.pathname, bytes)).url;
      } else {
        const file = await firstGoodStream(store, candidates, entry, dataKey);
        const opened = await openPoolStream(store, file, entry, dataKey);
        try {
          url = (await putFile(target, entry.pathname, opened.body)).url;
        } finally {
          // A target that gave up early must not leave the source file open.
          opened.body.destroy();
        }
        const digest = opened.digest();
        const problem = digest ? poolDigestProblem(digest, entry) : "was not read to the end by the upload";
        if (problem) {
          problems.push(`${label} was uploaded, but it ${problem}. Delete it from the new store and run the restore again.`);
          continue;
        }
      }

      put += 1;
      if (entry.store === "assets" && links) {
        try {
          rewritten += await links.rewrite(entry.pathname, url);
        } catch (error) {
          problems.push(`${label} was uploaded, but the asset links to it could not be updated (${describeError(error)})`);
        }
      }
    } catch (error) {
      problems.push(`${label} ${describeProblem(error)}`);
    }
  }

  return { put, rewritten, problems };
}

/** target.put, with a failure of the store reported as an upload failure (a stream's own TamperedError passes through). */
async function putFile(target: BlobTarget, pathname: string, body: Buffer | Readable): Promise<{ url: string }> {
  try {
    return await target.put(pathname, body);
  } catch (error) {
    if (error instanceof TamperedError) throw error;
    throw new FileProblem(`could not be uploaded (${describeError(error)})`);
  }
}

// ---------------------------------------------------------------------------
// Guard rails
// ---------------------------------------------------------------------------

/** host, port and database name of a connection URL (the password, user and options are left out), or null when it will not parse. */
function databaseIdentity(url: string): string | null {
  try {
    const parsed = new URL(url.trim());
    // Neon's pooled and direct addresses ("ep-name-pooler.region..." and "ep-name.region...") reach the same database.
    const host = parsed.hostname.toLowerCase().replace(/-pooler(?=\.)/, "");
    return `${host}:${parsed.port || "5432"}${parsed.pathname.replace(/\/+$/, "")}`;
  } catch {
    return null;
  }
}

/**
 * Throws a plain-English Error, before anything is deleted, when restoring
 * into `restoreUrl` would be a mistake:
 * - it is the live database (`liveUrl`, normally DATABASE_URL): same host,
 *   port and database name, whatever the password or options; no flag
 *   overrides this;
 * - it already holds data (`teamMemberCount > 0`) and `allowWipe` is false.
 *   "Empty" here means no team members: every real app database has at least
 *   one, and a restore target that was only just migrated has none.
 * The messages never contain either URL (they hold a password).
 */
export function assertSafeTarget(restoreUrl: string, liveUrl: string | undefined, teamMemberCount: number, allowWipe: boolean): void {
  if (liveUrl !== undefined && liveUrl.trim() !== "") {
    const restoreId = databaseIdentity(restoreUrl);
    const liveId = databaseIdentity(liveUrl);
    const same = restoreUrl.trim() === liveUrl.trim() || (restoreId !== null && restoreId === liveId);
    if (same) {
      throw new Error(
        "RESTORE_DATABASE_URL points at the live database (the same one as DATABASE_URL). Nothing was changed. " +
          "A restore wipes its target, so point RESTORE_DATABASE_URL at a new, empty database or a scratch copy."
      );
    }
  }

  if (teamMemberCount > 0 && !allowWipe) {
    throw new Error(
      `The target database already holds data (${teamMemberCount} team member${teamMemberCount === 1 ? "" : "s"}), and a restore wipes everything in it. Nothing was changed. ` +
        "Use a new, empty database, or add --allow-wipe if this is a scratch database that is safe to erase."
    );
  }
}
