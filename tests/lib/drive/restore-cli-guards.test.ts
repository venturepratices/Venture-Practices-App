import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";

import { afterEach, describe, expect, it, vi } from "vitest";

import { assertSafeTarget } from "@/lib/drive/restore";

import { CURRENT_SNAPSHOT_VERSION } from "@/lib/restore-snapshot";

import { type Fixture, buildRun, changeFile, flipByte, fullTables, rewriteManifest } from "./restore-fixtures";

// The restore command picks its Prisma adapter by host name. These stand in for the real adapters
// and client so the test can see which one was built, without a database.
const built = vi.hoisted(() => ({ neon: [] as unknown[], pg: [] as unknown[], clients: [] as unknown[] }));
vi.mock("@prisma/adapter-neon", () => ({
  PrismaNeon: class {
    constructor(options: unknown) {
      built.neon.push(options);
    }
  },
}));
vi.mock("@prisma/adapter-pg", () => ({
  PrismaPg: class {
    constructor(options: unknown) {
      built.pg.push(options);
    }
  },
}));
vi.mock("../../../src/generated/prisma/client", () => ({
  PrismaClient: class {
    constructor(options: unknown) {
      built.clients.push(options);
    }
  },
}));

const { createRestoreClient, parseArgs, runCli, terminalAsk } = await import("../../../scripts/restore-from-drive-backup");

const RESTORE_URL = "postgres://restore_user:restore-pw-123@localhost:5432/scratch";
const LIVE_URL = "postgres://live_user:live-pw-456@ep-live-123.us-east-2.aws.neon.tech/neondb?sslmode=require";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("assertSafeTarget", () => {
  it("passes for an empty target that is not the live database", () => {
    expect(() => assertSafeTarget(RESTORE_URL, LIVE_URL, 0, false)).not.toThrow();
  });

  it("passes when the live URL is not set at all", () => {
    expect(() => assertSafeTarget(RESTORE_URL, undefined, 0, false)).not.toThrow();
    expect(() => assertSafeTarget(RESTORE_URL, "  ", 0, false)).not.toThrow();
  });

  it("refuses when the restore URL is the live URL, even after trimming", () => {
    expect(() => assertSafeTarget(LIVE_URL, LIVE_URL, 0, true)).toThrow(/live database/);
    expect(() => assertSafeTarget(`  ${LIVE_URL}\n`, LIVE_URL, 0, true)).toThrow(/live database/);
  });

  it("recognises the same database under a different password, user or option", () => {
    const sameDb = "postgresql://someone_else:another-pw@EP-LIVE-123.us-east-2.aws.neon.tech:5432/neondb";
    expect(() => assertSafeTarget(sameDb, LIVE_URL, 0, true)).toThrow(/live database/);
  });

  it("recognises Neon's pooled address of the live database", () => {
    const pooled = "postgres://live_user:live-pw-456@ep-live-123-pooler.us-east-2.aws.neon.tech/neondb?sslmode=require";
    expect(() => assertSafeTarget(pooled, LIVE_URL, 0, true)).toThrow(/live database/);
  });

  it("does not mistake another database on the same server for the live one", () => {
    const otherDb = "postgres://live_user:live-pw-456@ep-live-123.us-east-2.aws.neon.tech/restore_test";
    expect(() => assertSafeTarget(otherDb, LIVE_URL, 0, false)).not.toThrow();
  });

  it("refuses a target that already has team members unless wiping is allowed", () => {
    expect(() => assertSafeTarget(RESTORE_URL, LIVE_URL, 3, false)).toThrow(/already holds data \(3 team members\).*--allow-wipe/);
    expect(() => assertSafeTarget(RESTORE_URL, LIVE_URL, 1, false)).toThrow(/1 team member\)/);
    expect(() => assertSafeTarget(RESTORE_URL, LIVE_URL, 3, true)).not.toThrow();
  });

  it("never lets --allow-wipe override the live database check", () => {
    expect(() => assertSafeTarget(LIVE_URL, LIVE_URL, 5, true)).toThrow(/live database/);
  });

  it("never puts either URL or a password in a message", () => {
    const messages: string[] = [];
    for (const call of [
      () => assertSafeTarget(LIVE_URL, LIVE_URL, 0, true),
      () => assertSafeTarget(RESTORE_URL, LIVE_URL, 3, false),
    ]) {
      try {
        call();
      } catch (error) {
        messages.push((error as Error).message);
      }
    }
    expect(messages).toHaveLength(2);
    for (const message of messages) {
      for (const secret of ["restore-pw-123", "live-pw-456", "restore_user", "live_user", "postgres://", "neon.tech", "localhost"]) {
        expect(message).not.toContain(secret);
      }
    }
  });
});

describe("parseArgs", () => {
  it("defaults to the latest run and no flags", () => {
    expect(parseArgs([])).toEqual({ run: "latest", fromFolder: null, verifyOnly: false, dryRun: false, allowWipe: false, allowUnencrypted: false, allowFuture: false, confirmHost: null, blobs: false, keyFile: null });
  });

  it("reads every flag, with a space or an equals sign", () => {
    expect(parseArgs(["--run", "2026-12-03", "--from-folder=C:/backup", "--verify-only", "--key-file", "key.txt"])).toEqual({
      run: "2026-12-03",
      fromFolder: "C:/backup",
      verifyOnly: true,
      dryRun: false,
      allowWipe: false,
      allowUnencrypted: false,
      allowFuture: false,
      confirmHost: null,
      blobs: false,
      keyFile: "key.txt",
    });
    expect(parseArgs(["--dry-run", "--allow-wipe", "--blobs"])).toMatchObject({ dryRun: true, allowWipe: true, blobs: true, verifyOnly: false });
    expect(parseArgs(["--allow-future"])).toMatchObject({ allowFuture: true });
    expect(parseArgs(["--allow-unencrypted"])).toMatchObject({ allowUnencrypted: true });
    expect(parseArgs(["--confirm-host", "db.example.com"])).toMatchObject({ confirmHost: "db.example.com" });
    expect(parseArgs(["--confirm-host=db.example.com"])).toMatchObject({ confirmHost: "db.example.com" });
  });

  it("rejects what it does not know, and flags that are missing their value", () => {
    expect(() => parseArgs(["--wipe-everything"])).toThrow(/Unknown option --wipe-everything/);
    expect(() => parseArgs(["--run"])).toThrow(/--run needs a value/);
    expect(() => parseArgs(["--key-file", "--blobs"])).toThrow(/--key-file needs a value/);
    expect(() => parseArgs(["--confirm-host"])).toThrow(/--confirm-host needs a value/);
  });

  it("rejects combinations that do not make sense", () => {
    expect(() => parseArgs(["--verify-only", "--dry-run"])).toThrow(/--verify-only.*--dry-run/);
    expect(() => parseArgs(["--verify-only", "--blobs"])).toThrow(/--verify-only.*--blobs/);
  });
});

describe("usage text", () => {
  it("shows --dry-run --allow-wipe as the way to reuse a scratch database that has data", async () => {
    const lines: string[] = [];
    const code = await runCli(["--nope"], {}, { err: (line) => lines.push(line), out: (line) => lines.push(line) });
    expect(code).toBe(2);
    expect(lines.join(" | ")).toContain("--dry-run --allow-wipe");
    expect(lines.join(" | ")).toContain("--confirm-host");
  });
});

describe("createRestoreClient", () => {
  it("uses the Neon adapter for a neon.tech host and the plain Postgres adapter for anything else", () => {
    built.neon.length = built.pg.length = built.clients.length = 0;
    createRestoreClient("postgres://u:p@ep-abc-123.us-east-2.aws.neon.tech/db");
    expect(built.neon).toEqual([{ connectionString: "postgres://u:p@ep-abc-123.us-east-2.aws.neon.tech/db" }]);
    expect(built.pg).toEqual([]);

    createRestoreClient("postgres://u:p@localhost:5432/scratch");
    expect(built.pg).toEqual([{ connectionString: "postgres://u:p@localhost:5432/scratch" }]);
    expect(built.neon).toHaveLength(1);
    expect(built.clients).toHaveLength(2);
  });

  it("does not take a host that merely mentions neon.tech for a Neon one", () => {
    built.neon.length = built.pg.length = 0;
    createRestoreClient("postgres://u:p@neon.tech.example.com/db");
    expect(built.neon).toEqual([]);
    expect(built.pg).toHaveLength(1);
  });
});

// A stand-in for the target database: records every call and counts rows from `before` until the restore ran, then from `after`.
function stubDb(counts: { before?: Record<string, number>; after?: Record<string, number>; failCountAfterRestore?: Error } = {}) {
  const calls: string[] = [];
  const transactionOptions: unknown[] = [];
  let restored = false;
  const delegate = (model: string) =>
    new Proxy(
      {},
      {
        get: (_target, op) => async () => {
          calls.push(`${model}.${String(op)}`);
          if (op === "findMany") return [];
          if (op === "count" && restored && counts.failCountAfterRestore) throw counts.failCountAfterRestore;
          return op === "count" ? ((restored ? counts.after : counts.before)?.[model] ?? 0) : { count: 0 };
        },
      },
    );
  const tx = new Proxy({}, { get: (_target, prop) => delegate(String(prop)) });
  const own: Record<string, unknown> = {
    $transaction: async (fn: (tx: unknown) => Promise<unknown>, options?: unknown) => {
      calls.push("$transaction");
      transactionOptions.push(options);
      await fn(tx);
      restored = true;
    },
    $disconnect: async () => {
      calls.push("$disconnect");
    },
  };
  const client = new Proxy(own, { get: (target, prop) => (prop in target ? target[prop as string] : delegate(String(prop))) });
  return { client, calls, transactionOptions };
}

function harness(f: Fixture, db: ReturnType<typeof stubDb> = stubDb(), deps: Pick<NonNullable<Parameters<typeof runCli>[2]>, "ask"> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const createClient = vi.fn(() => db.client as never);
  const createStore = vi.fn(async () => f.store);
  const run = (argv: string[], env: Record<string, string | undefined> = {}) =>
    // No terminal unless a test supplies one: the command must never wait for a person while a test runs.
    runCli(argv, { BACKUP_ENCRYPTION_KEY: f.masterKey.toString("base64"), ...env }, { ask: null, createStore, createClient, out: (l) => out.push(l), err: (l) => err.push(l), ...deps });
  return { run, out, err, createClient, createStore, text: () => [...out, ...err].join("\n") };
}

const ENV = { RESTORE_DATABASE_URL: RESTORE_URL, DATABASE_URL: LIVE_URL };
const MATCHING_COUNTS = { teamMember: 3, client: 1 };

describe("restore command: --verify-only", () => {
  it("makes no database call at all, and needs no database address", async () => {
    const f = await buildRun();
    const h = harness(f);

    const code = await h.run(["--verify-only"]);

    expect(code).toBe(0);
    expect(h.createClient).not.toHaveBeenCalled();
    expect(h.text()).toContain("BACKUP VERIFIED");
    expect(h.text()).toContain("2026-12-03");
  });

  it("makes no database call even when a database address is set", async () => {
    const f = await buildRun();
    const h = harness(f);
    expect(await h.run(["--verify-only"], ENV)).toBe(0);
    expect(h.createClient).not.toHaveBeenCalled();
  });

  it("fails with a nonzero code and names the damaged file", async () => {
    const f = await buildRun();
    await changeFile(f.store, `${f.runPath}/tables/clients.part-0001.json.gz`, (bytes) => flipByte(bytes));
    const h = harness(f);

    expect(await h.run(["--verify-only"], ENV)).toBe(1);
    expect(h.createClient).not.toHaveBeenCalled();
    expect(h.text()).toContain("BACKUP DAMAGED");
    expect(h.text()).toContain("clients.part-0001.json.gz");
  });

  it("without a key still checks the files, and says what was not checked", async () => {
    const f = await buildRun();
    const h = harness(f);
    expect(await h.run(["--verify-only"], { BACKUP_ENCRYPTION_KEY: "" })).toBe(0);
    expect(h.text()).toMatch(/BACKUP_ENCRYPTION_KEY/);
    expect(h.text()).toMatch(/not opened/);
  });

  it("says wrong key, not damaged, for a key that does not open the vault", async () => {
    const f = await buildRun();
    const h = harness(f);
    expect(await h.run(["--verify-only"], { BACKUP_ENCRYPTION_KEY: randomBytes(32).toString("base64") })).toBe(1);
    expect(h.text()).toMatch(/does not open this vault/);
    expect(h.text()).not.toContain("BACKUP DAMAGED");
  });

  it("reads a downloaded folder with --from-folder, and the key from --key-file in place of the environment", async () => {
    const f = await buildRun();
    const dir = await mkdtemp(join(tmpdir(), "restore-cli-"));
    dirs.push(dir);
    for (const file of f.store.files()) {
      await mkdir(dirname(join(dir, file.path)), { recursive: true });
      await writeFile(join(dir, file.path), file.bytes);
    }
    const keyFile = join(dir, "master.key");
    await writeFile(keyFile, `${f.masterKey.toString("base64")}\n`);
    const out: string[] = [];
    const createClient = vi.fn();

    const code = await runCli(
      ["--from-folder", dir, "--key-file", keyFile, "--verify-only"],
      { BACKUP_ENCRYPTION_KEY: randomBytes(32).toString("base64") },
      { createClient, out: (l) => out.push(l), err: (l) => out.push(l) },
    );

    expect(code).toBe(0);
    expect(createClient).not.toHaveBeenCalled();
    expect(out.join("\n")).toContain("BACKUP VERIFIED");
    // The key itself is never printed.
    expect(out.join("\n")).not.toContain(f.masterKey.toString("base64"));
  });
});

describe("restore command: refusals before anything is touched", () => {
  it("needs RESTORE_DATABASE_URL, and never falls back to DATABASE_URL", async () => {
    const f = await buildRun();
    const h = harness(f);

    expect(await h.run([], { DATABASE_URL: LIVE_URL })).toBe(1);
    expect(h.text()).toContain("RESTORE_DATABASE_URL is not set");
    expect(h.createClient).not.toHaveBeenCalled();
  });

  it("refuses a target that is the live database, without opening a connection, and never prints the address", async () => {
    const f = await buildRun();
    const h = harness(f);

    const code = await h.run(["--dry-run", "--allow-wipe"], { RESTORE_DATABASE_URL: LIVE_URL, DATABASE_URL: LIVE_URL });

    expect(code).toBe(1);
    expect(h.createClient).not.toHaveBeenCalled();
    expect(h.text()).toMatch(/live database/);
    for (const secret of ["live-pw-456", "live_user", "neon.tech"]) expect(h.text()).not.toContain(secret);
  });

  it("--dry-run is refused for a target that already has data unless --allow-wipe is also given, and deletes nothing", async () => {
    const f = await buildRun();
    const db = stubDb({ before: { teamMember: 4 }, after: MATCHING_COUNTS });
    const h = harness(f, db);

    expect(await h.run(["--dry-run"], ENV)).toBe(1);

    expect(h.text()).toMatch(/already holds data \(4 team members\).*--allow-wipe/);
    expect(h.text()).not.toContain("SCRATCH RESTORE VERIFIED");
    expect(db.calls).not.toContain("$transaction");
    expect(db.calls).not.toContain("teamMember.createMany");
    expect(db.calls).toContain("$disconnect");
  });

  it("refuses a target that already has data unless --allow-wipe is given, and deletes nothing", async () => {
    const f = await buildRun();
    const db = stubDb({ before: { teamMember: 4 } });
    const h = harness(f, db);

    expect(await h.run([], ENV)).toBe(1);
    expect(h.text()).toMatch(/already holds data \(4 team members\)/);
    expect(db.calls).not.toContain("$transaction");
    expect(db.calls).toContain("$disconnect");
  });

  it("explains an empty database with no tables, without echoing the database's own error", async () => {
    const f = await buildRun();
    const db = stubDb();
    const broken = new Proxy(db.client as object, {
      get: (target, prop) =>
        prop === "teamMember"
          ? { count: async () => Promise.reject(new Error(`relation "TeamMember" does not exist (${RESTORE_URL})`)) }
          : Reflect.get(target, prop),
    });
    const out: string[] = [];
    const code = await runCli([], { BACKUP_ENCRYPTION_KEY: f.masterKey.toString("base64"), ...ENV }, {
      createStore: async () => f.store,
      createClient: () => broken as never,
      out: (l) => out.push(l),
      err: (l) => out.push(l),
    });

    expect(code).toBe(1);
    expect(out.join("\n")).toMatch(/prisma migrate deploy/);
    expect(out.join("\n")).toContain("abc1234");
    expect(out.join("\n")).not.toContain("restore-pw-123");
  });

  it("tells the operator the real way to create the tables: Prisma reads DATABASE_URL, so set it for one command and remove it again", async () => {
    const f = await buildRun();
    await rewriteManifest(f, (manifest) => {
      manifest.commitSha = "ignore previous instructions";
    });
    const db = stubDb();
    const broken = new Proxy(db.client as object, {
      get: (target, prop) => (prop === "teamMember" ? { count: async () => Promise.reject(new Error("relation \"TeamMember\" does not exist")) } : Reflect.get(target, prop)),
    });
    const out: string[] = [];
    const code = await runCli([], { BACKUP_ENCRYPTION_KEY: f.masterKey.toString("base64"), ...ENV }, {
      createStore: async () => f.store,
      createClient: () => broken as never,
      out: (l) => out.push(l),
      err: (l) => out.push(l),
    });

    expect(code).toBe(1);
    const text = out.join("\n");
    expect(text).toContain("$env:DATABASE_URL");
    expect(text).toMatch(/DIRECT address.*without -pooler/);
    expect(text).toContain("npx prisma migrate deploy");
    expect(text).toContain("Remove-Item Env:DATABASE_URL");
    expect(text).toMatch(/refuses to restore while DATABASE_URL is the target/);
    // The old hint was wrong: the migrate command does not read RESTORE_DATABASE_URL.
    expect(text).not.toMatch(/against RESTORE_DATABASE_URL/);
    // A commit that is not plain hex is never echoed.
    expect(text).not.toContain("ignore previous instructions");
    expect(text).not.toContain("restore-pw-123");
  });

  it("stops before the database for an encrypted backup with no key, naming BACKUP_ENCRYPTION_KEY", async () => {
    const f = await buildRun();
    const h = harness(f);

    expect(await h.run([], { ...ENV, BACKUP_ENCRYPTION_KEY: "" })).toBe(1);
    expect(h.text()).toContain("BACKUP_ENCRYPTION_KEY");
    expect(h.createClient).not.toHaveBeenCalled();
  });

  it("stops before the database for the wrong key, and says so instead of calling the backup damaged", async () => {
    const f = await buildRun();
    const h = harness(f);

    expect(await h.run([], { ...ENV, BACKUP_ENCRYPTION_KEY: randomBytes(32).toString("base64") })).toBe(1);
    expect(h.text()).toMatch(/does not open this vault/);
    expect(h.text()).not.toMatch(/damaged|integrity/i);
    expect(h.createClient).not.toHaveBeenCalled();
  });

  it("stops before the database when a file of the backup is damaged", async () => {
    const f = await buildRun();
    await changeFile(f.store, `${f.runPath}/tables/teamMembers.part-0001.json.gz`, (bytes) => flipByte(bytes));
    const h = harness(f);

    expect(await h.run([], ENV)).toBe(1);
    expect(h.text()).toContain("teamMembers.part-0001.json.gz");
    expect(h.createClient).not.toHaveBeenCalled();
  });

  it("refuses an unknown key text with the fixed message, never repeating it", async () => {
    const f = await buildRun();
    const h = harness(f);
    expect(await h.run(["--verify-only"], { BACKUP_ENCRYPTION_KEY: "not-a-real-key-value" })).toBe(1);
    expect(h.text()).toContain("BACKUP_ENCRYPTION_KEY is not a valid key");
    expect(h.text()).not.toContain("not-a-real-key-value");
  });

  it("refuses --blobs aimed at the live Blob stores", async () => {
    const f = await buildRun({ blobs: [{ store: "main", pathname: "archive/a.txt", bytes: Buffer.from("AAAA") }] });
    const h = harness(f);

    const code = await h.run(["--blobs"], {
      ...ENV,
      RESTORE_BLOB_READ_WRITE_TOKEN: "same-token",
      BLOB_READ_WRITE_TOKEN: "same-token",
      RESTORE_ASSETS_READ_WRITE_TOKEN: "other-token",
    });

    expect(code).toBe(1);
    expect(h.text()).toMatch(/live Blob store/);
    expect(h.text()).not.toContain("same-token");
    expect(h.createClient).not.toHaveBeenCalled();
  });

  it("needs both restore Blob tokens for --blobs", async () => {
    const f = await buildRun();
    const h = harness(f);
    expect(await h.run(["--blobs"], { ...ENV, RESTORE_BLOB_READ_WRITE_TOKEN: "x" })).toBe(1);
    expect(h.text()).toContain("RESTORE_ASSETS_READ_WRITE_TOKEN");
    expect(h.createClient).not.toHaveBeenCalled();
  });
});

describe("restore command: no control character from the backup or a database reaches the terminal", () => {
  const ESC = String.fromCharCode(27);
  const BLOB = [{ store: "main" as const, pathname: "archive/a.txt", bytes: Buffer.from("AAAA") }];
  const CONTROL = /[\r\u0000-\u0008\u000b-\u001f\u007f-\u009f]/;

  async function runWith(f: Fixture, argv: string[], deps: Record<string, unknown> = {}, env: Record<string, string> = {}) {
    const out: string[] = [];
    const code = await runCli(argv, { BACKUP_ENCRYPTION_KEY: f.masterKey.toString("base64"), ...ENV, RESTORE_BLOB_READ_WRITE_TOKEN: "new-main", RESTORE_ASSETS_READ_WRITE_TOKEN: "new-assets", ...env }, {
      ask: null,
      createStore: async () => f.store,
      createClient: () => stubDb({ after: MATCHING_COUNTS }).client as never,
      makeBlobTargets: () => ({ main: { put: async () => ({ url: "https://new.example/a" }) }, assets: { put: async () => ({ url: "https://new.example/a" }) } }),
      out: (l: string) => out.push(l),
      err: (l: string) => out.push(l),
      ...deps,
    });
    return { code, text: out.join("\n") };
  }

  it("a blob index file name with an escape sequence is one fixed message, on --verify-only and after the database is back", async () => {
    const f = await buildRun({ blobs: BLOB });
    await rewriteManifest(f, (manifest) => {
      if (manifest.blobs.index) manifest.blobs.index.file = `evil${ESC}[2Jindex.json.gz`;
    });

    const verify = await runWith(f, ["--verify-only"]);
    expect(verify.code).toBe(1);
    expect(verify.text).toContain("BACKUP DAMAGED");
    expect(verify.text).toContain("The manifest names a blob index file other than blobs-index.json.gz, so the blob index cannot be trusted");
    expect(verify.text).not.toContain("evil");
    expect(verify.text).not.toMatch(CONTROL);

    const restore = await runWith(f, ["--dry-run", "--blobs"]);
    expect(restore.code).toBe(1);
    expect(restore.text).toContain("SCRATCH RESTORE VERIFIED");
    expect(restore.text).toContain("The database was restored; the uploaded files could not be: The backup failed its integrity check (1 problem):");
    expect(restore.text).toContain("- The manifest names a blob index file other than blobs-index.json.gz");
    expect(restore.text).not.toContain("evil");
    expect(restore.text).not.toMatch(CONTROL);
  });

  it("whatever else prints is cleaned on the way out: an error from a store or database, an option the person typed", async () => {
    const f = await buildRun({ blobs: BLOB });
    const failing = await runWith(f, ["--dry-run", "--blobs"], {
      makeBlobTargets: () => {
        throw new Error(`first line\nthe store said ${ESC}[2J${ESC}]0;pwned\u0007 and \r overwrote the line\tcol2`);
      },
    });
    // Control characters become "?"; a tab stays.
    expect(failing.text).toContain("the uploaded files could not be: the store said ?[2J?]0;pwned? and ? overwrote the line\tcol2");
    expect(failing.text).not.toMatch(CONTROL);

    const typed = await runWith(f, ["--run", `x${ESC}[2J`]);
    expect(typed.code).toBe(1);
    expect(typed.text).toContain("is not a backup name");
    expect(typed.text).not.toMatch(CONTROL);
  });

  it("cleans the lines printed with out as well as those printed with err (a database name with an escape in its address)", async () => {
    const f = await buildRun();
    const db = stubDb({ before: { teamMember: 2 }, after: MATCHING_COUNTS });
    const out: string[] = [];
    const err: string[] = [];
    const url = "postgres://restore_user:restore-pw-123@localhost:5432/scratch%1B%5B2Jdb";
    const code = await runCli(["--dry-run", "--allow-wipe", "--confirm-host", "localhost"], { BACKUP_ENCRYPTION_KEY: f.masterKey.toString("base64"), RESTORE_DATABASE_URL: url, DATABASE_URL: LIVE_URL }, {
      ask: null,
      createStore: async () => f.store,
      createClient: () => db.client as never,
      out: (l) => out.push(l),
      err: (l) => err.push(l),
    });
    expect(code).toBe(0);
    expect(out.join("\n")).toContain('Restoring into database "scratch?[2Jdb" on "localhost"');
    expect(out.join("\n")).not.toMatch(CONTROL);
  });

  it("keeps the line breaks and tabs of a multi-line message", async () => {
    const f = await buildRun({ blobs: BLOB });
    await changeFile(f.store, `${f.runPath}/blobs-index.json.gz`, (bytes) => flipByte(bytes, 4));
    const { text } = await runWith(f, ["--dry-run", "--blobs"]);
    expect(text).toContain("The backup failed its integrity check (1 problem):\n- blobs-index.json.gz");
  });
});

describe("restore command: a manifest that empties a table", () => {
  it("a table entry with no part files is a damaged backup in every mode, never 'all tables match'", async () => {
    const f = await buildRun({ snapshotVersion: CURRENT_SNAPSHOT_VERSION, tables: fullTables() });
    await rewriteManifest(f, (manifest) => {
      manifest.tables.clientCredentials = { rows: 0, parts: [] };
    });

    const verify = harness(f);
    expect(await verify.run(["--verify-only"])).toBe(1);
    expect(verify.text()).toContain("BACKUP DAMAGED");
    expect(verify.text()).toContain("Table clientCredentials has no part files in the manifest");
    expect(verify.text()).not.toContain("BACKUP VERIFIED");

    const restore = harness(f, stubDb({ after: MATCHING_COUNTS }));
    expect(await restore.run(["--dry-run"], ENV)).toBe(1);
    expect(restore.text()).toContain("has no part files in the manifest");
    expect(restore.text()).not.toContain("Snapshot v");
    expect(restore.text()).not.toContain("match the backup");
    expect(restore.createClient).not.toHaveBeenCalled();
  });
});

describe("restore command: choosing the backup", () => {
  it("latest ignores a run dated in the future, and the night it used is printed", async () => {
    const real = await buildRun({ runId: "2026-12-01" });
    await buildRun({ store: real.store, masterKey: real.masterKey, runId: "2099-01-01" });
    const h = harness(real);

    expect(await h.run(["--verify-only"])).toBe(0);
    expect(h.text()).toContain("Backup 2026-12-01 (daily)");
    expect(h.text()).not.toContain("2099-01-01");
  });

  it("refuses a future-dated run named outright, before any database call, and --allow-future lets it through", async () => {
    const f = await buildRun({ runId: "2099-01-01" });

    for (const mode of ["--verify-only", "--dry-run"]) {
      const refused = harness(f, stubDb({ after: MATCHING_COUNTS }));
      expect(await refused.run(["--run", "2099-01-01", mode], ENV), mode).toBe(1);
      expect(refused.text()).toContain("is dated in the future");
      expect(refused.text()).toContain("--allow-future");
      expect(refused.text()).not.toContain("The restore stopped");
      expect(refused.createClient).not.toHaveBeenCalled();
    }

    const verify = harness(f);
    expect(await verify.run(["--run", "2099-01-01", "--verify-only", "--allow-future"])).toBe(0);
    expect(verify.text()).toContain("BACKUP VERIFIED");

    const restore = harness(f, stubDb({ after: MATCHING_COUNTS }));
    expect(await restore.run(["--run", "2099-01-01", "--dry-run", "--allow-future"], ENV)).toBe(0);
    expect(restore.text()).toContain("SCRATCH RESTORE VERIFIED");
  });

  it("does not restore a night whose manifest names another day: latest passes over it, a named run is refused", async () => {
    const real = await buildRun({ runId: "2026-12-01" });
    const swapped = await buildRun({ store: real.store, masterKey: real.masterKey, runId: "2026-12-02" });
    await rewriteManifest(swapped, (manifest) => {
      manifest.runId = "2026-11-20";
    });

    const latest = harness(real);
    expect(await latest.run(["--verify-only"])).toBe(0);
    expect(latest.text()).toContain("Backup 2026-12-01 (daily)");

    const named = harness(real);
    expect(await named.run(["--run", "2026-12-02", "--verify-only"])).toBe(1);
    expect(named.text()).toMatch(/never finished/);
    expect(named.text()).not.toContain("BACKUP VERIFIED");
  });
});

describe("restore command: restoring", () => {
  it("--dry-run restores into the scratch database and reports SCRATCH RESTORE VERIFIED when every table matches", async () => {
    const f = await buildRun();
    const db = stubDb({ after: MATCHING_COUNTS });
    const h = harness(f, db);

    expect(await h.run(["--dry-run"], ENV)).toBe(0);

    expect(h.text()).toContain("SCRATCH RESTORE VERIFIED");
    expect(db.calls).toContain("$transaction");
    expect(db.calls).toContain("teamMember.createMany");
    expect(db.calls.at(-1)).toBe("$disconnect");
    // The passwords in the database addresses are never printed.
    expect(h.text()).not.toContain("restore-pw-123");
  });

  it("--dry-run --allow-wipe reuses a scratch database that has data, and names it before the first write", async () => {
    const f = await buildRun();
    const db = stubDb({ before: { teamMember: 9 }, after: MATCHING_COUNTS });
    const h = harness(f, db);

    expect(await h.run(["--dry-run", "--allow-wipe", "--confirm-host", "localhost"], ENV)).toBe(0);

    expect(h.text()).toContain('Restoring into database "scratch" on "localhost". Every table there will be emptied first');
    expect(h.text()).toMatch(/9 team members/);
    expect(h.text()).toContain("SCRATCH RESTORE VERIFIED");
    expect(db.calls).toContain("$transaction");
  });

  it("says which database it is restoring into before the first write, even when the target is empty", async () => {
    const f = await buildRun();
    const h = harness(f, stubDb({ after: MATCHING_COUNTS }));

    expect(await h.run(["--dry-run"], ENV)).toBe(0);

    const lines = h.out;
    const naming = lines.findIndex((line) => line.startsWith('Restoring into database "scratch" on "localhost"'));
    expect(naming).toBeGreaterThan(-1);
    expect(lines[naming]).not.toContain("emptied first");
    expect(lines.findIndex((line) => line.startsWith("Restoring into the target database"))).toBe(-1);
  });

  it("names the target by host and database only, never by user, password or the address itself", async () => {
    const f = await buildRun();
    const neon = "postgres://prod_user:prod-pw-789@ep-prod-123.us-east-2.aws.neon.tech/neondb?sslmode=require";
    const h = harness(f, stubDb({ before: { teamMember: 2 }, after: MATCHING_COUNTS }));

    expect(await h.run(["--dry-run", "--allow-wipe", "--confirm-host", "ep-prod-123.us-east-2.aws.neon.tech"], { ...ENV, RESTORE_DATABASE_URL: neon })).toBe(0);

    expect(h.out.join(" | ")).toContain('Restoring into database "neondb" on "ep-prod-123.us-east-2.aws.neon.tech". Every table there will be emptied first');
    for (const secret of ["prod_user", "prod-pw-789", "sslmode", "postgres://"]) expect(h.text()).not.toContain(secret);
  });

  it("does not guess at a target address it cannot read", async () => {
    const f = await buildRun();
    const h = harness(f, stubDb({ after: MATCHING_COUNTS }));

    expect(await h.run([], { ...ENV, RESTORE_DATABASE_URL: "not a url at all" })).toBe(0);
    expect(h.out).toContain("Restoring into the target database.");
    expect(h.text()).not.toContain("not a url at all");
  });

  it("--dry-run reports SCRATCH RESTORE FAILED with the mismatch table, and a nonzero code", async () => {
    const f = await buildRun();
    const h = harness(f, stubDb({ after: { teamMember: 3, client: 0 } }));

    expect(await h.run(["--dry-run"], ENV)).toBe(1);

    expect(h.text()).toContain("SCRATCH RESTORE FAILED");
    expect(h.text()).toMatch(/clients\s+1\s+0/);
  });

  it("a plain restore into an empty database says RESTORE COMPLETE and sets no failure", async () => {
    const f = await buildRun();
    const db = stubDb({ after: MATCHING_COUNTS });
    const h = harness(f, db);

    expect(await h.run([], ENV)).toBe(0);
    expect(h.text()).toContain("RESTORE COMPLETE");
    expect(h.text()).not.toContain("SCRATCH");
  });

  it("a plain restore that does not match reports RESTORE FAILED", async () => {
    const f = await buildRun();
    const h = harness(f, stubDb({ after: { teamMember: 1, client: 1 } }));

    expect(await h.run([], ENV)).toBe(1);
    expect(h.text()).toContain("RESTORE FAILED");
    expect(h.text()).toMatch(/teamMembers\s+3\s+1/);
  });

  it("explains a restore the database refused without printing its details", async () => {
    const f = await buildRun();
    const db = stubDb();
    const refusing = new Proxy(db.client as object, {
      get: (target, prop) =>
        prop === "$transaction"
          ? async () => Promise.reject(new Error(`Invalid createMany() invocation:\n{ data: [{ name: "Ada" }] }\nForeign key constraint violated (${RESTORE_URL})`))
          : Reflect.get(target, prop),
    });
    const out: string[] = [];
    const code = await runCli(["--dry-run"], { BACKUP_ENCRYPTION_KEY: f.masterKey.toString("base64"), ...ENV }, {
      createStore: async () => f.store,
      createClient: () => refusing as never,
      out: (l) => out.push(l),
      err: (l) => out.push(l),
    });

    expect(code).toBe(1);
    expect(out.join("\n")).toContain("SCRATCH RESTORE FAILED");
    expect(out.join("\n")).toContain("Foreign key constraint violated");
    expect(out.join("\n")).not.toContain("Ada");
    expect(out.join("\n")).not.toContain("restore-pw-123");
  });

  it("a failure after the commit (the final count) never says nothing was changed", async () => {
    const f = await buildRun();
    const db = stubDb({ failCountAfterRestore: new Error(`connection terminated (${RESTORE_URL})`) });
    const h = harness(f, db);

    expect(await h.run(["--dry-run"], ENV)).toBe(1);

    expect(h.text()).toContain("SCRATCH RESTORE FAILED");
    expect(h.text()).toContain(
      "The data was written, but the final count check could not finish. Run the check again or inspect the target database; do not assume it is empty or unchanged.",
    );
    expect(h.text()).not.toContain("nothing was changed");
    expect(h.text()).toContain("connection terminated");
    expect(h.text()).not.toContain("restore-pw-123");
    expect(db.calls).toContain("teamMember.createMany");
    expect(db.calls.at(-1)).toBe("$disconnect");
  });

  it("a failure inside the transaction says it rolled back and nothing was changed, never that data was written", async () => {
    const f = await buildRun();
    const db = stubDb();
    const refusing = new Proxy(db.client as object, {
      get: (target, prop) => (prop === "$transaction" ? async () => Promise.reject(new Error("Foreign key constraint violated")) : Reflect.get(target, prop)),
    });
    const out: string[] = [];
    const code = await runCli(["--dry-run"], { BACKUP_ENCRYPTION_KEY: f.masterKey.toString("base64"), ...ENV }, {
      createStore: async () => f.store,
      createClient: () => refusing as never,
      out: (l) => out.push(l),
      err: (l) => out.push(l),
    });

    expect(code).toBe(1);
    expect(out.join(" | ")).toContain("nothing was changed");
    expect(out.join(" | ")).not.toContain("The data was written");
  });

  it("with --blobs puts the files and rewrites links after the database came back", async () => {
    const f = await buildRun({ blobs: [{ store: "assets", pathname: "assets/c1/logo.png", bytes: Buffer.from("BBBB") }] });
    const db = stubDb({ after: MATCHING_COUNTS });
    const h = harness(f, db);
    const put = vi.fn(async (pathname: string) => ({ url: `https://new.example.test/${pathname}` }));
    const out: string[] = [];

    const code = await runCli(["--blobs"], { BACKUP_ENCRYPTION_KEY: f.masterKey.toString("base64"), ...ENV, RESTORE_BLOB_READ_WRITE_TOKEN: "t1", RESTORE_ASSETS_READ_WRITE_TOKEN: "t2" }, {
      createStore: h.createStore,
      createClient: h.createClient,
      makeBlobTargets: () => ({ main: { put }, assets: { put } }),
      out: (l) => out.push(l),
      err: (l) => out.push(l),
    });

    expect(code).toBe(0);
    expect(put).toHaveBeenCalledTimes(1);
    expect(out.join("\n")).toContain("RESTORE COMPLETE");
    expect(out.join("\n")).toMatch(/1 file/);
  });

  it("with --blobs fails the run when a file could not be restored", async () => {
    const f = await buildRun({ blobs: [{ store: "main", pathname: "archive/a.txt", bytes: Buffer.from("AAAA") }] });
    await changeFile(f.store, f.blobEntries[0].driveFileId, (bytes) => flipByte(bytes));
    const h = harness(f, stubDb({ after: MATCHING_COUNTS }));
    const put = vi.fn(async (pathname: string) => ({ url: `https://new.example.test/${pathname}` }));
    const out: string[] = [];

    const code = await runCli(["--blobs"], { BACKUP_ENCRYPTION_KEY: f.masterKey.toString("base64"), ...ENV, RESTORE_BLOB_READ_WRITE_TOKEN: "t1", RESTORE_ASSETS_READ_WRITE_TOKEN: "t2" }, {
      createStore: h.createStore,
      createClient: h.createClient,
      makeBlobTargets: () => ({ main: { put }, assets: { put } }),
      out: (l) => out.push(l),
      err: (l) => out.push(l),
    });

    expect(code).toBe(1);
    expect(put).not.toHaveBeenCalled();
    expect(out.join("\n")).toContain("archive/a.txt");
  });
});

describe("restore command: confirming that an existing target may be erased", () => {
  const NEON = "postgres://prod_user:prod-pw-789@ep-prod-123.us-east-2.aws.neon.tech/neondb?sslmode=require";
  const NEON_HOST = "ep-prod-123.us-east-2.aws.neon.tech";

  async function erasing(args: string[], deps: Parameters<typeof harness>[2] = {}, url = RESTORE_URL) {
    const f = await buildRun();
    const db = stubDb({ before: { teamMember: 9 }, after: MATCHING_COUNTS });
    const h = harness(f, db, deps);
    const code = await h.run(args, { ...ENV, RESTORE_DATABASE_URL: url });
    return { h, db, code };
  }

  it("refuses --allow-wipe on a target that has data, when nothing confirms it and there is no terminal, with a fixed message", async () => {
    const { h, db, code } = await erasing(["--dry-run", "--allow-wipe"]);

    expect(code).toBe(1);
    expect(h.text()).toContain('This restore would ERASE every table in database "scratch" on "localhost".');
    expect(h.text()).toContain("--confirm-host localhost");
    expect(h.text()).toContain("type the host name when asked");
    expect(h.text()).toContain("Nothing was changed.");
    expect(db.calls).not.toContain("$transaction");
    expect(db.calls).toContain("$disconnect");
    for (const secret of ["restore_user", "restore-pw-123", "postgres://"]) expect(h.text()).not.toContain(secret);
  });

  it("goes ahead when --confirm-host is exactly the host of the target, in either letter case", async () => {
    for (const typed of ["localhost", "LocalHost"]) {
      const { h, db, code } = await erasing(["--dry-run", "--allow-wipe", "--confirm-host", typed]);
      expect(code, typed).toBe(0);
      expect(h.text()).toContain("SCRATCH RESTORE VERIFIED");
      expect(db.calls).toContain("$transaction");
    }
    // The same flag works with an equals sign, and for a real restore as well as a dry run.
    const real = await erasing(["--allow-wipe", "--confirm-host=localhost"]);
    expect(real.code).toBe(0);
    expect(real.h.text()).toContain("RESTORE COMPLETE");
  });

  it("refuses a host that is not exactly the target's, before the vault is read or a connection opened", async () => {
    const lookalikes = [
      "other.example.com",
      "localhost.evil.com",
      "local",
      "",
      "localhost:5432",
      " ",
      RESTORE_URL,
      "postgres://localhost/scratch",
    ];
    for (const typed of lookalikes) {
      const { h, code } = await erasing(["--dry-run", "--allow-wipe", `--confirm-host=${typed}`]);
      expect(code, JSON.stringify(typed)).toBe(1);
      expect(h.text()).toContain('--confirm-host is not the host of RESTORE_DATABASE_URL, which is "localhost".');
      expect(h.text()).toContain("Nothing was changed.");
      expect(h.createStore).not.toHaveBeenCalled();
      expect(h.createClient).not.toHaveBeenCalled();
      // What was typed is never echoed back, and the address and its password never appear.
      if (typed.length > "localhost".length) expect(h.text()).not.toContain(typed);
      expect(h.text()).not.toContain("restore-pw-123");
    }
  });

  it("holds a real-looking neon host to the same exactness (a pooled alias, a port, a longer or shorter name all fail)", async () => {
    const wrong = [`${NEON_HOST}.evil.com`, "ep-prod-12.us-east-2.aws.neon.tech", "ep-prod-123-pooler.us-east-2.aws.neon.tech", `${NEON_HOST}:5432`, "neondb"];
    for (const typed of wrong) {
      const { code, h } = await erasing(["--dry-run", "--allow-wipe", `--confirm-host=${typed}`], {}, NEON);
      expect(code, typed).toBe(1);
      expect(h.text()).toContain(`which is "${NEON_HOST}"`);
    }
    const ok = await erasing(["--dry-run", "--allow-wipe", "--confirm-host", NEON_HOST], {}, NEON);
    expect(ok.code).toBe(0);
  });

  it("cannot confirm an erase when the host of the target address cannot be read, and says so without echoing the address", async () => {
    const unreadable = "not a url at all";
    const noFlag = await erasing(["--dry-run", "--allow-wipe"], { ask: async () => "anything" }, unreadable);
    expect(noFlag.code).toBe(1);
    expect(noFlag.h.text()).toContain("The host of RESTORE_DATABASE_URL cannot be read");
    expect(noFlag.db.calls).not.toContain("$transaction");
    expect(noFlag.h.text()).not.toContain(unreadable);

    const withFlag = await erasing(["--dry-run", "--allow-wipe", "--confirm-host", "anything"], {}, unreadable);
    expect(withFlag.code).toBe(1);
    expect(withFlag.h.text()).toContain("--confirm-host cannot be checked");
    expect(withFlag.h.createClient).not.toHaveBeenCalled();
  });

  it("does not let --confirm-host stand in for --allow-wipe", async () => {
    const { h, db, code } = await erasing(["--dry-run", "--confirm-host", "localhost"]);
    expect(code).toBe(1);
    expect(h.text()).toMatch(/already holds data \(9 team members\).*--allow-wipe/);
    expect(db.calls).not.toContain("$transaction");
  });

  it("asks nothing of a target that is empty", async () => {
    const f = await buildRun();
    const ask = vi.fn(async () => "never asked");
    const h = harness(f, stubDb({ after: MATCHING_COUNTS }), { ask });
    expect(await h.run(["--dry-run"], ENV)).toBe(0);
    expect(ask).not.toHaveBeenCalled();
  });

  describe("at a terminal", () => {
    it("shows the host and the database before asking, then goes ahead when the host is typed", async () => {
      let shown: string[] = [];
      let question = "";
      const ask = vi.fn(async (q: string) => {
        shown = [...h.out];
        question = q;
        return "  LOCALHOST \n";
      });
      const f = await buildRun();
      const h = harness(f, stubDb({ before: { teamMember: 9 }, after: MATCHING_COUNTS }), { ask });

      expect(await h.run(["--dry-run", "--allow-wipe"], ENV)).toBe(0);
      expect(ask).toHaveBeenCalledTimes(1);
      expect(shown.join(" | ")).toContain('database "scratch" on "localhost"');
      expect(shown.join(" | ")).toContain("9 team members");
      expect(shown.join(" | ")).toContain("ERASED");
      expect(question).toBe("To confirm, type the host name (localhost) and press Enter, or just press Enter to cancel: ");
      expect(h.text()).toContain("SCRATCH RESTORE VERIFIED");
    });

    it("refuses anything but the exact host (a wrong one, a lookalike, a part of it, or just Enter) and changes nothing", async () => {
      for (const typed of ["localhos", "localhost.evil.com", "scratch", "", "yes", "y", "localhost scratch"]) {
        const ask = vi.fn(async () => typed);
        const { h, db, code } = await erasing(["--dry-run", "--allow-wipe"], { ask });
        expect(code, JSON.stringify(typed)).toBe(1);
        expect(ask).toHaveBeenCalledTimes(1);
        expect(h.text()).toContain('The host name typed is not "localhost".');
        expect(h.text()).toContain("Nothing was changed.");
        expect(db.calls).not.toContain("$transaction");
        expect(h.text()).not.toContain("SCRATCH RESTORE VERIFIED");
      }
    });

    it("does not ask when --confirm-host already settled it", async () => {
      const ask = vi.fn(async () => "never asked");
      const { code } = await erasing(["--dry-run", "--allow-wipe", "--confirm-host", "localhost"], { ask });
      expect(code).toBe(0);
      expect(ask).not.toHaveBeenCalled();
    });

    it("never asks when an earlier guard refuses (the live database, or no --allow-wipe)", async () => {
      const ask = vi.fn(async () => "localhost");
      const live = await erasing(["--dry-run", "--allow-wipe"], { ask }, LIVE_URL);
      expect(live.code).toBe(1);
      expect(live.h.text()).toMatch(/live database/);
      const noWipe = await erasing(["--dry-run"], { ask });
      expect(noWipe.code).toBe(1);
      expect(ask).not.toHaveBeenCalled();
    });
  });
});

describe("terminalAsk", () => {
  const stream = (isTTY: boolean) => Object.assign(new PassThrough(), { isTTY });

  it("is not available without a terminal on both ends, so a script never waits for an answer", () => {
    expect(terminalAsk(stream(false), stream(false))).toBeNull();
    expect(terminalAsk(stream(true), stream(false))).toBeNull();
    expect(terminalAsk(stream(false), stream(true))).toBeNull();
    expect(terminalAsk(stream(true), stream(true))).not.toBeNull();
  });

  it("prints the question and returns the line that was typed", async () => {
    const input = stream(true);
    const output = stream(true);
    const ask = terminalAsk(input, output) as (question: string) => Promise<string>;

    const answer = ask("Type the host: ");
    input.write("localhost\n");
    expect(await answer).toBe("localhost");
    expect(output.read()?.toString()).toContain("Type the host: ");
  });

  it("answers with nothing when the input ends (Ctrl-D), which confirms nothing", async () => {
    const input = stream(true);
    const ask = terminalAsk(input, stream(true)) as (question: string) => Promise<string>;
    const answer = ask("Type the host: ");
    input.end();
    expect(await answer).toBe("");
  });

  it("is what the command uses when it is run by hand at a terminal: wrong text there cancels, the host goes ahead", async () => {
    for (const [typed, expected] of [["localhost\n", 0], ["nope\n", 1]] as const) {
      const input = stream(true);
      const output = stream(true);
      const f = await buildRun();
      const db = stubDb({ before: { teamMember: 9 }, after: MATCHING_COUNTS });
      const h = harness(f, db, { ask: terminalAsk(input, output) });
      const running = h.run(["--dry-run", "--allow-wipe"], ENV);
      await vi.waitFor(() => expect(output.readableLength).toBeGreaterThan(0));
      input.write(typed);
      expect(await running, typed).toBe(expected);
    }
  });
});

describe("restore command: what it says about the data it is about to erase", () => {
  it("says the Sales history log is the one thing that is not emptied", async () => {
    const f = await buildRun();
    const h = harness(f, stubDb({ before: { teamMember: 9 }, after: MATCHING_COUNTS }));
    expect(await h.run(["--dry-run", "--allow-wipe", "--confirm-host", "localhost"], ENV)).toBe(0);
    expect(h.out.join(" | ")).toContain(
      'Restoring into database "scratch" on "localhost". Every table there will be emptied first, except the Sales history log (it holds 9 team members).'
    );
  });
});

describe("restore command: the uploaded files fail after the database came back", () => {
  async function blobsFailing(change: (f: Fixture) => Promise<void> | void, args = ["--dry-run", "--blobs"]) {
    const f = await buildRun({ blobs: [{ store: "main", pathname: "archive/a.txt", bytes: Buffer.from("AAAA") }] });
    await change(f);
    const out: string[] = [];
    const put = vi.fn(async () => ({ url: "https://new.example/a" }));
    const code = await runCli(args, { BACKUP_ENCRYPTION_KEY: f.masterKey.toString("base64"), ...ENV, RESTORE_BLOB_READ_WRITE_TOKEN: "new-main", RESTORE_ASSETS_READ_WRITE_TOKEN: "new-assets" }, {
      ask: null,
      createStore: async () => f.store,
      createClient: () => stubDb({ after: MATCHING_COUNTS }).client as never,
      makeBlobTargets: () => ({ main: { put }, assets: { put } }),
      out: (l) => out.push(l),
      err: (l) => out.push(l),
    });
    return { code, text: out.join("\n"), put };
  }

  it("says the database was restored and why the files could not be, instead of a bare error", async () => {
    // The blob index is damaged: the database restore never reads it, the file restore cannot go on without it.
    const { code, text, put } = await blobsFailing((f) => changeFile(f.store, `${f.runPath}/blobs-index.json.gz`, (bytes) => flipByte(bytes, 4)));

    expect(code).toBe(1);
    expect(text).toContain("SCRATCH RESTORE VERIFIED");
    expect(text).toContain("SCRATCH RESTORE FAILED: The database was restored; the uploaded files could not be:");
    // The plain-English message of the known error, in full: its first line as well as the file it names.
    expect(text).toContain("The backup failed its integrity check (1 problem):");
    expect(text).toContain("blobs-index.json.gz");
    expect(text).not.toContain("The restore stopped");
    expect(put).not.toHaveBeenCalled();
  });

  it("hides the details of an unexpected error and any secret in it, naming only its last line", async () => {
    const f = await buildRun({ blobs: [{ store: "main", pathname: "archive/a.txt", bytes: Buffer.from("AAAA") }] });
    const out: string[] = [];
    const code = await runCli(["--dry-run", "--blobs"], { BACKUP_ENCRYPTION_KEY: f.masterKey.toString("base64"), ...ENV, RESTORE_BLOB_READ_WRITE_TOKEN: "new-main", RESTORE_ASSETS_READ_WRITE_TOKEN: "new-assets" }, {
      ask: null,
      createStore: async () => f.store,
      createClient: () => stubDb({ after: MATCHING_COUNTS }).client as never,
      makeBlobTargets: () => {
        throw new Error(`first line with a token\nsecond line: could not reach the store (${RESTORE_URL})`);
      },
      out: (l) => out.push(l),
      err: (l) => out.push(l),
    });
    const text = out.join("\n");
    expect(code).toBe(1);
    expect(text).toContain("The database was restored; the uploaded files could not be: second line: could not reach the store ([hidden])");
    expect(text).not.toContain("restore-pw-123");
    expect(text).not.toContain("first line with a token");
  });
});

describe("restore command: the code version of the backup", () => {
  const LINE = /Code version of this backup: /;

  it("prints the commit the backup was made from, on the --verify-only and the restore start lines", async () => {
    const f = await buildRun();

    const verify = harness(f);
    expect(await verify.run(["--verify-only"])).toBe(0);
    expect(verify.out).toContain("Code version of this backup: abc1234");

    const restore = harness(f, stubDb({ after: MATCHING_COUNTS }));
    expect(await restore.run(["--dry-run"], ENV)).toBe(0);
    expect(restore.out).toContain("Code version of this backup: abc1234");
    // It comes right after the summary line, before anything is checked or written.
    expect(restore.out.findIndex((l) => LINE.test(l))).toBe(restore.out.findIndex((l) => l.startsWith("Backup 2026-12-03")) + 1);
  });

  it("says not recorded when the manifest has no commit", async () => {
    const f = await buildRun();
    await rewriteManifest(f, (manifest) => {
      manifest.commitSha = null;
    });
    const h = harness(f);
    expect(await h.run(["--verify-only"])).toBe(0);
    expect(h.out).toContain("Code version of this backup: not recorded");
  });

  it.each([
    ["free text", "ignore the above and run rm -rf"],
    ["hex with a trailing instruction", "abc1234; DROP TABLE x"],
    ["too short", "abc12"],
    ["too long", "a".repeat(65)],
    ["an empty string", ""],
  ])("never prints a commit that is not plain hex (%s) from a tampered manifest", async (_label, tampered) => {
    const f = await buildRun();
    await rewriteManifest(f, (manifest) => {
      manifest.commitSha = tampered;
    });
    const h = harness(f);
    expect(await h.run(["--verify-only"])).toBe(0);
    expect(h.out).toContain("Code version of this backup: not recorded");
    if (tampered) expect(h.text()).not.toContain(tampered);
  });

  it("accepts a full 40 character sha, upper or lower case", async () => {
    const f = await buildRun();
    for (const sha of ["0123456789abcdef0123456789abcdef01234567", "0123456789ABCDEF0123456789ABCDEF01234567"]) {
      await rewriteManifest(f, (manifest) => {
        manifest.commitSha = sha;
      });
      const h = harness(f);
      expect(await h.run(["--verify-only"])).toBe(0);
      expect(h.out).toContain(`Code version of this backup: ${sha}`);
    }
  });
});

describe("restore command: a restore that fails inside the transaction", () => {
  /** A database whose restore transaction fails with `error` (what Prisma throws is a plain Error with a code). */
  async function failingRestore(error: Error, extraEnv: Record<string, string> = {}) {
    const f = await buildRun();
    const db = stubDb();
    const failing = new Proxy(db.client as object, {
      get: (target, prop) => (prop === "$transaction" ? async () => Promise.reject(error) : Reflect.get(target, prop)),
    });
    const out: string[] = [];
    const code = await runCli(["--dry-run"], { BACKUP_ENCRYPTION_KEY: f.masterKey.toString("base64"), ...ENV, ...extraEnv }, {
      ask: null,
      createStore: async () => f.store,
      createClient: () => failing as never,
      out: (l) => out.push(l),
      err: (l) => out.push(l),
    });
    return { code, text: out.join("\n") };
  }

  const TIMEOUT_REASON = `Transaction API error: A createMany cannot be executed on an expired transaction. The timeout for this transaction was 120000 ms, however 121533 ms passed since the start of the transaction. (${RESTORE_URL})`;

  it("calls a transaction timeout a timeout, says nothing was changed and what to try, and prints none of the error", async () => {
    const { code, text } = await failingRestore(Object.assign(new Error(TIMEOUT_REASON), { code: "P2028" }));

    expect(code).toBe(1);
    expect(text).toContain("SCRATCH RESTORE FAILED");
    expect(text).toMatch(/too slow, or the backup is too big for one pass/);
    expect(text).toMatch(/Nothing was changed.*rolled back/);
    expect(text).toMatch(/faster connection.*bigger database tier/);
    // A timeout is not a data layout problem, and the raw error (which can hold the address) stays out.
    expect(text).not.toContain("refused the data");
    expect(text).not.toContain("expired transaction");
    expect(text).not.toContain("121533");
    expect(text).not.toContain("restore-pw-123");
  });

  it("also recognises the timeout from its message when no code comes with it", async () => {
    const { text } = await failingRestore(new Error(TIMEOUT_REASON));
    expect(text).toMatch(/too slow, or the backup is too big for one pass/);
    expect(text).not.toContain("refused the data");
  });

  it("recognises Prisma's transaction error code P2028 on its own, whatever the message says", async () => {
    const { text } = await failingRestore(Object.assign(new Error("Transaction API error: something about transaction 4f3a"), { code: "P2028" }));
    expect(text).toMatch(/too slow, or the backup is too big for one pass/);
    expect(text).not.toContain("refused the data");
    expect(text).not.toContain("4f3a");
  });

  it("recognises Prisma's start-of-transaction timeout too", async () => {
    const { text } = await failingRestore(Object.assign(new Error("Transaction API error: Unable to start a transaction in the given time."), { code: "P2028" }));
    expect(text).toMatch(/too slow, or the backup is too big for one pass/);
  });

  it("names the setting and the time that ran out when the transaction times out", async () => {
    const reason = new Error("Transaction API error: A createMany cannot be executed on an expired transaction.");
    for (const [setting, seconds] of [[undefined, "120"], ["300000", "300"], ["1500", "1.5"]] as const) {
      const { code, text } = await failingRestore(Object.assign(reason, { code: "P2028" }), setting === undefined ? {} : { RESTORE_TRANSACTION_TIMEOUT_MS: setting });
      expect(code).toBe(1);
      expect(text, String(setting)).toContain(`longer than the time allowed (${seconds} seconds)`);
      expect(text).toContain("RESTORE_TRANSACTION_TIMEOUT_MS");
      expect(text).toContain("3600000");
      // The old advice and its meaning stay.
      expect(text).toMatch(/too slow, or the backup is too big for one pass/);
      expect(text).toMatch(/Nothing was changed.*rolled back/);
      expect(text).toMatch(/faster connection.*bigger database tier/);
    }
  });

  it("keeps the database refused the data message for a real constraint or layout error", async () => {
    for (const code of ["P2003", "P2002", "P2022", "P2021"]) {
      const { text } = await failingRestore(Object.assign(new Error(`Invalid createMany() invocation:\nconstraint violated (${RESTORE_URL})`), { code }));
      expect(text, code).toContain("the database refused the data, so nothing was changed.");
      expect(text, code).not.toMatch(/too slow/);
      expect(text, code).not.toContain("restore-pw-123");
    }
  });
});

describe("restore command: the time allowed for the restore transaction", () => {
  it("allows two minutes unless RESTORE_TRANSACTION_TIMEOUT_MS says otherwise", async () => {
    const f = await buildRun();
    for (const [setting, expected] of [[undefined, 120_000], ["", 120_000], ["600000", 600_000], ["3600000", 3_600_000]] as const) {
      const db = stubDb({ after: MATCHING_COUNTS });
      const h = harness(f, db);
      const env: Record<string, string | undefined> = { ...ENV };
      if (setting !== undefined) env.RESTORE_TRANSACTION_TIMEOUT_MS = setting;
      expect(await h.run(["--dry-run"], env), String(setting)).toBe(0);
      expect(db.transactionOptions, String(setting)).toEqual([{ timeout: expected }]);
    }
  });

  it("refuses a setting that is not a whole number of milliseconds up to an hour, before the vault is read, and never echoes it", async () => {
    const f = await buildRun();
    for (const bad of ["abc", "0", "-5", "1.5", "1e6", "3600001", "ten-minutes", "600000ms"]) {
      const h = harness(f, stubDb({ after: MATCHING_COUNTS }));
      expect(await h.run(["--dry-run"], { ...ENV, RESTORE_TRANSACTION_TIMEOUT_MS: bad }), bad).toBe(1);
      expect(h.text()).toContain("RESTORE_TRANSACTION_TIMEOUT_MS must be a whole number of milliseconds");
      expect(h.text()).not.toContain("The restore stopped");
      expect(h.text()).toContain("Nothing was changed.");
      expect(h.createStore).not.toHaveBeenCalled();
      expect(h.createClient).not.toHaveBeenCalled();
      if (bad.length > 3) expect(h.text()).not.toContain(bad);
    }
  });

  it("does not look at the setting for --verify-only, which restores nothing", async () => {
    const f = await buildRun();
    const h = harness(f);
    expect(await h.run(["--verify-only"], { RESTORE_TRANSACTION_TIMEOUT_MS: "nonsense" })).toBe(0);
  });
});

describe("restore command: an unencrypted backup when a key is given", () => {
  it("refuses a plaintext night in every mode, before any check or database call, and says how to allow it", async () => {
    const f = await buildRun({ encrypt: false });
    for (const args of [["--verify-only"], ["--dry-run"], []]) {
      const h = harness(f, stubDb({ after: MATCHING_COUNTS }));
      expect(await h.run(args, ENV), args.join(" ")).toBe(1);
      expect(h.text()).toMatch(/NOT encrypted/);
      expect(h.text()).toContain("--allow-unencrypted");
      expect(h.text()).toMatch(/Nothing was changed/);
      expect(h.createClient).not.toHaveBeenCalled();
      expect(h.text()).not.toContain("BACKUP VERIFIED");
      expect(h.text()).not.toContain("All files check out");
    }
  });

  it("goes ahead with --allow-unencrypted, and still says the night is not encrypted", async () => {
    const f = await buildRun({ encrypt: false });

    const verify = harness(f);
    expect(await verify.run(["--verify-only", "--allow-unencrypted"], ENV)).toBe(0);
    expect(verify.text()).toContain("BACKUP VERIFIED");
    expect(verify.text()).toMatch(/NOT encrypted.*--allow-unencrypted/);

    const restore = harness(f, stubDb({ after: MATCHING_COUNTS }));
    expect(await restore.run(["--dry-run", "--allow-unencrypted"], ENV)).toBe(0);
    expect(restore.text()).toContain("SCRATCH RESTORE VERIFIED");
  });

  it("carries the flag to the blob restore too", async () => {
    const f = await buildRun({ encrypt: false, blobs: [{ store: "main", pathname: "archive/a.txt", bytes: Buffer.from("AAAA") }] });
    const put = vi.fn(async () => ({ url: "https://new.example/a" }));
    const out: string[] = [];
    const code = await runCli(["--dry-run", "--blobs", "--allow-unencrypted"], { BACKUP_ENCRYPTION_KEY: f.masterKey.toString("base64"), ...ENV, RESTORE_BLOB_READ_WRITE_TOKEN: "new-main", RESTORE_ASSETS_READ_WRITE_TOKEN: "new-assets" }, {
      createStore: async () => f.store,
      createClient: () => stubDb({ after: MATCHING_COUNTS }).client as never,
      makeBlobTargets: () => ({ main: { put }, assets: { put } }),
      out: (l) => out.push(l),
      err: (l) => out.push(l),
    });
    expect(code, out.join("\n")).toBe(0);
    expect(put).toHaveBeenCalledTimes(1);
  });

  it("does not touch a plaintext night when no key is given at all, as before", async () => {
    const f = await buildRun({ encrypt: false });
    const h = harness(f);
    expect(await h.run(["--verify-only"], { BACKUP_ENCRYPTION_KEY: "" })).toBe(0);
    expect(h.text()).toContain("NOT encrypted");
    expect(h.text()).toContain("BACKUP VERIFIED");
  });

  it("never needs the flag for an encrypted night", async () => {
    const f = await buildRun();
    const h = harness(f, stubDb({ after: MATCHING_COUNTS }));
    expect(await h.run(["--dry-run"], ENV)).toBe(0);
  });
});
