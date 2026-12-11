import { describe, expect, it, vi } from "vitest";

// backup.ts imports prisma and the Blob SDK at module scope; this test only
// reads the model list, so neither may ever reach a real database or store.
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@vercel/blob", () => ({ put: vi.fn(), list: vi.fn(), del: vi.fn() }));

const { BACKUP_MODEL_KEYS } = await import("@/lib/backup");
const { V3_SNAPSHOT_TABLES } = await import("@/lib/restore-helpers");
const {
  CURRENT_SNAPSHOT_VERSION,
  DEFAULT_RESTORE_TIMEOUT_MS,
  MAX_RESTORE_TIMEOUT_MS,
  RestoreCountError,
  RestoreTimeoutSettingError,
  SNAPSHOT_TABLE_KEYS,
  countTables,
  parseRestoreTimeout,
  restoreSnapshot,
  snapshotWarnings,
} = await import("@/lib/restore-snapshot");
const { BACKUP_VERSION } = await import("@/lib/backup");

import type { RestorableSnapshot } from "@/lib/restore-snapshot";

type Call = { model: string; op: string; args: unknown };

/**
 * A stand-in for the Prisma client that records every call. `$transaction`
 * runs its callback straight away with a recording transaction client, so
 * the order of wipes and inserts can be read back. `count` answers from `counts`.
 */
function stubPrisma(counts: Record<string, number> = {}, fail: { transaction?: Error; count?: Error } = {}) {
  const calls: Call[] = [];
  const events: string[] = [];
  const transactionOptions: unknown[] = [];

  const delegate = (model: string) =>
    new Proxy(
      {},
      {
        get: (_target, op) => async (args?: unknown) => {
          calls.push({ model, op: String(op), args });
          if (op === "count" && fail.count) throw fail.count;
          return op === "count" ? (counts[model] ?? 0) : { count: 0 };
        },
      },
    );
  const client = (extra: Record<string, unknown>) =>
    new Proxy(extra, {
      get: (target, prop) => (prop in target ? target[prop as string] : delegate(String(prop))),
    });

  const tx = client({});
  const prisma = client({
    $transaction: async (fn: (tx: unknown) => Promise<unknown>, options?: unknown) => {
      events.push("transaction start");
      transactionOptions.push(options);
      if (fail.transaction) throw fail.transaction;
      const result = await fn(tx);
      events.push("transaction end");
      return result;
    },
  });

  return { prisma: prisma as never, calls, events, transactionOptions };
}

function snapshot(tables: Record<string, Record<string, unknown>[]>, counts: Record<string, number> = {}): RestorableSnapshot {
  return { version: 3, createdAt: "2026-12-03T06:04:30.000Z", counts, tables };
}

/** Every table key the restore tests with `has(...)`, present and empty. */
const OPTIONAL_KEYS = [
  ...V3_SNAPSHOT_TABLES.map((entry) => entry.key),
  "salesSettings",
  "ghlSyncOutboxes",
  "ghlSyncConfigs",
  "hotListEntries",
  "teamMemberGmailConnections",
];

const fullSnapshot = () => snapshot(Object.fromEntries(OPTIONAL_KEYS.map((key) => [key, []])));

const wiped = (calls: Call[]) => calls.filter((c) => c.op === "deleteMany").map((c) => c.model);
const inserted = (calls: Call[]) => calls.filter((c) => c.op === "createMany").map((c) => c.model);

describe("snapshotWarnings", () => {
  it("says nothing for a full current snapshot", () => {
    const withSales = snapshot({ ...Object.fromEntries(OPTIONAL_KEYS.map((key) => [key, []])), salesDeals: [] });
    expect(snapshotWarnings(withSales)).toEqual([]);
  });

  it("names the newer tables an old snapshot lacks and what the restore does about them", () => {
    const [warning] = snapshotWarnings(snapshot({ salesDeals: [] }));
    expect(warning).toContain("WARNING: this snapshot (v3) has no data for 16 newer table(s): aiConversations, aiMessages, issues");
    expect(warning).toContain("They are left as they are in the target database (not wiped, not restored).");
  });

  it("warns that Sales and bot keys are emptied when the snapshot has no Sales data", () => {
    const warnings = snapshotWarnings(snapshot(Object.fromEntries(V3_SNAPSHOT_TABLES.map((entry) => [entry.key, []]))));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("this snapshot has no Sales data. Every Sales record and every bot key in the target database will be emptied");
  });
});

describe("restoreSnapshot", () => {
  it("wipes sessions and login tokens even though the Drive copy leaves them out, and does not insert them", async () => {
    const { prisma, calls } = stubPrisma();
    await restoreSnapshot(prisma, snapshot({ teamMembers: [{ id: "a" }] }));

    expect(wiped(calls)).toContain("session");
    expect(wiped(calls)).toContain("verificationToken");
    expect(inserted(calls)).not.toContain("session");
    expect(inserted(calls)).not.toContain("verificationToken");
    expect(inserted(calls)).toEqual(["teamMember"]);
  });

  it("wipes every model the backup covers before it inserts anything", async () => {
    const { prisma, calls } = stubPrisma();
    const full = fullSnapshot();
    await restoreSnapshot(prisma, { ...full, tables: { ...full.tables, teamMembers: [{ id: "a" }] } });

    const ops = calls.filter((c) => c.op === "deleteMany" || c.op === "createMany").map((c) => c.op);
    expect(ops.lastIndexOf("deleteMany")).toBeLessThan(ops.indexOf("createMany"));
    // SalesAuditLog is the one table that is never wiped: a database trigger forbids deleting history.
    const expected = BACKUP_MODEL_KEYS.filter((model) => model !== "salesAuditLog").sort();
    expect([...new Set(wiped(calls))].sort()).toEqual(expected);
  });

  it("leaves tables an old snapshot cannot refill untouched, but always wipes Sales (they block the team member delete)", async () => {
    const { prisma, calls } = stubPrisma();
    await restoreSnapshot(prisma, snapshot({ teamMembers: [{ id: "a" }] }));

    for (const { model } of V3_SNAPSHOT_TABLES) expect(wiped(calls)).not.toContain(model);
    expect(wiped(calls)).not.toContain("salesSettings");
    expect(wiped(calls)).not.toContain("ghlSyncOutbox");
    expect(wiped(calls)).toEqual(expect.arrayContaining(["salesDeal", "salesLead", "botToken", "teamMember"]));
  });

  it("never wipes the Sales history log, and adds back only the rows it lacks", async () => {
    const { prisma, calls } = stubPrisma();
    const rows = [{ id: "h1" }];
    await restoreSnapshot(prisma, snapshot({ salesAuditLogs: rows }));

    expect(calls.some((c) => c.model === "salesAuditLog" && c.op === "deleteMany")).toBe(false);
    const insert = calls.find((c) => c.model === "salesAuditLog" && c.op === "createMany");
    expect(insert?.args).toEqual({ data: rows, skipDuplicates: true });
  });

  it("restores bot keys turned off and marked for rotation, and warns about it", async () => {
    const { prisma, calls } = stubPrisma();
    const result = await restoreSnapshot(prisma, snapshot({ botTokens: [{ id: "b1", enabled: true, mustRotate: false }] }));

    const insert = calls.find((c) => c.model === "botToken" && c.op === "createMany");
    expect(insert?.args).toEqual({ data: [{ id: "b1", enabled: false, mustRotate: true }] });
    expect(result.warnings).toContain("Bot keys were restored turned off. Rotate each key, then turn it back on.");
  });

  it("inserts threaded asset comments parent first, one batch at a time", async () => {
    const { prisma, calls } = stubPrisma();
    const comments = [
      { id: "reply", parentId: "root" },
      { id: "root", parentId: null },
    ];
    await restoreSnapshot(prisma, snapshot({ assetComments: comments }));

    const batches = calls.filter((c) => c.model === "assetComment" && c.op === "createMany").map((c) => (c.args as { data: { id: string }[] }).data.map((r) => r.id));
    expect(batches).toEqual([["root"], ["reply"]]);
  });

  it("runs the wipe and the inserts in one transaction with a long timeout", async () => {
    const { prisma, events, transactionOptions } = stubPrisma();
    await restoreSnapshot(prisma, snapshot({ teamMembers: [{ id: "a" }] }));

    expect(events).toEqual(["transaction start", "transaction end"]);
    expect(transactionOptions).toEqual([{ timeout: 120_000 }]);
  });

  it("gives the one transaction the time it was asked for, and the default when it was not asked", async () => {
    const asked = stubPrisma();
    await restoreSnapshot(asked.prisma, snapshot({ teamMembers: [{ id: "a" }] }), { transactionTimeoutMs: 600_000 });
    expect(asked.transactionOptions).toEqual([{ timeout: 600_000 }]);

    const edge = stubPrisma();
    await restoreSnapshot(edge.prisma, snapshot({}), { transactionTimeoutMs: MAX_RESTORE_TIMEOUT_MS });
    expect(edge.transactionOptions).toEqual([{ timeout: MAX_RESTORE_TIMEOUT_MS }]);

    const plain = stubPrisma();
    await restoreSnapshot(plain.prisma, snapshot({}), {});
    expect(plain.transactionOptions).toEqual([{ timeout: DEFAULT_RESTORE_TIMEOUT_MS }]);
    expect(DEFAULT_RESTORE_TIMEOUT_MS).toBe(120_000);
    expect(MAX_RESTORE_TIMEOUT_MS).toBe(3_600_000);
  });

  it("refuses a time that is not a whole number from 1 to the cap, before any transaction starts", async () => {
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, MAX_RESTORE_TIMEOUT_MS + 1]) {
      const { prisma, events } = stubPrisma();
      const error = await restoreSnapshot(prisma, snapshot({}), { transactionTimeoutMs: bad }).catch((e: unknown) => e);
      expect(error, String(bad)).toBeInstanceOf(RestoreTimeoutSettingError);
      expect(events, String(bad)).toEqual([]);
    }
  });

  it("reports each warning as it happens: the wipe warnings before the transaction, the bot key note after it", async () => {
    const { prisma, events } = stubPrisma();
    const seen: string[] = [];
    const result = await restoreSnapshot(prisma, snapshot({ botTokens: [{ id: "b1" }] }), {
      onWarning: (message) => {
        events.push(message.slice(0, 20));
        seen.push(message);
      },
    });

    expect(events).toEqual(["WARNING: this snapsh", "WARNING: this snapsh", "transaction start", "transaction end", "Bot keys were restor"]);
    expect(result.warnings).toEqual(seen);
  });

  it("returns the counts it read back and every table that does not match the snapshot", async () => {
    const { prisma } = stubPrisma({ teamMember: 2, client: 1 });
    const result = await restoreSnapshot(prisma, snapshot({}, { teamMembers: 2, clients: 3 }));

    expect(result.restored.teamMembers).toBe(2);
    expect(result.restored.clients).toBe(1);
    expect(result.mismatches).toEqual([["clients", 3, 1]]);
  });

  it("accepts at least the snapshot's rows for the history log, because it is never wiped", async () => {
    const newer = await restoreSnapshot(stubPrisma({ salesAuditLog: 9 }).prisma, snapshot({}, { salesAuditLogs: 5 }));
    expect(newer.mismatches).toEqual([]);

    const fewer = await restoreSnapshot(stubPrisma({ salesAuditLog: 4 }).prisma, snapshot({}, { salesAuditLogs: 5 }));
    expect(fewer.mismatches).toEqual([["salesAuditLogs", 5, 4]]);
  });

  it("does not expect counts for tables the snapshot does not list (sessions are left out of the Drive copy)", async () => {
    const { prisma } = stubPrisma({ session: 0 });
    const result = await restoreSnapshot(prisma, snapshot({ teamMembers: [] }, { teamMembers: 0 }));
    expect(result.mismatches).toEqual([]);
  });
});

describe("restoreSnapshot failure phases", () => {
  it("passes a failure inside the transaction on as it is: the transaction rolled back and nothing was counted", async () => {
    const refusal = new Error("Foreign key constraint violated");
    const { prisma, calls } = stubPrisma({}, { transaction: refusal });

    const error = await restoreSnapshot(prisma, snapshot({ teamMembers: [{ id: "a" }] })).catch((e: unknown) => e);

    expect(error).toBe(refusal);
    expect(error).not.toBeInstanceOf(RestoreCountError);
    expect(calls.filter((c) => c.op === "count")).toEqual([]);
  });

  it("tags a failure after the commit (the count check), saying the data was written", async () => {
    const dropped = new Error("connection terminated");
    const { prisma, calls, events } = stubPrisma({}, { count: dropped });

    const error = await restoreSnapshot(prisma, snapshot({ teamMembers: [{ id: "a" }] })).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(RestoreCountError);
    expect((error as Error).message).toBe(
      "The data was written, but the final count check could not finish. Run the check again or inspect the target database; do not assume it is empty or unchanged.",
    );
    expect((error as Error).cause).toBe(dropped);
    // The transaction really did commit and write before the count failed.
    expect(events).toEqual(["transaction start", "transaction end"]);
    expect(calls.some((c) => c.op === "createMany")).toBe(true);
  });

  it("tags a failure while reporting the bot key warning, which also happens after the commit", async () => {
    const { prisma } = stubPrisma();
    const error = await restoreSnapshot(prisma, snapshot({ botTokens: [{ id: "b1" }] }), {
      onWarning: (message) => {
        if (message.startsWith("Bot keys")) throw new Error("output closed");
      },
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RestoreCountError);
  });
});

describe("parseRestoreTimeout", () => {
  it("uses the default when nothing is set, or only blanks", () => {
    for (const raw of [undefined, "", "   "]) expect(parseRestoreTimeout(raw), String(raw)).toBe(DEFAULT_RESTORE_TIMEOUT_MS);
  });

  it("reads a whole number of milliseconds from 1 up to the cap", () => {
    expect(parseRestoreTimeout("600000")).toBe(600_000);
    expect(parseRestoreTimeout(" 600000 ")).toBe(600_000);
    expect(parseRestoreTimeout("1")).toBe(1);
    expect(parseRestoreTimeout("0600")).toBe(600);
    expect(parseRestoreTimeout(String(MAX_RESTORE_TIMEOUT_MS))).toBe(MAX_RESTORE_TIMEOUT_MS);
  });

  it("refuses anything else with one fixed message that never repeats the value", () => {
    for (const raw of ["abc", "0", "-5", "+5", "1.5", "1e6", "0x10", "12 34", "600000ms", "3600001", "99999999999999999999", "NaN", "Infinity"]) {
      const error = (() => {
        try {
          return parseRestoreTimeout(raw);
        } catch (e) {
          return e as Error;
        }
      })();
      expect(error, raw).toBeInstanceOf(RestoreTimeoutSettingError);
      const message = (error as Error).message;
      expect(message).toContain("RESTORE_TRANSACTION_TIMEOUT_MS");
      expect(message).toContain("3600000");
      expect(message).toContain("Nothing was changed.");
      if (raw.length > 3) expect(message).not.toContain(raw);
    }
  });
});

describe("countTables", () => {
  it("counts the rows of every model the backup covers", async () => {
    const { prisma, calls } = stubPrisma();
    const counts = await countTables(prisma);

    expect([...new Set(calls.filter((c) => c.op === "count").map((c) => c.model))].sort()).toEqual([...BACKUP_MODEL_KEYS].sort());
    expect(Object.keys(counts)).toHaveLength(BACKUP_MODEL_KEYS.length);
  });
});

describe("the table list the Drive restore checks a backup against", () => {
  it("is exactly what countTables reports, so the two cannot drift apart", async () => {
    const { prisma } = stubPrisma();
    const counts = await countTables(prisma);
    expect([...SNAPSHOT_TABLE_KEYS].sort()).toEqual(Object.keys(counts).sort());
    expect(new Set(SNAPSHOT_TABLE_KEYS).size).toBe(SNAPSHOT_TABLE_KEYS.length);
  });

  it("has one table for every model the backup covers", () => {
    expect(SNAPSHOT_TABLE_KEYS).toHaveLength(BACKUP_MODEL_KEYS.length);
  });

  it("changes together with the version: a table added or removed means a new snapshot version", () => {
    // The Drive restore holds a backup of the current version to exactly this table list, and accepts an older
    // version with its older list. A table added WITHOUT a new version would make every earlier night "missing a
    // table" and so impossible to restore. If this fails: raise BACKUP_VERSION (src/lib/backup.ts) and
    // CURRENT_SNAPSHOT_VERSION together, then update the two numbers below.
    expect({ version: CURRENT_SNAPSHOT_VERSION, tables: SNAPSHOT_TABLE_KEYS.length }).toEqual({ version: 3, tables: 81 });
  });

  it("names the snapshot version the backup writes, and holds the two tables the Drive copy leaves out", () => {
    expect(CURRENT_SNAPSHOT_VERSION).toBe(BACKUP_VERSION);
    expect(SNAPSHOT_TABLE_KEYS).toContain("sessions");
    expect(SNAPSHOT_TABLE_KEYS).toContain("verificationTokens");
  });
});
