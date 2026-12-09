import { randomBytes } from "node:crypto";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { RestoreCountError } from "@/lib/restore-snapshot";

import { buildRun, changeFile, flipByte, type Fixture } from "../lib/drive/restore-fixtures";

// The admin actions of the Backups page (src/app/(app)/ops/backups/actions.ts). Everything that
// reaches outside is replaced: the permission check, Next's `after`, the Google store, the
// practice database client and the database restore. Prisma is replaced with something that
// records every touch, so "never touches the database" is a thing the tests can see.

const m = vi.hoisted(() => ({
  requireAdmin: vi.fn(),
  after: vi.fn(),
  advanceBackup: vi.fn(),
  createGoogleDriveStore: vi.fn(),
  createScratchClient: vi.fn(),
  restoreSnapshot: vi.fn(),
  prismaTouched: vi.fn(),
  prismaClientBuilt: vi.fn(),
  liveClient: vi.fn(),
}));

vi.mock("@/lib/permissions", () => {
  class PermissionError extends Error {
    status: number;
    constructor(status: number, message: string) {
      super(message);
      this.name = "PermissionError";
      this.status = status;
    }
  }
  return { requireAdmin: (...args: unknown[]) => m.requireAdmin(...args), PermissionError };
});
vi.mock("next/server", async (importOriginal) => ({ ...(await importOriginal<typeof import("next/server")>()), after: m.after }));
vi.mock("@/lib/drive/advance", () => ({ advanceBackup: m.advanceBackup }));
vi.mock("@/lib/drive/google-store", () => ({ createGoogleDriveStore: m.createGoogleDriveStore }));
vi.mock("@/lib/drive/scratch-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/drive/scratch-client")>()),
  createScratchClient: m.createScratchClient,
}));
vi.mock("@/lib/restore-snapshot", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/restore-snapshot")>()),
  restoreSnapshot: m.restoreSnapshot,
}));
vi.mock("@/lib/prisma", () => ({
  prisma: new Proxy(
    {},
    {
      get(_target, property) {
        m.prismaTouched(String(property));
        // The only thing the practice restore may ask of the live database is a read (m.liveClient, per test).
        const live = m.liveClient() as Record<string, unknown> | null;
        if (live && typeof property === "string" && property in live) return live[property];
        throw new Error("The database was touched");
      },
    }
  ),
}));
vi.mock("@neondatabase/serverless", () => ({ neonConfig: {} }));
vi.mock("@prisma/adapter-neon", () => ({
  PrismaNeon: class {
    kind = "neon";
    constructor(public options: unknown) {}
  },
}));
vi.mock("@prisma/adapter-pg", () => ({
  PrismaPg: class {
    kind = "pg";
    constructor(public options: unknown) {}
  },
}));
vi.mock("ws", () => ({ default: class {} }));
vi.mock("@/generated/prisma/client", () => ({
  PrismaClient: class {
    constructor(public options: unknown) {
      m.prismaClientBuilt(options);
    }
  },
}));

const actions = await import("@/app/(app)/ops/backups/actions");
const { PermissionError } = await import("@/lib/permissions");
const { redactProblems } = await import("@/lib/drive/backup-admin");
const { scratchRefusal } = await import("@/lib/drive/scratch-guard");

// Everything below that looks like a secret is invented for these tests.
const MASTER = randomBytes(32);
const MASTER_B64 = MASTER.toString("base64");
const KEY_BODY = "FAKEPRIVATEKEYMATERIALABCDEFGHIJKLMNOP";
const FAKE_SA = JSON.stringify({
  client_email: "vp-backup@fake-project.iam.gserviceaccount.com",
  private_key: `-----BEGIN PRIVATE KEY-----\n${KEY_BODY}\n-----END PRIVATE KEY-----\n`,
});
const SCRATCH_URL = "postgresql://scratch_user:SCRATCHPASSWORD123@ep-scratch-abc.us-east-2.aws.neon.tech/scratchdb";
const LIVE_URL = "postgresql://live_user:LIVEPASSWORD456@ep-live-xyz.us-east-2.aws.neon.tech/livedb";
const SECRETS = [MASTER_B64, KEY_BODY, "PRIVATE KEY", "SCRATCHPASSWORD123", "LIVEPASSWORD456", SCRATCH_URL, LIVE_URL];
const DASHES = new RegExp(`[${String.fromCharCode(0x2013, 0x2014)}]`);
// The two sentences the page shows when the restore tool refuses a night it was not told to trust. Pinned here as plain text.
const UNLOCKED_NIGHT = "This backup was written before the lock key was set, so it is not locked. Pick a newer night for the practice restore.";
const FUTURE_NIGHT = "That backup folder is dated in the future. Pick another night.";

const ENV_NAMES = [
  "GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON",
  "GOOGLE_DRIVE_BACKUP_FOLDER_ID",
  "BACKUP_ENCRYPTION_KEY",
  "BACKUP_SCRATCH_DATABASE_URL",
  "DATABASE_URL",
  "NEXT_PUBLIC_APP_URL",
  "CRON_SECRET",
];
const saved: Record<string, string | undefined> = {};

function setEnv(values: Record<string, string | undefined>): void {
  for (const [name, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}

/** Drive set up, the key set, a practice database that is not the live one. */
function fullEnv(over: Record<string, string | undefined> = {}): void {
  setEnv({
    GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON: FAKE_SA,
    GOOGLE_DRIVE_BACKUP_FOLDER_ID: "folder-main-123",
    BACKUP_ENCRYPTION_KEY: MASTER_B64,
    BACKUP_SCRATCH_DATABASE_URL: SCRATCH_URL,
    DATABASE_URL: LIVE_URL,
    ...over,
  });
}

/** Asserts the value holds no secret, and no dash. Returns it so it reads inline. */
function clean<T>(value: T): T {
  const text = JSON.stringify(value);
  for (const secret of SECRETS) expect(text).not.toContain(secret);
  expect(text).not.toMatch(DASHES);
  return value;
}

let fixture: Fixture;
// A world with a practice connection and a live connection. Whether they reach the same database is
// `probe.aliased`: the live fake sees the nonce the practice fake wrote only when it is true, whatever
// the addresses say.
const probe = { aliased: false, liveHasTable: false, tableCreated: false, nonces: new Set<unknown>(), order: [] as string[] };
const sqlOf = (strings: TemplateStringsArray) => strings.join("?");
const prisma = { $disconnect: vi.fn(), $executeRawUnsafe: vi.fn(), $executeRaw: vi.fn(), $queryRaw: vi.fn() };
const live = { $queryRaw: vi.fn() };

function resetProbeWorld(): void {
  Object.assign(probe, { aliased: false, liveHasTable: false, tableCreated: false });
  probe.nonces.clear();
  probe.order.length = 0;
  prisma.$disconnect.mockReset().mockImplementation(async () => {
    probe.order.push("disconnect");
  });
  prisma.$executeRawUnsafe.mockReset().mockImplementation(async (sql: string) => {
    if (sql.startsWith("DROP")) {
      // Dropping the table takes its rows with it.
      probe.order.push("drop");
      probe.tableCreated = false;
      probe.nonces.clear();
      return 0;
    }
    probe.order.push("create");
    probe.tableCreated = true;
    return 0;
  });
  prisma.$queryRaw.mockReset().mockImplementation(async (_strings: TemplateStringsArray, ...values: unknown[]) => {
    // The practice side looking for its own nonce again.
    probe.order.push("confirm");
    return probe.nonces.has(values[0]) ? [{ found: 1 }] : [];
  });
  prisma.$executeRaw.mockReset().mockImplementation(async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const sql = sqlOf(strings);
    if (sql.startsWith("INSERT")) {
      probe.order.push("insert");
      probe.nonces.add(values[0]);
    } else if (sql.startsWith("DELETE")) {
      probe.order.push("delete");
      probe.nonces.delete(values[0]);
    }
    return 1;
  });
  live.$queryRaw.mockReset().mockImplementation(async (strings: TemplateStringsArray, ...values: unknown[]) => {
    if (sqlOf(strings).includes("to_regclass")) {
      probe.order.push("regclass");
      return [{ name: (probe.aliased && probe.tableCreated) || probe.liveHasTable ? "_backup_scratch_probe" : null }];
    }
    probe.order.push("find");
    return probe.aliased && probe.nonces.has(values[0]) ? [{ found: 1 }] : [];
  });
  m.liveClient.mockReturnValue(live);
  m.restoreSnapshot.mockImplementation(async () => {
    probe.order.push("restore");
    return { restored: {}, mismatches: [], warnings: [] };
  });
}
let warn: ReturnType<typeof vi.spyOn>;

beforeEach(async () => {
  for (const name of ENV_NAMES) saved[name] = process.env[name];
  for (const name of ENV_NAMES) delete process.env[name];
  for (const fn of Object.values(m)) fn.mockReset();
  m.requireAdmin.mockResolvedValue({ userId: "admin-1", isAdmin: true });
  fixture = await buildRun({ runId: "2026-12-03", masterKey: MASTER });
  m.createGoogleDriveStore.mockImplementation(() => fixture.store);
  resetProbeWorld();
  m.createScratchClient.mockResolvedValue(prisma);
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  for (const name of ENV_NAMES) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
  warn.mockRestore();
});

/** Nothing outside the permission check was used. */
function expectNothingElseHappened(): void {
  expect(m.createGoogleDriveStore).not.toHaveBeenCalled();
  expect(m.createScratchClient).not.toHaveBeenCalled();
  expect(m.restoreSnapshot).not.toHaveBeenCalled();
  expect(m.advanceBackup).not.toHaveBeenCalled();
  expect(m.after).not.toHaveBeenCalled();
  expect(m.prismaTouched).not.toHaveBeenCalled();
  expect(m.prismaClientBuilt).not.toHaveBeenCalled();
}

async function corruptAPart(): Promise<string> {
  const file = fixture.manifest.tables.teamMembers.parts[0].file;
  await changeFile(fixture.store, `${fixture.runPath}/tables/${file}`, (bytes) => flipByte(bytes, 5));
  return file;
}

describe("every action needs an admin", () => {
  const calls: [string, () => Promise<unknown>][] = [
    ["runBackupNowAction", () => actions.runBackupNowAction()],
    ["verifyBackupAction", () => actions.verifyBackupAction("2026-12-03")],
    ["scratchRestoreAction", () => actions.scratchRestoreAction("2026-12-03")],
  ];

  it.each(calls)("%s rejects a non-admin and touches nothing else", async (_name, call) => {
    fullEnv();
    m.requireAdmin.mockRejectedValue(new PermissionError(403, "This action is for admins only."));
    await expect(call()).rejects.toBeInstanceOf(PermissionError);
    expect(m.requireAdmin).toHaveBeenCalledTimes(1);
    expectNothingElseHappened();
  });

  it.each(calls)("%s rejects a signed-out caller and touches nothing else", async (_name, call) => {
    fullEnv();
    m.requireAdmin.mockRejectedValue(new PermissionError(401, "You need to be signed in."));
    await expect(call()).rejects.toBeInstanceOf(PermissionError);
    expectNothingElseHappened();
  });

  it.each(calls)("%s checks the admin before it does anything", async (_name, call) => {
    fullEnv();
    const order: string[] = [];
    m.requireAdmin.mockImplementation(async () => {
      order.push("requireAdmin");
      return { userId: "admin-1", isAdmin: true };
    });
    m.createGoogleDriveStore.mockImplementation(() => {
      order.push("store");
      return fixture.store;
    });
    m.after.mockImplementation(() => order.push("after"));
    await call();
    expect(order[0]).toBe("requireAdmin");
  });
});

describe("runBackupNowAction", () => {
  it("says no, with a fixed sentence, when Drive is not set up", async () => {
    const result = clean(await actions.runBackupNowAction());
    expect(result).toEqual({ ok: false, message: expect.stringContaining("GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON") });
    expectNothingElseHappened();
  });

  it("says no when only one of the two settings is set", async () => {
    setEnv({ GOOGLE_DRIVE_BACKUP_FOLDER_ID: "folder-main-123" });
    const result = clean(await actions.runBackupNowAction());
    expect(result.ok).toBe(false);
    expect(m.after).not.toHaveBeenCalled();
    expect(m.advanceBackup).not.toHaveBeenCalled();
  });

  it("says no, without repeating the setting, when the settings are wrong", async () => {
    fullEnv({ GOOGLE_DRIVE_BACKUP_FOLDER_ID: "https://drive.google.com/drive/folders/abc" });
    const result = clean(await actions.runBackupNowAction());
    expect(result.ok).toBe(false);
    expect(result.message).not.toContain("drive.google.com");
    expect(m.after).not.toHaveBeenCalled();
  });

  it("answers at once and schedules the backup through after()", async () => {
    fullEnv();
    const result = clean(await actions.runBackupNowAction());
    expect(result).toEqual({ ok: true, message: expect.any(String) });
    expect(m.after).toHaveBeenCalledTimes(1);
    expect(m.advanceBackup).not.toHaveBeenCalled();

    const callback = m.after.mock.calls[0][0] as () => Promise<void>;
    m.advanceBackup.mockResolvedValue({ runId: "2026-12-03", status: "complete" });
    await callback();
    expect(m.advanceBackup).toHaveBeenCalledTimes(1);
    expect(m.advanceBackup).toHaveBeenCalledWith({ chain: 0, verify: false });
  });

  it("swallows a failing backup inside after() and logs only the kind of error", async () => {
    fullEnv();
    await actions.runBackupNowAction();
    const callback = m.after.mock.calls[0][0] as () => Promise<void>;
    class DriveBlewUp extends Error {}
    m.advanceBackup.mockRejectedValue(Object.assign(new DriveBlewUp(`failed at https://x/upload?upload_id=SECRETUPLOADID with key ${MASTER_B64}`), { name: "DriveBlewUp" }));
    await expect(callback()).resolves.toBeUndefined();
    const logged = JSON.stringify(warn.mock.calls);
    expect(logged).toContain("DriveBlewUp");
    expect(logged).not.toContain("SECRETUPLOADID");
    expect(logged).not.toContain(MASTER_B64);
  });
});

describe("runBackupNowAction keeps a long backup going", () => {
  const CRON = "test-cron-secret-value-12345";
  const ORIGIN = "https://app.example.com";
  const fetchMock = vi.fn();

  beforeEach(() => {
    fullEnv();
    setEnv({ NEXT_PUBLIC_APP_URL: ORIGIN, CRON_SECRET: CRON });
    fetchMock.mockReset().mockResolvedValue(new Response("{}"));
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** Presses the button and runs what it handed to after(), with this answer from the first backup slice. */
  async function press(answer: unknown): Promise<unknown> {
    m.advanceBackup.mockResolvedValue(answer);
    await actions.runBackupNowAction();
    expect(m.after).toHaveBeenCalledTimes(1);
    return await (m.after.mock.calls[0][0] as () => Promise<void>)();
  }

  const unfinished = { runId: "2026-12-03", status: "in-progress", uploaded: 3, remaining: 40, tidyDeferred: false, mirror: null };

  it("runs the first slice itself, then calls the cron route for the next link with the bearer secret", async () => {
    await press(unfinished);
    expect(m.advanceBackup).toHaveBeenCalledWith({ chain: 0, verify: false });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`${ORIGIN}/api/cron/backup-to-drive?chain=1&run=2026-12-03`);
    expect(new Headers(init.headers).get("authorization")).toBe(`Bearer ${CRON}`);
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("asks for a tidy-up link when the slice put the tidy-up off", async () => {
    await press({ ...unfinished, status: "complete", remaining: 0, tidyDeferred: true });
    expect(fetchMock.mock.calls[0][0]).toBe(`${ORIGIN}/api/cron/backup-to-drive?chain=1&run=2026-12-03&tidy=1`);
  });

  it("asks for another link while the second vault is still being filled", async () => {
    await press({ ...unfinished, status: "complete", remaining: 0, mirror: { status: "in-progress", copied: 2, remaining: 9 } });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not call anything when the backup is finished", async () => {
    await press({ ...unfinished, status: "complete", remaining: 0 });
    await Promise.resolve();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not call anything when another backup holds the lease or Drive is not set up", async () => {
    await press({ skipped: "tick-in-progress" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does nothing more, quietly, when NEXT_PUBLIC_APP_URL is missing (the cron carries on)", async () => {
    setEnv({ NEXT_PUBLIC_APP_URL: undefined });
    await expect(press(unfinished)).resolves.toBeUndefined();
    expect(m.advanceBackup).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does nothing more, quietly, when CRON_SECRET is missing", async () => {
    setEnv({ CRON_SECRET: undefined });
    await expect(press(unfinished)).resolves.toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("never throws out of after(), and never logs or returns the secret, when the call or the backup fails", async () => {
    fetchMock.mockRejectedValue(new Error(`connect failed with ${CRON}`));
    await expect(press(unfinished)).resolves.toBeUndefined();

    m.after.mockClear();
    m.advanceBackup.mockRejectedValue(new Error(`failed with ${CRON} and ${MASTER_B64}`));
    await actions.runBackupNowAction();
    await expect((m.after.mock.calls[0][0] as () => Promise<void>)()).resolves.toBeUndefined();

    const logged = JSON.stringify(warn.mock.calls);
    expect(logged).not.toContain(CRON);
    expect(logged).not.toContain(MASTER_B64);
    expect(JSON.stringify(await actions.runBackupNowAction())).not.toContain(CRON);
  });
});

describe("verifyBackupAction", () => {
  it("reports an intact run as ok and checked with the key", async () => {
    fullEnv();
    const result = clean(await actions.verifyBackupAction("2026-12-03"));
    expect(result).toEqual({ ok: true, keyChecked: true, problems: [] });
    expect(m.prismaTouched).not.toHaveBeenCalled();
    expect(m.prismaClientBuilt).not.toHaveBeenCalled();
    expect(m.createScratchClient).not.toHaveBeenCalled();
  });

  it("returns the problem list of a corrupted run, naming the file, and never touches the database", async () => {
    fullEnv();
    const file = await corruptAPart();
    const result = clean(await actions.verifyBackupAction("2026-12-03"));
    expect(result.ok).toBe(false);
    expect(result.problems.length).toBeGreaterThan(0);
    expect(result.problems.join(" ")).toContain(file);
    expect(m.prismaTouched).not.toHaveBeenCalled();
    expect(m.prismaClientBuilt).not.toHaveBeenCalled();
    expect(m.createScratchClient).not.toHaveBeenCalled();
    expect(m.restoreSnapshot).not.toHaveBeenCalled();
  });

  it("checks a monthly copy by its month", async () => {
    fullEnv();
    await buildRun({ store: fixture.store, runId: "2026-11-01", folder: "monthly", masterKey: MASTER });
    expect(clean(await actions.verifyBackupAction("2026-11"))).toEqual({ ok: true, keyChecked: true, problems: [] });
  });

  it("checks by size and checksum only, and says so, when the key is not set", async () => {
    fullEnv({ BACKUP_ENCRYPTION_KEY: undefined });
    const result = clean(await actions.verifyBackupAction("2026-12-03"));
    expect(result).toEqual({ ok: true, keyChecked: false, problems: [] });
  });

  it.each([["" as unknown], ["latest"], ["2026-13-01"], ["2026-02-30"], ["../../etc"], ["2026-12-03 "], ["2026-12-03/../2026-12-02"], [5], [null], [undefined], [{ toString: () => "2026-12-03" }]])(
    "refuses the run id %j without reading Drive",
    async (bad) => {
      fullEnv();
      const result = clean(await actions.verifyBackupAction(bad as string));
      expect(result.ok).toBe(false);
      expect(result.keyChecked).toBe(false);
      expect(result.problems).toHaveLength(1);
      expect(m.createGoogleDriveStore).not.toHaveBeenCalled();
    }
  );

  it("says Drive is not set up, in a fixed sentence, without reading anything", async () => {
    const result = clean(await actions.verifyBackupAction("2026-12-03"));
    expect(result.ok).toBe(false);
    expect(result.problems).toHaveLength(1);
    expect(m.createGoogleDriveStore).not.toHaveBeenCalled();
  });

  it("says the key is wrong, without showing either key", async () => {
    fullEnv({ BACKUP_ENCRYPTION_KEY: randomBytes(32).toString("base64") });
    const result = clean(await actions.verifyBackupAction("2026-12-03"));
    expect(result.ok).toBe(false);
    expect(result.problems.join(" ")).toContain("BACKUP_ENCRYPTION_KEY");
  });

  it("says the key is unusable, without showing it", async () => {
    const bad = "not-a-key-but-quite-a-long-piece-of-text-indeed";
    fullEnv({ BACKUP_ENCRYPTION_KEY: bad });
    const result = await actions.verifyBackupAction("2026-12-03");
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain(bad);
  });

  it("says a backup folder dated in the future is dated in the future, in a fixed sentence with no name in it", async () => {
    fullEnv();
    await buildRun({ store: fixture.store, runId: "2099-01-01", masterKey: MASTER });
    await buildRun({ store: fixture.store, runId: "2099-02-01", folder: "monthly", masterKey: MASTER });
    for (const ref of ["2099-01-01", "2099-02"]) {
      const result = clean(await actions.verifyBackupAction(ref));
      expect(result).toEqual({ ok: false, keyChecked: false, problems: [FUTURE_NIGHT] });
      expect(JSON.stringify(result)).not.toContain("2099");
      expect(JSON.stringify(result)).not.toContain("--allow");
    }
    expect(m.prismaTouched).not.toHaveBeenCalled();
    expect(m.createScratchClient).not.toHaveBeenCalled();
  });

  it("still checks a night written before the key was set (the check is about damage; only the practice restore refuses it)", async () => {
    fullEnv();
    await buildRun({ store: fixture.store, runId: "2026-12-02", encrypt: false });
    expect(clean(await actions.verifyBackupAction("2026-12-02"))).toEqual({ ok: true, keyChecked: true, problems: [] });
    expect(m.prismaTouched).not.toHaveBeenCalled();
  });

  it("says there is no such backup in a fixed sentence", async () => {
    fullEnv();
    const result = clean(await actions.verifyBackupAction("2020-01-01"));
    expect(result.ok).toBe(false);
    expect(result.problems).toHaveLength(1);
  });

  it("says Drive could not be read, with none of the error, when Drive fails", async () => {
    fullEnv();
    fixture.store.failNth("list", 1, new Error("Drive broke at https://www.googleapis.com/upload/drive/v3/files?upload_id=SECRETUPLOADID1234567890"));
    const result = clean(await actions.verifyBackupAction("2026-12-03"));
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain("SECRETUPLOADID");
    expect(JSON.stringify(result)).not.toContain("googleapis");
  });

  it.each([["a/b.pdf"], ["clients/acme/logo.png"], ["My Logo (1).png"], ["(SECRET) report v2.pdf"], ["x y/z.doc"]])(
    "does not show the pathname %j of a damaged pool file",
    async (pathname) => {
      fullEnv();
      const blobbed = await buildRun({ runId: "2026-12-04", masterKey: MASTER, blobs: [{ store: "main", pathname, bytes: Buffer.from("file contents here") }] });
      m.createGoogleDriveStore.mockImplementation(() => blobbed.store);
      const poolName = blobbed.blobEntries[0].driveFileName;
      await changeFile(blobbed.store, `blobs/main/${poolName}`, (bytes) => flipByte(bytes, 2));

      const result = clean(await actions.verifyBackupAction("2026-12-04"));
      expect(result.ok).toBe(false);
      expect(result.problems.some((problem) => problem.startsWith("A stored file"))).toBe(true);
      const text = JSON.stringify(result);
      // The pathname, the pool file name and the pool label prefix are never in the answer, whatever the pathname is.
      for (const part of [pathname, pathname.replaceAll("/", "__"), poolName, "blobs/"]) expect(text).not.toContain(part);
      // Pieces of this particular pathname (only those it really has) are not in the answer either.
      for (const part of ["b.pdf", "logo", "SECRET", "report", "acme", "z.doc"]) {
        if (pathname.includes(part)) expect(text).not.toContain(part);
      }
    }
  );

  it("strips URLs, tokens and keys from a problem sentence that quotes Drive's own error", async () => {
    fullEnv();
    // The first download is the manifest; the second is a table part, which verifyRun turns into a problem sentence.
    fixture.store.failNth(
      "download",
      2,
      new Error(`Request to https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=SECRETUPLOADID1234567890 failed, token ya29.SECRETACCESSTOKENSECRETACCESSTOKEN, key ${MASTER_B64}`)
    );
    const result = clean(await actions.verifyBackupAction("2026-12-03"));
    expect(result.ok).toBe(false);
    expect(result.problems.length).toBeGreaterThan(0);
    const text = JSON.stringify(result);
    for (const leak of ["SECRETUPLOADID", "googleapis", "SECRETACCESSTOKEN", "https://"]) expect(text).not.toContain(leak);
  });
});

describe("scratchRestoreAction refuses", () => {
  const refused = async (runId = "2026-12-03") => {
    const result = clean(await actions.scratchRestoreAction(runId));
    expect(result).toEqual({ ok: false, mismatches: [], message: expect.any(String) });
    expect(result.message.length).toBeGreaterThan(10);
    // No Drive read, no database connection, nothing restored.
    expect(m.createGoogleDriveStore).not.toHaveBeenCalled();
    expect(m.createScratchClient).not.toHaveBeenCalled();
    expect(m.restoreSnapshot).not.toHaveBeenCalled();
    expect(m.prismaClientBuilt).not.toHaveBeenCalled();
    expect(m.prismaTouched).not.toHaveBeenCalled();
    return result;
  };

  it("when the practice database is not set", async () => {
    fullEnv({ BACKUP_SCRATCH_DATABASE_URL: undefined });
    expect((await refused()).message).toContain("BACKUP_SCRATCH_DATABASE_URL");
  });

  it("when it is only whitespace", async () => {
    fullEnv({ BACKUP_SCRATCH_DATABASE_URL: "  \n" });
    await refused();
  });

  it("when it is the live database", async () => {
    fullEnv({ BACKUP_SCRATCH_DATABASE_URL: LIVE_URL });
    await refused();
  });

  it("when it is the live database with a different password", async () => {
    fullEnv({ BACKUP_SCRATCH_DATABASE_URL: "postgresql://other_user:ANOTHERPASSWORD999@ep-live-xyz.us-east-2.aws.neon.tech/livedb?sslmode=require" });
    const result = await refused();
    expect(JSON.stringify(result)).not.toContain("ANOTHERPASSWORD999");
  });

  it("when it is the live database through the pooler address", async () => {
    fullEnv({ BACKUP_SCRATCH_DATABASE_URL: "postgresql://live_user:LIVEPASSWORD456@ep-live-xyz-pooler.us-east-2.aws.neon.tech/livedb" });
    await refused();
  });

  it("when it is the live database with the host written in capital letters", async () => {
    fullEnv({ BACKUP_SCRATCH_DATABASE_URL: "postgresql://live_user:LIVEPASSWORD456@EP-LIVE-XYZ.US-EAST-2.AWS.NEON.TECH/livedb" });
    await refused();
  });

  it("when the live database address is not set, so nothing can be told apart", async () => {
    fullEnv({ DATABASE_URL: undefined });
    expect((await refused()).message).toContain("DATABASE_URL is not set");
  });

  it("when either address is not an address", async () => {
    fullEnv({ BACKUP_SCRATCH_DATABASE_URL: "this is not a url, password hunter2" });
    const result = await refused();
    expect(JSON.stringify(result)).not.toContain("hunter2");
  });

  it.each([[""], ["latest"], ["2026-13-01"], ["../x"], [7 as unknown as string], [null as unknown as string]])("a bad run id %j", async (bad) => {
    fullEnv();
    await refused(bad);
  });
});

describe("scratchRestoreAction restores", () => {
  it("into the practice database only after the backup checks out, and lets go of the connection", async () => {
    fullEnv();
    const result = clean(await actions.scratchRestoreAction("2026-12-03"));
    expect(result).toEqual({ ok: true, mismatches: [], message: expect.any(String) });
    expect(m.createScratchClient).toHaveBeenCalledTimes(1);
    expect(m.createScratchClient).toHaveBeenCalledWith(SCRATCH_URL);
    expect(m.restoreSnapshot).toHaveBeenCalledTimes(1);
    const [client, snapshot] = m.restoreSnapshot.mock.calls[0];
    expect(client).toBe(prisma);
    expect(Object.keys(snapshot.counts).sort()).toEqual(["clients", "teamMembers"]);
    expect(prisma.$disconnect).toHaveBeenCalledTimes(1);
    // The one thing it asked of the live database was a read.
    expect(new Set(m.prismaTouched.mock.calls.map(([property]) => property))).toEqual(new Set(["$queryRaw"]));
  });

  it("accepts the live host under a different database name (a separate database on the same server)", async () => {
    const sameHostOtherDatabase = "postgresql://scratch_user:SCRATCHPASSWORD123@ep-live-xyz.us-east-2.aws.neon.tech/scratchdb";
    fullEnv({ BACKUP_SCRATCH_DATABASE_URL: sameHostOtherDatabase });
    const result = clean(await actions.scratchRestoreAction("2026-12-03"));
    expect(result.ok).toBe(true);
    expect(m.createScratchClient).toHaveBeenCalledWith(sameHostOtherDatabase);
  });

  it("returns the tables that did not come back with the right number of rows", async () => {
    fullEnv();
    m.restoreSnapshot.mockResolvedValue({ restored: {}, mismatches: [["clients", 1, 0]], warnings: [] });
    const result = clean(await actions.scratchRestoreAction("2026-12-03"));
    expect(result).toEqual({ ok: false, mismatches: [["clients", 1, 0]], message: expect.any(String) });
    expect(prisma.$disconnect).toHaveBeenCalledTimes(1);
  });

  it("does not restore a damaged backup, and builds no database client", async () => {
    fullEnv();
    await corruptAPart();
    const result = clean(await actions.scratchRestoreAction("2026-12-03"));
    expect(result).toEqual({ ok: false, mismatches: [], message: expect.any(String) });
    expect(m.createScratchClient).not.toHaveBeenCalled();
    expect(m.restoreSnapshot).not.toHaveBeenCalled();
  });

  it("does not restore a locked backup without the key", async () => {
    fullEnv({ BACKUP_ENCRYPTION_KEY: undefined });
    const result = clean(await actions.scratchRestoreAction("2026-12-03"));
    expect(result.ok).toBe(false);
    expect(m.createScratchClient).not.toHaveBeenCalled();
  });

  it("answers with a fixed sentence, and lets go of the connection, when the database refuses", async () => {
    fullEnv();
    m.restoreSnapshot.mockRejectedValue(new Error(`insert failed for ${SCRATCH_URL} with password SCRATCHPASSWORD123`));
    const result = clean(await actions.scratchRestoreAction("2026-12-03"));
    expect(result).toEqual({ ok: false, mismatches: [], message: expect.any(String) });
    expect(prisma.$disconnect).toHaveBeenCalledTimes(1);
  });

  it("says the data may have been written when only the final count failed", async () => {
    fullEnv();
    m.restoreSnapshot.mockRejectedValue(new RestoreCountError(new Error(`secret ${SCRATCH_URL}`)));
    const result = clean(await actions.scratchRestoreAction("2026-12-03"));
    expect(result.ok).toBe(false);
    expect(result.message).toContain("count");
    expect(prisma.$disconnect).toHaveBeenCalledTimes(1);
  });

  it("answers with a fixed sentence when the connection cannot be made", async () => {
    fullEnv();
    m.createScratchClient.mockRejectedValue(new Error(`cannot connect to ${SCRATCH_URL}`));
    const result = clean(await actions.scratchRestoreAction("2026-12-03"));
    expect(result).toEqual({ ok: false, mismatches: [], message: expect.any(String) });
    expect(m.restoreSnapshot).not.toHaveBeenCalled();
  });

  it("does not fail the answer when letting go of the connection fails", async () => {
    fullEnv();
    prisma.$disconnect.mockRejectedValue(new Error(`bye ${SCRATCH_URL}`));
    const result = clean(await actions.scratchRestoreAction("2026-12-03"));
    expect(result.ok).toBe(true);
  });
});

describe("scratchRestoreAction does not accept a night it was not told to trust", () => {
  // The page never asks the restore tool to take a plaintext night when a key is set, or a night dated in the
  // future: someone who can write to the vault could plant either to pass as a real backup. So both are refused
  // with a fixed sentence. These tests would fail if the page started to pass either allowance.
  const refusedWith = (result: Awaited<ReturnType<typeof actions.scratchRestoreAction>>, sentence: string) => {
    expect(clean(result)).toEqual({ ok: false, mismatches: [], message: sentence });
    const text = JSON.stringify(result);
    // No name, no command line flag, no text from the restore tool itself.
    for (const leak of ["2099", "2026-12-02", "--allow", "NOT encrypted", "unexpected", "planted"]) expect(text).not.toContain(leak);
    expect(m.createScratchClient).not.toHaveBeenCalled();
    expect(m.restoreSnapshot).not.toHaveBeenCalled();
    expect(m.prismaClientBuilt).not.toHaveBeenCalled();
    expect(m.prismaTouched).not.toHaveBeenCalled();
  };

  it("refuses a night written before the lock key was set, with its own sentence", async () => {
    fullEnv();
    await buildRun({ store: fixture.store, runId: "2026-12-02", encrypt: false });
    refusedWith(await actions.scratchRestoreAction("2026-12-02"), UNLOCKED_NIGHT);
  });

  it("refuses a monthly copy written before the lock key was set, with the same sentence", async () => {
    fullEnv();
    await buildRun({ store: fixture.store, runId: "2026-11-01", folder: "monthly", encrypt: false });
    refusedWith(await actions.scratchRestoreAction("2026-11"), UNLOCKED_NIGHT);
  });

  it("refuses a night dated in the future, with its own sentence", async () => {
    fullEnv();
    await buildRun({ store: fixture.store, runId: "2099-01-01", masterKey: MASTER });
    refusedWith(await actions.scratchRestoreAction("2099-01-01"), FUTURE_NIGHT);
  });

  it("refuses a monthly copy dated in the future, with the same sentence", async () => {
    fullEnv();
    await buildRun({ store: fixture.store, runId: "2099-02-01", folder: "monthly", masterKey: MASTER });
    refusedWith(await actions.scratchRestoreAction("2099-02"), FUTURE_NIGHT);
  });

  it("refuses a plaintext night dated in the future with the future sentence (the date is looked at first)", async () => {
    fullEnv();
    await buildRun({ store: fixture.store, runId: "2099-01-01", encrypt: false });
    refusedWith(await actions.scratchRestoreAction("2099-01-01"), FUTURE_NIGHT);
  });

  it("still restores a plaintext night when no key is set at all (a vault that never had one)", async () => {
    fullEnv({ BACKUP_ENCRYPTION_KEY: undefined });
    await buildRun({ store: fixture.store, runId: "2026-12-02", encrypt: false });
    const result = clean(await actions.scratchRestoreAction("2026-12-02"));
    expect(result).toEqual({ ok: true, mismatches: [], message: expect.any(String) });
    expect(m.restoreSnapshot).toHaveBeenCalledTimes(1);
  });

  it("still restores an ordinary locked night from the past, so the two refusals are no wider than they should be", async () => {
    fullEnv();
    expect((await actions.scratchRestoreAction("2026-12-03")).ok).toBe(true);
    expect(m.restoreSnapshot).toHaveBeenCalledTimes(1);
  });
});

describe("scratchRestoreAction proves the practice database is separate before it wipes anything", () => {
  // Addresses that the host and database name comparison lets through although they may reach the live database.
  const aliases: [string, string][] = [
    ["a trailing dot on the host", "postgresql://live_user:LIVEPASSWORD456@ep-live-xyz.us-east-2.aws.neon.tech./livedb"],
    ["an IP address", "postgresql://live_user:LIVEPASSWORD456@10.1.2.3:5432/livedb"],
    ["the endpoint option on a proxy host", "postgresql://live_user:LIVEPASSWORD456@proxy.us-east-2.aws.neon.tech/livedb?options=endpoint%3Dep-live-xyz"],
    ["a CNAME style host", "postgresql://live_user:LIVEPASSWORD456@db.internal.example.com/livedb"],
  ];

  it.each(aliases)("refuses %s when the live side sees the nonce, and wipes nothing", async (_name, url) => {
    fullEnv({ BACKUP_SCRATCH_DATABASE_URL: url });
    expect(scratchRefusal({ BACKUP_SCRATCH_DATABASE_URL: url, DATABASE_URL: LIVE_URL })).toBeNull(); // the address check alone lets it through
    probe.aliased = true;

    const result = clean(await actions.scratchRestoreAction("2026-12-03"));

    expect(result).toEqual({ ok: false, mismatches: [], message: expect.stringContaining("same database") });
    expect(m.restoreSnapshot).not.toHaveBeenCalled();
    expect(probe.order).toEqual(["create", "insert", "regclass", "find", "delete", "drop", "disconnect"]);
    expect(probe.nonces.size).toBe(0);
    expect(probe.tableCreated).toBe(false); // the live database is not left holding our table
    const text = JSON.stringify(result);
    for (const part of ["10.1.2.3", "neon.tech", "example.com", "LIVEPASSWORD456", "ep-live"]) expect(text).not.toContain(part);
  });

  it("goes on to the restore when the live side does not see the nonce, in a fixed order, cleaning up before the wipe", async () => {
    fullEnv();
    const result = clean(await actions.scratchRestoreAction("2026-12-03"));
    expect(result.ok).toBe(true);
    expect(probe.order).toEqual(["create", "insert", "regclass", "confirm", "delete", "drop", "restore", "disconnect"]);
    expect(prisma.$executeRawUnsafe.mock.calls.map(([sql]) => sql)).toEqual([
      'CREATE TABLE IF NOT EXISTS public."_backup_scratch_probe" (nonce text)',
      'DROP TABLE IF EXISTS public."_backup_scratch_probe"',
    ]);
  });

  it("goes on when the live database has a table of that name but not this nonce", async () => {
    fullEnv();
    probe.liveHasTable = true;
    expect((await actions.scratchRestoreAction("2026-12-03")).ok).toBe(true);
    expect(probe.order).toEqual(["create", "insert", "regclass", "find", "confirm", "delete", "drop", "restore", "disconnect"]);
  });

  it("only ever reads from the live database", async () => {
    fullEnv();
    await actions.scratchRestoreAction("2026-12-03");
    probe.liveHasTable = true;
    await actions.scratchRestoreAction("2026-12-03");
    const queries = live.$queryRaw.mock.calls.map(([strings]) => sqlOf(strings as TemplateStringsArray));
    expect(queries.length).toBeGreaterThan(0);
    // Exactly these two statements, nothing else (a stray second statement or a write would not match).
    for (const sql of queries) {
      expect([
        "SELECT to_regclass('public._backup_scratch_probe')::text AS name",
        'SELECT 1 AS found FROM public."_backup_scratch_probe" WHERE nonce = ? LIMIT 1',
      ]).toContain(sql);
    }
    expect(new Set(m.prismaTouched.mock.calls.map(([property]) => property))).toEqual(new Set(["$queryRaw"]));
  });

  it("names the schema in every statement it sends, on the practice side and on the live side", async () => {
    // The restore writes to the "public" schema, so the probe must test that schema whatever search_path an address sets.
    fullEnv();
    await actions.scratchRestoreAction("2026-12-03");
    const sent: string[] = [
      ...prisma.$executeRawUnsafe.mock.calls.map(([sql]) => sql as string),
      ...[...prisma.$executeRaw.mock.calls, ...prisma.$queryRaw.mock.calls, ...live.$queryRaw.mock.calls].map(([strings]) => sqlOf(strings as TemplateStringsArray)),
    ];
    expect(sent.length).toBe(6); // create, insert, table lookup (live), confirm, delete, drop
    for (const sql of sent) {
      expect(sql).toMatch(/public\.("?)_backup_scratch_probe\1/);
      // No mention of the probe table without the schema in front of it.
      const mentions = [...sql.matchAll(/_backup_scratch_probe/g)];
      for (const hit of mentions) expect(sql.slice(0, hit.index)).toMatch(/public\."?$/);
    }
  });

  it("uses a different nonce every time, passed as a parameter", async () => {
    fullEnv();
    await actions.scratchRestoreAction("2026-12-03");
    await actions.scratchRestoreAction("2026-12-03");
    const inserts = prisma.$executeRaw.mock.calls.filter(([strings]) => sqlOf(strings as TemplateStringsArray).startsWith("INSERT"));
    expect(inserts).toHaveLength(2);
    const [first, second] = inserts.map(([, nonce]) => nonce as string);
    expect(first).not.toBe(second);
    expect(first.length).toBeGreaterThanOrEqual(16);
    for (const [strings] of inserts) expect(sqlOf(strings as TemplateStringsArray)).not.toContain(first);
  });

  it("refuses, wipes nothing and cleans up when the live query throws", async () => {
    fullEnv();
    live.$queryRaw.mockRejectedValue(new Error(`connection to ${LIVE_URL} refused`));
    const result = clean(await actions.scratchRestoreAction("2026-12-03"));
    expect(result).toEqual({ ok: false, mismatches: [], message: expect.stringContaining("could not prove") });
    expect(m.restoreSnapshot).not.toHaveBeenCalled();
    expect(probe.order).toEqual(["create", "insert", "delete", "drop", "disconnect"]);
    expect(prisma.$disconnect).toHaveBeenCalledTimes(1);
  });

  it("refuses when the live database client cannot be used at all", async () => {
    fullEnv();
    m.liveClient.mockReturnValue(null);
    const result = clean(await actions.scratchRestoreAction("2026-12-03"));
    expect(result).toEqual({ ok: false, mismatches: [], message: expect.stringContaining("could not prove") });
    expect(m.restoreSnapshot).not.toHaveBeenCalled();
    expect(prisma.$disconnect).toHaveBeenCalledTimes(1);
  });

  it("refuses with the same fixed sentence when the live database client cannot even be loaded", async () => {
    fullEnv();
    const { scratchRestore } = await import("@/lib/drive/backup-admin");
    const result = clean(
      await scratchRestore("2026-12-03", process.env, {
        loadLive: async () => {
          throw new Error(`cannot load the client for ${LIVE_URL}`);
        },
      })
    );
    expect(result).toEqual({ ok: false, mismatches: [], message: expect.stringContaining("could not prove") });
    expect(m.restoreSnapshot).not.toHaveBeenCalled();
    expect(prisma.$disconnect).toHaveBeenCalledTimes(1);
  });

  it("refuses, wipes nothing and lets go of the connection when the practice database cannot take the probe", async () => {
    fullEnv();
    prisma.$executeRawUnsafe.mockRejectedValue(new Error(`permission denied for ${SCRATCH_URL}`));
    const result = clean(await actions.scratchRestoreAction("2026-12-03"));
    expect(result).toEqual({ ok: false, mismatches: [], message: expect.stringContaining("could not prove") });
    expect(m.restoreSnapshot).not.toHaveBeenCalled();
    expect(live.$queryRaw).not.toHaveBeenCalled();
    expect(prisma.$executeRawUnsafe).toHaveBeenCalledTimes(1); // the failed CREATE only: nothing was made, so nothing is dropped
    expect(prisma.$disconnect).toHaveBeenCalledTimes(1);
  });

  it("still restores when only the probe cleanup fails", async () => {
    fullEnv();
    prisma.$executeRaw.mockImplementation(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = sqlOf(strings);
      if (sql.startsWith("DELETE")) throw new Error(`cleanup failed ${SCRATCH_URL}`);
      if (sql.startsWith("INSERT")) probe.nonces.add(values[0]);
      return 1;
    });
    const result = clean(await actions.scratchRestoreAction("2026-12-03"));
    expect(result.ok).toBe(true);
    expect(m.restoreSnapshot).toHaveBeenCalledTimes(1);
  });

  it("drops the probe table after deleting the nonce, then lets go of the connection last, on the success path and on the refusal path", async () => {
    fullEnv();
    await actions.scratchRestoreAction("2026-12-03");
    const success = [...probe.order];
    expect(success.indexOf("drop")).toBeGreaterThan(success.indexOf("delete"));
    expect(success.indexOf("drop")).toBeLessThan(success.indexOf("restore")); // gone before the wipe
    expect(success.at(-1)).toBe("disconnect");

    resetProbeWorld();
    probe.aliased = true;
    await actions.scratchRestoreAction("2026-12-03");
    const refused = [...probe.order];
    expect(refused.indexOf("drop")).toBeGreaterThan(refused.indexOf("delete"));
    expect(refused.at(-1)).toBe("disconnect");
  });

  it("keeps its verdict, and still lets go of the connection last, when the drop fails", async () => {
    fullEnv();
    const failDrop = async (sql: string) => {
      if (sql.startsWith("DROP")) {
        probe.order.push("drop");
        throw new Error(`drop failed for ${SCRATCH_URL}`);
      }
      probe.order.push("create");
      probe.tableCreated = true;
      return 0;
    };
    prisma.$executeRawUnsafe.mockImplementation(failDrop);

    const restored = clean(await actions.scratchRestoreAction("2026-12-03"));
    expect(restored.ok).toBe(true);
    expect(m.restoreSnapshot).toHaveBeenCalledTimes(1);
    expect(probe.order.at(-1)).toBe("disconnect");
    expect(prisma.$disconnect).toHaveBeenCalledTimes(1);

    resetProbeWorld();
    prisma.$executeRawUnsafe.mockImplementation(failDrop);
    probe.aliased = true;
    const refused = clean(await actions.scratchRestoreAction("2026-12-03"));
    expect(refused).toEqual({ ok: false, mismatches: [], message: expect.stringContaining("same database") });
    expect(m.restoreSnapshot).toHaveBeenCalledTimes(1); // still only the first run's
    expect(probe.order.at(-1)).toBe("disconnect");
  });

  it("refuses, and wipes nothing, when its own row cannot be seen again on the practice side", async () => {
    fullEnv();
    prisma.$queryRaw.mockRejectedValue(new Error(`lost the connection to ${SCRATCH_URL}`));
    const result = clean(await actions.scratchRestoreAction("2026-12-03"));
    expect(result).toEqual({ ok: false, mismatches: [], message: expect.stringContaining("could not prove") });
    expect(m.restoreSnapshot).not.toHaveBeenCalled();
    expect(prisma.$disconnect).toHaveBeenCalledTimes(1);
  });

  it("lets go of the practice connection on every path", async () => {
    fullEnv();
    probe.aliased = true;
    await actions.scratchRestoreAction("2026-12-03"); // same database
    probe.aliased = false;
    live.$queryRaw.mockRejectedValueOnce(new Error("x"));
    await actions.scratchRestoreAction("2026-12-03"); // unproven
    m.restoreSnapshot.mockRejectedValueOnce(new Error("db refused"));
    await actions.scratchRestoreAction("2026-12-03"); // restore failed
    await actions.scratchRestoreAction("2026-12-03"); // restored
    expect(prisma.$disconnect).toHaveBeenCalledTimes(4);
  });
});

describe("the practice database client", () => {
  const real = async () => await vi.importActual<typeof import("@/lib/drive/scratch-client")>("@/lib/drive/scratch-client");

  it("uses the Neon driver for a Neon address", async () => {
    const { createScratchClient } = await real();
    const client = (await createScratchClient(SCRATCH_URL)) as unknown as { options: { adapter: { kind: string } } };
    expect(m.prismaClientBuilt).toHaveBeenCalledTimes(1);
    expect(client.options.adapter.kind).toBe("neon");
  });

  it("uses the plain Postgres driver for any other address", async () => {
    const { createScratchClient } = await real();
    const client = (await createScratchClient("postgresql://u:p@localhost:5432/scratch")) as unknown as { options: { adapter: { kind: string } } };
    expect(client.options.adapter.kind).toBe("pg");
  });
});

describe("redactProblems", () => {
  it("leaves an ordinary problem sentence as it is", () => {
    const sentence = "teamMembers-0001.json.gz is 12 bytes but the manifest says 20: it was cut short or changed";
    expect(redactProblems([sentence])).toEqual([sentence]);
  });

  it("drops any problem that holds a private key marker", () => {
    expect(redactProblems(["-----BEGIN PRIVATE KEY----- MIIEvQIBADANBg", "fine one", "has a private key in it"])).toEqual(["fine one"]);
  });

  it("strips a URL, including an upload id", () => {
    const out = redactProblems(["could not be read (PUT https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=ABC123 failed)"]);
    expect(out).toHaveLength(1);
    for (const leak of ["https", "googleapis", "upload_id", "ABC123"]) expect(out[0]).not.toContain(leak);
    expect(out[0]).toContain("could not be read");
  });

  it("replaces a run of 24 or more token characters, whichever alphabet", () => {
    const token40 = "abcDEF0123456789abcDEF0123456789abcDEF01";
    const hex = "0123456789abcdef0123456789abcdef";
    const urlSafe = "AAAA_BBBB-CCCC_DDDD-EEEE_FFFF-GGGG";
    const out = redactProblems([`a ${token40} b`, `c ${hex} d`, `e ${urlSafe} f`, `g ${MASTER_B64} h`]);
    expect(out).toEqual(["a [removed] b", "c [removed] d", "e [removed] f", "g [removed] h"]);
  });

  it("keeps a run of 23 characters", () => {
    expect(redactProblems(["x abcdefghijklmnopqrstuvw y"])).toEqual(["x abcdefghijklmnopqrstuvw y"]);
  });

  it("caps a problem at 200 characters", () => {
    const [out] = redactProblems(["word ".repeat(100)]);
    expect(out.length).toBeLessThanOrEqual(200);
    expect(out.startsWith("word word")).toBe(true);
  });

  it("caps the list at 20 entries and says how many more there were", () => {
    const out = redactProblems(Array.from({ length: 25 }, (_, i) => `problem number ${i}`));
    expect(out).toHaveLength(20);
    expect(out[0]).toBe("problem number 0");
    expect(out[18]).toBe("problem number 18");
    expect(out[19]).toContain("6 more");
  });

  it("replaces a problem about a pooled file with a fixed sentence, whatever the pathname looks like", () => {
    const cases: [string, string][] = [
      ["blobs/main/clients__acme__logo.png__abc12345 (clients/acme/logo.png) is 12 bytes but the blob index says 20: it was cut short or changed", "A stored file has the wrong size: it was cut short or changed."],
      ["blobs/assets/My Logo (1).png__abc12345 (My Logo (1).png) does not match its checksum in the blob index: it was damaged or changed", "A stored file does not match its checksum: it was damaged or changed."],
      ["blobs/main/a__b.pdf__tag00001 (a/b.pdf) is missing from the pool folder", "A stored file is missing from the pool folder."],
      ["blobs/main/a__b.pdf__tag00001 (a/b.pdf) could not be read to the end", "A stored file could not be read to the end."],
      ["blobs/main/a__b.pdf__tag00001 (a/b.pdf) could not be read (socket hang up)", "A stored file could not be read."],
      ["blobs/main/a__b.pdf__tag00001 (a/b.pdf) A backup file failed its authentication check: it was changed, damaged or swapped for another file, or it was locked with a different key.", "A stored file failed its authentication check."],
      ["blobs/main/a__b.pdf__tag00001 (a/b.pdf) has no encryption details in the blob index, so it cannot be opened", "A stored file has no encryption details, so it cannot be opened."],
      ["blobs/main/a__b.pdf__tag00001 (a/b.pdf) something nobody has seen before", "A stored file failed its check."],
    ];
    for (const [input, expected] of cases) expect(redactProblems([input])).toEqual([expected]);
  });

  it("drops everything from the first parenthesis on, because it can carry raw error text", () => {
    const out = redactProblems([
      "The tables folder could not be listed (socket hang up talking to vp-backup@proj.iam.gserviceaccount.com)",
      "teamMembers-0001.json.gz could not be read (a short Drive message (nested) with the account name)",
      "teamMembers-0002.json.gz could not be read (never closed, then more text",
    ]);
    expect(out).toEqual(["The tables folder could not be listed", "teamMembers-0001.json.gz could not be read", "teamMembers-0002.json.gz could not be read"]);
  });

  it("drops a problem that is nothing but a URL", () => {
    expect(redactProblems(["https://example.com/secret?upload_id=abc", "real problem"])).toEqual(["real problem"]);
  });
});

describe("no answer holds a secret", () => {
  it("across every action and every way they can fail", async () => {
    const answers: unknown[] = [];
    const run = async () => {
      answers.push(await actions.runBackupNowAction());
      answers.push(await actions.verifyBackupAction("2026-12-03"));
      answers.push(await actions.verifyBackupAction("nonsense"));
      answers.push(await actions.scratchRestoreAction("2026-12-03"));
      answers.push(await actions.scratchRestoreAction("nonsense"));
    };

    await run(); // nothing set
    fullEnv();
    await run(); // everything set
    fullEnv({ BACKUP_SCRATCH_DATABASE_URL: LIVE_URL });
    await run(); // practice database is the live one
    fullEnv({ BACKUP_ENCRYPTION_KEY: randomBytes(32).toString("base64") });
    await run(); // wrong key
    fullEnv();
    await corruptAPart();
    await run(); // damaged backup
    m.restoreSnapshot.mockRejectedValue(new Error(`${SCRATCH_URL} ${MASTER_B64} ${KEY_BODY}`));
    fullEnv();
    fixture = await buildRun({ runId: "2026-12-03", masterKey: MASTER });
    await run(); // database refuses

    expect(answers.length).toBe(30);
    for (const answer of answers) clean(answer);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(MASTER_B64);
  });
});
