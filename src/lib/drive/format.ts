import { createHash } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";

import { z } from "zod";

import { reviveDates } from "../restore-helpers";
import { cryptInfoSchema, encryptionInfoSchema } from "./crypto";
import type { BlobItem, Manifest } from "./types";

/**
 * The on-disk format of one backup run, in one place so the writer, the
 * retention code, the restore and the admin page cannot drift apart.
 *
 * Layout under the vault root:
 *   daily/YYYY-MM-DD/manifest.json               (written LAST)
 *   daily/YYYY-MM-DD/blobs-index.json.gz
 *   daily/YYYY-MM-DD/tables/<table>.part-0001.json.gz
 *   monthly/YYYY-MM/...                          (a copy of the month's first complete daily run)
 *   blobs/main/<poolFileName>, blobs/assets/<poolFileName>
 */

export const FORMAT_VERSION = 1;

/** Rows per table part file. */
export const PART_ROWS = 20000;

/** Tables left out of the Drive copy: login state, worthless after a restore. */
export const OMITTED_TABLES: readonly string[] = ["sessions", "verificationTokens"];

export const MANIFEST_FILE = "manifest.json";
export const BLOBS_INDEX_FILE = "blobs-index.json.gz";
/** Plain JSON array of "<store>/<driveFileName>" pool files a run uses; readable without the key so retention and the guardian script can find unreferenced pool files. */
export const POOL_REFS_FILE = "pool-refs.json";
export const DAILY_FOLDER = "daily";
export const MONTHLY_FOLDER = "monthly";
export const TABLES_FOLDER = "tables";
export const BLOBS_FOLDER = "blobs";

/** UTC calendar date, "2026-12-03". The run id of a daily run. */
export function dateKey(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/** UTC year and month, "2026-12". The id of a monthly copy. */
export function monthKey(d: Date): string {
  return d.toISOString().slice(0, 7);
}

/** True for a real calendar date written YYYY-MM-DD (so "2026-02-30" is not a run id). */
export function isRunId(s: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!match) return false;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

/** True for YYYY-MM with a month from 01 to 12. */
export function isMonthId(s: string): boolean {
  return /^\d{4}-(0[1-9]|1[0-2])$/.test(s);
}

/** UTC midnight of a run id's day, or of the first day of a monthly id's month. */
export function runIdToDate(id: string): Date {
  const date = new Date(0);
  if (isRunId(id)) {
    date.setUTCFullYear(Number(id.slice(0, 4)), Number(id.slice(5, 7)) - 1, Number(id.slice(8, 10)));
  } else if (isMonthId(id)) {
    date.setUTCFullYear(Number(id.slice(0, 4)), Number(id.slice(5, 7)) - 1, 1);
  } else {
    throw new RangeError(`"${id}" is not a run id (YYYY-MM-DD) or a month id (YYYY-MM)`);
  }
  return date;
}

/**
 * Chunks a table's rows into parts of at most PART_ROWS. An empty table still
 * yields one empty part, so every table has at least one file to verify.
 */
export function splitParts<T>(rows: T[]): T[][] {
  if (rows.length === 0) return [[]];
  const parts: T[][] = [];
  for (let i = 0; i < rows.length; i += PART_ROWS) parts.push(rows.slice(i, i + PART_ROWS));
  return parts;
}

/**
 * The file name of part `n` (counting from 1) of a table, as it appears inside
 * a run's `tables/` folder, e.g. "tasks.part-0001.json.gz".
 */
export function partFileName(table: string, n: number): string {
  if (!/^[A-Za-z0-9_]+$/.test(table)) throw new Error(`Invalid table name for a backup file: "${table}"`);
  if (!Number.isInteger(n) || n < 1) throw new Error(`Invalid part number for a backup file: ${n}`);
  return `${table}.part-${String(n).padStart(4, "0")}.json.gz`;
}

/** JSON, then gzip. The same value always gives the same bytes, so repeated runs hash the same. */
export function gzipJson(v: unknown): Buffer {
  return gzipSync(Buffer.from(JSON.stringify(v), "utf8"));
}

/**
 * Inverse of gzipJson. Date strings stay strings unless `reviveDates` is set.
 * Do not set it for table rows or blob indexes: the reviver turns EVERY string that
 * looks like a timestamp into a Date, including text and JSON values, which Prisma
 * then refuses (text) or rewrites (JSON). Prisma reads ISO strings for DateTime itself.
 */
export function gunzipJson<T>(b: Buffer, opts: { reviveDates?: boolean } = {}): T {
  const text = gunzipSync(b).toString("utf8");
  return JSON.parse(text, opts.reviveDates ? reviveDates : undefined) as T;
}

export function sha256Hex(b: Buffer | string): string {
  return createHash("sha256").update(b).digest("hex");
}

/**
 * The name a Blob file gets in the shared pool (`blobs/<store>/`): the
 * pathname with "/" written as "__", then the first 8 letters and digits of
 * the etag, so two versions of one pathname never collide. Refuses a blob with
 * no usable etag rather than risk reusing a stale pooled copy.
 */
export function poolFileName(item: Pick<BlobItem, "pathname" | "etag"> & Partial<BlobItem>): string {
  const tag = item.etag.replace(/[^A-Za-z0-9]/g, "").slice(0, 8);
  if (!tag) throw new Error(`Blob "${item.pathname}" has no usable etag, so it cannot get a pool file name`);
  return `${item.pathname.replace(/\//g, "__")}__${tag}`;
}

export type ManifestIssue = { path: string; message: string };

/** manifest.json exists but is not a valid manifest. `message` names every field that is wrong. */
export class ManifestError extends Error {
  readonly issues: ManifestIssue[];

  constructor(message: string, issues: ManifestIssue[] = []) {
    super(message);
    this.name = "ManifestError";
    this.issues = issues;
  }
}

const nonNegativeInt = z.number().int().nonnegative();
const sha256Field = z.string().regex(/^[0-9a-f]{64}$/, "must be 64 lowercase hex characters");
const isoTime = z.iso.datetime({ offset: true });

const partEntrySchema = z.object({
  file: z.string().min(1),
  rows: nonNegativeInt,
  bytes: nonNegativeInt,
  sha256: sha256Field,
  crypt: cryptInfoSchema.optional(),
});

/**
 * `"none"`, or an encryption block. Checked by hand rather than with a union so
 * a bad block is reported field by field (`encryption.keyId`) instead of as one
 * unhelpful "invalid input" on `encryption`. Never copies the input into a message.
 */
const encryptionSchema = z
  .unknown()
  .superRefine((value, ctx) => {
    if (value === "none") return;
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      ctx.addIssue({ code: "custom", message: 'must be "none" or an encryption block' });
      return;
    }
    const result = encryptionInfoSchema.safeParse(value);
    if (!result.success) {
      for (const issue of result.error.issues) ctx.addIssue({ code: "custom", path: issue.path, message: issue.message });
    }
  })
  .transform((value) => value as Manifest["encryption"]);

const tableEntrySchema = z.object({
  rows: nonNegativeInt,
  parts: z.array(partEntrySchema),
});

const manifestSchema = z.object({
  formatVersion: z.literal(FORMAT_VERSION),
  snapshotVersion: z.number().int().positive(),
  runId: z.string().refine(isRunId, "must be a date like 2026-12-03"),
  startedAt: isoTime,
  completedAt: isoTime,
  status: z.enum(["complete", "partial"]),
  commitSha: z.string().nullable(),
  encryption: encryptionSchema,
  omittedTables: z.array(z.string()),
  tables: z.record(z.string(), tableEntrySchema),
  blobs: z.object({
    index: z
      .object({ file: z.string().min(1), bytes: nonNegativeInt, sha256: sha256Field, crypt: cryptInfoSchema.optional() })
      .nullable(),
    count: nonNegativeInt,
    totalBytes: nonNegativeInt,
    skipped: z.array(z.object({ pathname: z.string(), reason: z.string() })),
  }),
  totalBytes: nonNegativeInt,
  staleParts: z.array(z.string().min(1)).optional(),
});

/**
 * Reads manifest.json. Throws ManifestError, listing every field that is
 * wrong (as `tables.tasks.parts.0.sha256`), when it is not a valid manifest.
 * The text of a bad file is never copied into the message.
 */
export function parseManifest(text: string): Manifest {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new ManifestError("manifest.json is not valid JSON");
  }

  const result = manifestSchema.safeParse(raw);
  if (!result.success) {
    const issues = result.error.issues.map((issue) => ({
      path: issue.path.map(String).join(".") || "(whole file)",
      message: issue.message,
    }));
    const noun = issues.length === 1 ? "problem" : "problems";
    throw new ManifestError(
      `manifest.json is not a valid backup manifest (${issues.length} ${noun}): ${issues.map((i) => `${i.path}: ${i.message}`).join("; ")}`,
      issues
    );
  }

  const manifest: Manifest = result.data;
  return manifest;
}
