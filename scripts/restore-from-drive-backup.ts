import { readFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";

import { neonConfig } from "@neondatabase/serverless";
import { PrismaNeon } from "@prisma/adapter-neon";
import { PrismaPg } from "@prisma/adapter-pg";
import { put as putToBlobStore } from "@vercel/blob";
import { config as loadDotenv } from "dotenv";
import ws from "ws";

import { PrismaClient } from "../src/generated/prisma/client";
import { DriveConfigError, getDriveConfig } from "../src/lib/drive/config";
import { CryptoConfigError, WrongKeyError, parseMasterKey } from "../src/lib/drive/crypto";
import { LocalFolderStore } from "../src/lib/drive/local-folder-store";
import {
  type BlobTarget,
  BackupIntegrityError,
  EncryptionKeyRequiredError,
  FutureRunError,
  UnencryptedBackupError,
  assertEncryptionAccepted,
  assertSafeTarget,
  loadSnapshot,
  resolveRun,
  restoreBlobs,
  verifyRun,
} from "../src/lib/drive/restore";
import type { DriveStore, Manifest } from "../src/lib/drive/types";
import { isPrismaError } from "../src/lib/prisma-errors";
import { DEFAULT_RESTORE_TIMEOUT_MS, MAX_RESTORE_TIMEOUT_MS, RestoreCountError, RestoreTimeoutSettingError, parseRestoreTimeout, restoreSnapshot } from "../src/lib/restore-snapshot";
import { safeEqualSecret } from "../src/lib/secret-compare";

/**
 * Restores the app from the encrypted backup vault in Google Drive (or from a
 * downloaded copy of it). A backup nobody has restored is not a backup, so
 * this is also how the vault is proven: run it with --verify-only to check
 * the files, with --dry-run to restore into a scratch database and compare
 * every table, and with neither to bring back a real database.
 *
 * Usage (from the project root; the full steps are in docs/backup-restore-runbook.md):
 *   npx tsx scripts/restore-from-drive-backup.ts --verify-only
 *   npx tsx scripts/restore-from-drive-backup.ts --dry-run                 into a brand new, empty scratch database
 *   npx tsx scripts/restore-from-drive-backup.ts --dry-run --allow-wipe    into a scratch database that already has data (it is erased)
 *   npx tsx scripts/restore-from-drive-backup.ts --run 2026-12-03 --blobs
 *
 * Options:
 *   --run <latest|YYYY-MM-DD|YYYY-MM>  which backup (default: latest, the newest finished daily one)
 *   --from-folder <path>               read a downloaded copy of the vault folder instead of Google Drive
 *   --verify-only                      check the backup is intact; touches no database
 *   --dry-run                          restore into the scratch database and compare every table
 *                                      with the backup. It does NOT allow wiping: a target that
 *                                      already has data also needs --allow-wipe.
 *   --allow-wipe                       allow restoring into a database that already has data (every
 *                                      table in it is erased first), with or without --dry-run
 *   --confirm-host <host>              needed with --allow-wipe on a target that has data: the host name of
 *                                      RESTORE_DATABASE_URL, typed exactly. Run in a terminal without it and the command
 *                                      shows the host and database and asks you to type the host instead.
 *   --allow-unencrypted                open a backup that is NOT encrypted even though a key was given (refused
 *                                      otherwise: a locked vault should not hold an unlocked night)
 *   --allow-future                     restore a backup dated in the future when it is named with --run (refused otherwise:
 *                                      a real backup is never dated in the future; one may have been planted)
 *   --blobs                            also put the uploaded files into NEW Blob stores
 *   --key-file <path>                  read the master key from a file (keeps it out of shell history)
 *
 * Environment:
 *   RESTORE_DATABASE_URL               the database to restore into, and the ONLY one this command writes to.
 *                                      Use a database you can afford to lose. DATABASE_URL is never the
 *                                      target; it is read only to refuse a restore into that same database.
 *                                      On a development machine it normally points at the development
 *                                      database, NOT production, so that check cannot tell production
 *                                      from any other database. Read the "Restoring into database ... on
 *                                      ..." line the command prints before it erases anything.
 *   BACKUP_ENCRYPTION_KEY              the master key (or --key-file)
 *   RESTORE_TRANSACTION_TIMEOUT_MS     optional: how long the restore may run, in milliseconds (default 120000, the most 3600000).
 *                                      Raise it when the restore stops with "took longer than the time allowed".
 *   GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON, GOOGLE_DRIVE_BACKUP_FOLDER_ID   the vault (or --from-folder)
 *   RESTORE_BLOB_READ_WRITE_TOKEN, RESTORE_ASSETS_READ_WRITE_TOKEN     for --blobs: the NEW stores
 *
 * Exit code 0 when everything checked out, 1 when anything failed, 2 for a mistake in the options.
 */

export type CliArgs = {
  run: string;
  fromFolder: string | null;
  verifyOnly: boolean;
  dryRun: boolean;
  allowWipe: boolean;
  allowUnencrypted: boolean;
  allowFuture: boolean;
  confirmHost: string | null;
  blobs: boolean;
  keyFile: string | null;
};

/** The options were wrong. The message says how. */
class UsageError extends Error {}

/** A refusal in plain English; the message is printed as it is. */
class CliError extends Error {}

const USAGE = [
  "Usage: npx tsx scripts/restore-from-drive-backup.ts [options]",
  "  --run <latest|YYYY-MM-DD|YYYY-MM>  which backup (default: latest)",
  "  --from-folder <path>               read a downloaded copy of the vault folder instead of Google Drive",
  "  --verify-only                      check the backup is intact; touches no database",
  "  --dry-run                          restore into the scratch database and compare every table",
  "  --allow-wipe                       allow erasing a target that already has data (also needed with --dry-run)",
  "  --confirm-host <host>              with --allow-wipe on a target that has data: the host of RESTORE_DATABASE_URL, to confirm it is the right database",
  "  --allow-unencrypted                open a backup that is NOT encrypted although a key was given",
  "  --allow-future                     restore a backup dated in the future when named with --run (refused otherwise)",
  "  --blobs                            also put the uploaded files into new Blob stores",
  "  --key-file <path>                  read the master key from a file",
  "Example for a scratch database that already has data: --dry-run --allow-wipe",
];

const VALUE_FLAGS = new Set(["--run", "--from-folder", "--key-file", "--confirm-host"]);
const SWITCHES = new Set(["--verify-only", "--dry-run", "--allow-wipe", "--allow-unencrypted", "--allow-future", "--blobs"]);

export function parseArgs(argv: string[]): CliArgs {
  const values = new Map<string, string>();
  const switches = new Set<string>();

  for (let i = 0; i < argv.length; i++) {
    const [flag, inline] = splitFlag(argv[i]);
    if (SWITCHES.has(flag)) {
      switches.add(flag);
    } else if (VALUE_FLAGS.has(flag)) {
      const value = inline ?? argv[++i];
      if (value === undefined || value.startsWith("--")) throw new UsageError(`${flag} needs a value.`);
      values.set(flag, value);
    } else {
      throw new UsageError(`Unknown option ${flag}.`);
    }
  }

  const args: CliArgs = {
    run: values.get("--run") ?? "latest",
    fromFolder: values.get("--from-folder") ?? null,
    verifyOnly: switches.has("--verify-only"),
    dryRun: switches.has("--dry-run"),
    allowWipe: switches.has("--allow-wipe"),
    allowUnencrypted: switches.has("--allow-unencrypted"),
    allowFuture: switches.has("--allow-future"),
    confirmHost: values.get("--confirm-host") ?? null,
    blobs: switches.has("--blobs"),
    keyFile: values.get("--key-file") ?? null,
  };
  if (args.verifyOnly && args.dryRun) throw new UsageError("Use either --verify-only or --dry-run, not both.");
  if (args.verifyOnly && args.blobs) throw new UsageError("--verify-only only checks files, so it cannot be combined with --blobs.");
  return args;
}

function splitFlag(arg: string): [string, string | undefined] {
  const at = arg.indexOf("=");
  return arg.startsWith("--") && at > 0 ? [arg.slice(0, at), arg.slice(at + 1)] : [arg, undefined];
}

/**
 * The client for the database being restored into. Neon hosts (`*.neon.tech`)
 * use the Neon adapter, as the app does; anything else (a local Postgres, a
 * scratch container) uses the plain Postgres adapter.
 */
export function createRestoreClient(url: string): PrismaClient {
  let host = "";
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    // An address that does not parse goes to the Postgres adapter, which reports it.
  }
  if (host.endsWith("neon.tech")) {
    neonConfig.webSocketConstructor = ws;
    return new PrismaClient({ adapter: new PrismaNeon({ connectionString: url }) });
  }
  return new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
}

/** The new Blob stores for --blobs: the main store is private, the assets store public, like the live ones. */
function createBlobTargets(env: Env): { main: BlobTarget; assets: BlobTarget } {
  const target = (token: string | undefined, access: "private" | "public"): BlobTarget => ({
    async put(pathname, body, contentType) {
      const result = await putToBlobStore(pathname, body, {
        access,
        token,
        addRandomSuffix: false,
        allowOverwrite: true,
        contentType,
        multipart: !Buffer.isBuffer(body),
      });
      return { url: result.url };
    },
  });
  return {
    main: target(env.RESTORE_BLOB_READ_WRITE_TOKEN?.trim(), "private"),
    assets: target(env.RESTORE_ASSETS_READ_WRITE_TOKEN?.trim(), "public"),
  };
}

type Env = Record<string, string | undefined>;

/** The pieces a test replaces. Everything defaults to the real thing. */
export type CliDeps = {
  createStore?: (args: CliArgs, env: Env) => Promise<DriveStore>;
  createClient?: (url: string) => PrismaClient;
  makeBlobTargets?: (env: Env) => { main: BlobTarget; assets: BlobTarget };
  /** Asks the person at the keyboard one question and returns what they typed. null: nobody is there to ask (the default is terminalAsk()). */
  ask?: ((question: string) => Promise<string>) | null;
  out?: (line: string) => void;
  err?: (line: string) => void;
};

/**
 * A function that prints a question and returns the line typed back, or null when this is not a real terminal
 * (input or output is a pipe or a file: a script, a scheduled job, a test), so nothing ever waits for an answer
 * that cannot come. Input that ends (Ctrl-D) answers with nothing, which confirms nothing.
 */
export function terminalAsk(
  input: NodeJS.ReadableStream & { isTTY?: boolean } = process.stdin,
  output: NodeJS.WritableStream & { isTTY?: boolean } = process.stdout
): ((question: string) => Promise<string>) | null {
  if (!input.isTTY || !output.isTTY) return null;
  return async (question) => {
    const rl = createInterface({ input, output, terminal: false });
    try {
      const closed = new Promise<string>((resolve) => rl.once("close", () => resolve("")));
      const typed = rl.question(question).catch(() => "");
      return await Promise.race([typed, closed]);
    } finally {
      rl.close();
    }
  };
}

/** The host name of a database address, lower case, or null when it will not parse. */
function targetHost(url: string): string | null {
  try {
    return new URL(url.trim()).hostname.toLowerCase() || null;
  } catch {
    return null;
  }
}

/** Typed or given host against the target's host: the whole name, any letter case, nothing else. */
function sameHost(typed: string, host: string): boolean {
  return typed.trim().toLowerCase() === host;
}

/**
 * Before erasing a target that has data: the operator must say, in words, WHICH database it is. A flag that was
 * given has already been checked (refuseWrongConfirmHost); otherwise a person at a terminal is shown the host and
 * database and must type the host, and with nobody to ask the restore is refused. Every message is fixed text.
 */
async function confirmErase(args: CliArgs, restoreUrl: string, existing: number, ask: CliDeps["ask"], out: (line: string) => void): Promise<void> {
  if (args.confirmHost !== null) return;
  const host = targetHost(restoreUrl);
  const where = describeTarget(restoreUrl);
  if (host === null) {
    throw new CliError("The host of RESTORE_DATABASE_URL cannot be read, so erasing the data in it cannot be confirmed. Nothing was changed.");
  }
  if (!ask) {
    throw new CliError(
      `This restore would ERASE every table in ${where}. To confirm that is the right database, run again with --confirm-host ${host} ` +
        "(the host name exactly as it appears in RESTORE_DATABASE_URL), or run the command in a terminal and type the host name when asked. Nothing was changed."
    );
  }
  out(`The target is ${where}. It holds ${plural(existing, "team member")} and every table in it will be ERASED.`);
  const typed = await ask(`To confirm, type the host name (${host}) and press Enter, or just press Enter to cancel: `);
  if (!sameHost(typed, host)) throw new CliError(`The host name typed is not "${host}". Nothing was changed.`);
}

/** A --confirm-host that is not the target's host is refused at once (what was given is never echoed). */
function refuseWrongConfirmHost(args: CliArgs, restoreUrl: string): void {
  if (args.confirmHost === null) return;
  const host = targetHost(restoreUrl);
  if (host === null) {
    throw new CliError("--confirm-host cannot be checked because the host of RESTORE_DATABASE_URL cannot be read. Nothing was changed.");
  }
  if (!sameHost(args.confirmHost, host)) {
    throw new CliError(`--confirm-host is not the host of RESTORE_DATABASE_URL, which is "${host}". Nothing was changed.`);
  }
}

async function createStore(args: CliArgs, env: Env): Promise<DriveStore> {
  if (args.fromFolder) return new LocalFolderStore(args.fromFolder);

  const config = getDriveConfig(env);
  if (!config) {
    throw new CliError(
      "No Google Drive vault is set up here. Set GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON and GOOGLE_DRIVE_BACKUP_FOLDER_ID, " +
        "or point --from-folder at a downloaded copy of the vault folder."
    );
  }
  // Loaded only now so a restore from a folder never needs the Google libraries.
  const { createGoogleDriveStore } = await import("../src/lib/drive/google-store");
  return createGoogleDriveStore(config);
}

function readMasterKey(args: CliArgs, env: Env): Buffer | null {
  if (args.keyFile) {
    let text: string;
    try {
      text = readFileSync(args.keyFile, "utf8");
    } catch {
      throw new CliError(`The key file ${args.keyFile} could not be read.`);
    }
    const key = parseMasterKey(text);
    if (!key) throw new CliError(`The key file ${args.keyFile} is empty.`);
    return key;
  }
  return parseMasterKey(env.BACKUP_ENCRYPTION_KEY);
}

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;

/** A git commit id as written in a manifest: plain hex, 7 to 64 characters (a short id, a sha1 or a sha256). */
const COMMIT_ID = /^[0-9a-f]{7,64}$/i;

/**
 * The commit of the app's code this backup was made from, or null when the manifest does not
 * record one. A value that is not plain hex is treated as not recorded and never printed:
 * a manifest is not locked, so no free text may travel from it into the operator's terminal.
 */
function codeVersion(manifest: Manifest): string | null {
  const sha = manifest.commitSha;
  return typeof sha === "string" && COMMIT_ID.test(sha) ? sha : null;
}

/**
 * Prisma stopped the restore transaction because it ran out of time (the 120 second limit of
 * restoreSnapshot) or could not get started in time. Prisma gives these error code P2028; the
 * message text is the fallback for an error that lost its code on the way.
 */
function isTransactionTimeout(error: unknown): boolean {
  if (isPrismaError(error, "P2028")) return true;
  const message = error instanceof Error ? error.message : "";
  return /expired transaction|Unable to start a transaction in the given time/i.test(message);
}

/** The last line of an error's message, with every secret hidden: Prisma puts the rows it was inserting at the top of a message and the reason at the end. */
function shortReason(error: unknown, secrets: string[]): string {
  const message = error instanceof Error ? error.message : "unknown error";
  let line = message.trim().split("\n").pop() ?? "unknown error";
  for (const secret of secrets) if (secret) line = line.split(secret).join("[hidden]");
  return line.length > 300 ? `${line.slice(0, 300)}...` : line;
}

/** `database "name" on "host"` for a message: no user, password, port or options. "the target database" when the address will not parse. */
function describeTarget(url: string): string {
  try {
    const parsed = new URL(url.trim());
    const database = decodeURIComponent(parsed.pathname.replace(/^\/+/, "").split("/")[0] ?? "");
    if (parsed.hostname && database) return `database "${database}" on "${parsed.hostname}"`;
  } catch {
    // Falls through to the plain wording.
  }
  return "the target database";
}

/** Everything in a database address that must never be printed. */
function secretsIn(url: string): string[] {
  const secrets = [url, url.trim()];
  try {
    const { password } = new URL(url.trim());
    if (password) secrets.push(password, decodeURIComponent(password));
  } catch {
    // Nothing more to hide in an address that does not parse.
  }
  return secrets;
}

/**
 * A line of output with control characters replaced by "?". Line breaks and tabs stay (a multi-line message is
 * one line to the callers). Whatever came from a backup, a store or a database, nothing can move the cursor,
 * clear the screen or set the terminal's title through this command.
 */
function cleanLine(line: string): string {
  return line.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029]/g, "?");
}

/** Runs the command and returns its exit code. All output goes through `deps.out` and `deps.err`. */
export async function runCli(argv: string[], env: Env, deps: CliDeps = {}): Promise<number> {
  const writeOut = deps.out ?? ((line: string) => console.log(line));
  const writeErr = deps.err ?? ((line: string) => console.error(line));
  const out = (line: string) => writeOut(cleanLine(line));
  const err = (line: string) => writeErr(cleanLine(line));
  const secrets: string[] = [];

  try {
    const args = parseArgs(argv);
    const masterKey = readMasterKey(args, env);

    // Everything that can be refused without touching the vault or a database comes first.
    const restoreUrl = (env.RESTORE_DATABASE_URL ?? "").trim();
    let timeoutMs = DEFAULT_RESTORE_TIMEOUT_MS;
    if (!args.verifyOnly) {
      if (!restoreUrl) {
        throw new CliError(
          "RESTORE_DATABASE_URL is not set. Point it at a NEW, EMPTY Postgres database (with --dry-run, a scratch one). " +
            "This command never uses DATABASE_URL as the target."
        );
      }
      secrets.push(...secretsIn(restoreUrl));
      timeoutMs = readTimeout(env);
      // Same database as the live one: refused here, before any connection is opened.
      refuseUnsafeTarget(restoreUrl, env.DATABASE_URL, 0, true);
      refuseWrongConfirmHost(args, restoreUrl);
      if (args.blobs) requireNewBlobStores(env);
    }

    const store = await (deps.createStore ?? createStore)(args, env);
    const run = await resolveRun(store, args.run, { allowFuture: args.allowFuture });
    const manifest = run.manifest;
    const rows = Object.values(manifest.tables).reduce((sum, table) => sum + table.rows, 0);
    out(
      `Backup ${manifest.runId} (${run.kind}), finished ${manifest.completedAt}: ${plural(Object.keys(manifest.tables).length, "table")}, ` +
        `${plural(rows, "row")}, ${manifest.encryption === "none" ? "NOT encrypted" : "encrypted"}${manifest.status === "partial" ? ", partial (some files were skipped)" : ""}.`
    );
    // The app's code at this version is what the target's tables must be built from (see the no-tables hint below).
    const version = codeVersion(manifest);
    out(`Code version of this backup: ${version ?? "not recorded"}`);

    // A plaintext night in a vault that has a key is refused in every mode, before any file is read or database opened.
    assertEncryptionAccepted(manifest, masterKey, args.allowUnencrypted);
    if (manifest.encryption === "none" && masterKey) {
      out("NOTE: this backup is NOT encrypted. It is being opened anyway because --allow-unencrypted was given.");
    }

    if (args.verifyOnly) {
      out("Checking every file of the backup against its manifest...");
      const report = await verifyRun(store, run, { masterKey, sampleBlobs: 10 });
      if (!report.ok) {
        err(`BACKUP DAMAGED: ${plural(report.problems.length, "problem")} found.`);
        for (const problem of report.problems) err(`  - ${problem}`);
        return 1;
      }
      out(`BACKUP VERIFIED: ${plural(report.checked, "file")} checked and none are damaged.`);
      if (!report.keyChecked) {
        out(
          "Only the stored files' sizes and checksums were checked; the contents were not opened. " +
            "Set BACKUP_ENCRYPTION_KEY (or pass --key-file) to also check the encryption and the row counts."
        );
      }
      return 0;
    }

    out("Checking every file of the backup before touching the database...");
    const { snapshot } = await loadSnapshot(store, run, { masterKey, allowUnencrypted: args.allowUnencrypted });
    out(`All files check out. Snapshot v${snapshot.version} from ${snapshot.createdAt}.`);

    const label = args.dryRun ? "SCRATCH RESTORE" : "RESTORE";
    const prisma = (deps.createClient ?? createRestoreClient)(restoreUrl);
    try {
      // "Empty" means no team members (see assertSafeTarget): a migrated but unused database has none.
      let existing: number;
      try {
        existing = await prisma.teamMember.count();
      } catch (error) {
        // Prisma's migrate command reads DATABASE_URL (never RESTORE_DATABASE_URL), and this command refuses to restore
        // while DATABASE_URL is the target, so the address is set for the one command and removed again.
        throw new CliError(
          "The target database could not be read, most likely because it has no tables yet. " +
            `Create them from the app's code${version ? ` at commit ${version}` : ""}. In PowerShell: set $env:DATABASE_URL to the new empty database's DIRECT address ` +
            "(the one without -pooler in it), run npx prisma migrate deploy, then run Remove-Item Env:DATABASE_URL " +
            "(this command refuses to restore while DATABASE_URL is the target), and run this command again. " +
            `(${shortReason(error, secrets)})`
        );
      }
      // --dry-run does not skip this: a non-empty target needs --allow-wipe in every mode.
      refuseUnsafeTarget(restoreUrl, env.DATABASE_URL, existing, args.allowWipe);
      // --allow-wipe says the data may go; naming the host says this is the database it may go from.
      if (existing > 0) await confirmErase(args, restoreUrl, existing, deps.ask === undefined ? terminalAsk() : deps.ask, out);

      // The one line before the first write that lets the operator see WHICH database is about to be written (host and name only).
      const where = describeTarget(restoreUrl);
      out(
        existing > 0
          ? `Restoring into ${where}. Every table there will be emptied first, except the Sales history log (it holds ${plural(existing, "team member")}).`
          : `Restoring into ${where}.`
      );
      let result: Awaited<ReturnType<typeof restoreSnapshot>>;
      try {
        result = await restoreSnapshot(prisma, snapshot, { onWarning: err, transactionTimeoutMs: timeoutMs });
      } catch (error) {
        if (error instanceof RestoreCountError) {
          // The transaction committed: the target was wiped and refilled.
          err(`${label} FAILED: ${error.message} (${shortReason(error.cause, secrets)})`);
        } else if (isTransactionTimeout(error)) {
          // Rolled back too, but not a data problem: fixed text only, none of Prisma's message (it can hold the address).
          err(
            `${label} FAILED: the database stopped the restore before it finished: one pass took longer than the time allowed (${timeoutMs / 1000} seconds) ` +
              "(the database was too slow, or the backup is too big for one pass). Nothing was changed: the transaction was rolled back. " +
              "Try again from a machine with a faster connection to the database, or on a bigger database tier. " +
              `You can also allow more time: set RESTORE_TRANSACTION_TIMEOUT_MS to a number of milliseconds (it is ${timeoutMs} now; the most allowed is ${MAX_RESTORE_TIMEOUT_MS}) and run again.`
          );
        } else {
          // The transaction failed and rolled back.
          err(`${label} FAILED: the database refused the data, so nothing was changed. (${shortReason(error, secrets)})`);
        }
        return 1;
      }

      if (result.mismatches.length > 0) {
        err(`${label} FAILED: ${plural(result.mismatches.length, "table")} did not come back with the number of rows the backup has.`);
        err(`  ${"Table".padEnd(32)}${"Backup".padStart(10)}${"Restored".padStart(10)}`);
        for (const [table, expected, actual] of result.mismatches) {
          err(`  ${table.padEnd(32)}${String(expected).padStart(10)}${String(actual).padStart(10)}`);
        }
        return 1;
      }
      out(`${label} ${args.dryRun ? "VERIFIED" : "COMPLETE"}: all ${Object.keys(snapshot.counts).length} tables in the target match the backup's row counts.`);

      if (args.blobs) {
        out("Restoring the uploaded files into the new Blob stores...");
        let blobs: Awaited<ReturnType<typeof restoreBlobs>>;
        try {
          blobs = await restoreBlobs(store, run, (deps.makeBlobTargets ?? createBlobTargets)(env), {
            masterKey,
            allowUnencrypted: args.allowUnencrypted,
            prisma,
          });
        } catch (error) {
          // The database is already back (and the final count matched), so this must not read like the whole restore failed.
          err(`${label} FAILED: The database was restored; the uploaded files could not be: ${blobsFailure(error, secrets)}`);
          return 1;
        }
        out(`Put ${plural(blobs.put, "file")} into the new stores and pointed ${plural(blobs.rewritten, "asset link")} at them.`);
        if (blobs.problems.length > 0) {
          err(`${label} FAILED: ${plural(blobs.problems.length, "file")} could not be restored.`);
          for (const problem of blobs.problems) err(`  - ${problem}`);
          return 1;
        }
      }
      return 0;
    } finally {
      await prisma.$disconnect();
    }
  } catch (error) {
    return report(error, err, secrets);
  }
}

/** The restore's time limit from RESTORE_TRANSACTION_TIMEOUT_MS, or a refusal (printed as it is) before anything is touched. */
function readTimeout(env: Env): number {
  try {
    return parseRestoreTimeout(env.RESTORE_TRANSACTION_TIMEOUT_MS);
  } catch (error) {
    if (error instanceof RestoreTimeoutSettingError) throw new CliError(error.message);
    throw error;
  }
}

/** Why the file restore stopped: the plain-English message of a known error as it is, anything else as its redacted last line. */
function blobsFailure(error: unknown, secrets: string[]): string {
  if (
    error instanceof BackupIntegrityError ||
    error instanceof WrongKeyError ||
    error instanceof EncryptionKeyRequiredError ||
    error instanceof UnencryptedBackupError
  ) {
    return error.message;
  }
  return shortReason(error, secrets);
}

/** assertSafeTarget, its refusal printed as it is. */
function refuseUnsafeTarget(restoreUrl: string, liveUrl: string | undefined, existing: number, allowWipe: boolean): void {
  try {
    assertSafeTarget(restoreUrl, liveUrl, existing, allowWipe);
  } catch (error) {
    throw new CliError(error instanceof Error ? error.message : "The target database is not safe to restore into.");
  }
}

/** The new Blob stores must be set, and must not be the live ones. */
function requireNewBlobStores(env: Env): void {
  const main = env.RESTORE_BLOB_READ_WRITE_TOKEN?.trim();
  const assets = env.RESTORE_ASSETS_READ_WRITE_TOKEN?.trim();
  if (!main || !assets) {
    throw new CliError(
      "--blobs needs RESTORE_BLOB_READ_WRITE_TOKEN and RESTORE_ASSETS_READ_WRITE_TOKEN: the tokens of two NEW, empty Blob stores (the main one private, the assets one public)."
    );
  }
  if (safeEqualSecret(main, env.BLOB_READ_WRITE_TOKEN)) {
    throw new CliError("RESTORE_BLOB_READ_WRITE_TOKEN is the token of the live Blob store. Make a NEW Blob store for the restore and use its token.");
  }
  if (safeEqualSecret(assets, env.ASSETS_READ_WRITE_TOKEN)) {
    throw new CliError("RESTORE_ASSETS_READ_WRITE_TOKEN is the token of the live Blob store for uploaded assets. Make a NEW Blob store for the restore and use its token.");
  }
}

/** Prints a failure in plain English and gives the exit code. */
function report(error: unknown, err: (line: string) => void, secrets: string[]): number {
  if (error instanceof UsageError) {
    err(error.message);
    for (const line of USAGE) err(line);
    return 2;
  }
  if (
    error instanceof CliError ||
    error instanceof CryptoConfigError ||
    error instanceof DriveConfigError ||
    error instanceof WrongKeyError ||
    error instanceof BackupIntegrityError ||
    error instanceof FutureRunError ||
    error instanceof UnencryptedBackupError
  ) {
    err(error.message);
    return 1;
  }
  if (error instanceof EncryptionKeyRequiredError) {
    err(`${error.message} You can also pass --key-file <path> to read it from a file.`);
    return 1;
  }
  err(`The restore stopped: ${shortReason(error, secrets)}`);
  const hint = (error as { hint?: unknown } | null)?.hint;
  if (typeof hint === "string") err(hint);
  return 1;
}

// Runs only when started as the script, not when a test imports it.
if (/\/restore-from-drive-backup\.[cm]?[jt]s$/.test((process.argv[1] ?? "").replace(/\\/g, "/"))) {
  loadDotenv({ quiet: true });
  runCli(process.argv.slice(2), process.env).then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      console.error(error instanceof Error ? error.message : "The restore stopped for an unknown reason.");
      process.exitCode = 1;
    }
  );
}
