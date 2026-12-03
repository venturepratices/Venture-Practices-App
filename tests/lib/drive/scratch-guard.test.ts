import { describe, expect, it, vi } from "vitest";

import { proveScratchSeparate, scratchRefusal } from "@/lib/drive/scratch-guard";

// The practice restore wipes its target. Comparing addresses cannot tell every alias of the live
// database from a separate one (a trailing dot, an IP address, a proxy host, Neon's endpoint option),
// so the restore also WRITES a nonce through the practice connection and LOOKS for it through the
// app's own connection. proveScratchSeparate is that probe; here it runs against fakes.

const CREATE_SQL = 'CREATE TABLE IF NOT EXISTS "_backup_scratch_probe" (nonce text)';
/** The only two statements the live connection may run (the nonce is a parameter, shown here as "?"). */
const LIVE_READS = [
  "SELECT to_regclass('public._backup_scratch_probe')::text AS name",
  'SELECT 1 AS found FROM "_backup_scratch_probe" WHERE nonce = ? LIMIT 1',
];

type Options = {
  /** The practice connection and the live connection reach the same database. */
  aliased?: boolean;
  /** The live database has a table of that name even though it is not the practice database's. */
  liveHasTable?: boolean;
  failCreate?: boolean;
  failInsert?: boolean;
  failDelete?: boolean;
  failRegclass?: boolean;
  failFind?: boolean;
  /** What the table lookup answers instead of the real shape. */
  regclassAnswer?: unknown;
  findAnswer?: unknown;
};

function fakes(options: Options = {}) {
  const log: string[] = [];
  const liveSql: string[] = [];
  const state = { tableCreated: false, nonces: new Set<unknown>(), insertedWith: [] as unknown[], insertSql: "" };
  const sqlOf = (strings: TemplateStringsArray) => strings.join("?");

  const scratch = {
    $executeRawUnsafe: vi.fn(async (sql: string) => {
      log.push(`create:${sql}`);
      if (options.failCreate) throw new Error("permission denied postgresql://u:SECRETPASSWORD@host/db");
      state.tableCreated = true;
      return 0;
    }),
    $executeRaw: vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = sqlOf(strings);
      if (sql.startsWith("INSERT")) {
        log.push("insert");
        state.insertSql = sql;
        if (options.failInsert) throw new Error("insert failed SECRETPASSWORD");
        state.nonces.add(values[0]);
        state.insertedWith.push(values[0]);
      } else if (sql.startsWith("DELETE")) {
        log.push("delete");
        if (options.failDelete) throw new Error("delete failed SECRETPASSWORD");
        state.nonces.delete(values[0]);
      }
      return 1;
    }),
  };
  const live = {
    $queryRaw: vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = sqlOf(strings);
      liveSql.push(sql);
      if (sql.includes("to_regclass")) {
        log.push("regclass");
        if (options.failRegclass) throw new Error("live connection refused SECRETPASSWORD");
        if (options.regclassAnswer !== undefined) return options.regclassAnswer;
        const visible = (options.aliased && state.tableCreated) || options.liveHasTable;
        return [{ name: visible ? "_backup_scratch_probe" : null }];
      }
      log.push("find");
      if (options.failFind) throw new Error("live query failed SECRETPASSWORD");
      if (options.findAnswer !== undefined) return options.findAnswer;
      return options.aliased && state.nonces.has(values[0]) ? [{ found: 1 }] : [];
    }),
  };
  return { scratch, live, log, liveSql, state };
}

describe("proveScratchSeparate", () => {
  it("writes the nonce on the practice side, looks on the live side, cleans up, and calls a separate database separate", async () => {
    const f = fakes();
    const verdict = await proveScratchSeparate(f.scratch, f.live, "nonce-under-test");
    expect(verdict).toBe("separate");
    expect(f.log).toEqual([`create:${CREATE_SQL}`, "insert", "regclass", "delete"]);
    expect(f.state.nonces.size).toBe(0);
  });

  it("sends the nonce as a parameter, never inside the SQL text", async () => {
    const f = fakes({ aliased: true });
    await proveScratchSeparate(f.scratch, f.live, "nonce-under-test");
    expect(f.state.insertedWith).toEqual(["nonce-under-test"]);
    expect(f.state.insertSql).toBe('INSERT INTO "_backup_scratch_probe" (nonce) VALUES (?)');
    for (const sql of f.liveSql) expect(sql).not.toContain("nonce-under-test");
  });

  it("is still separate when the live database has a table of that name that does not hold the nonce", async () => {
    const f = fakes({ liveHasTable: true });
    expect(await proveScratchSeparate(f.scratch, f.live, "n1")).toBe("separate");
    expect(f.log).toEqual([`create:${CREATE_SQL}`, "insert", "regclass", "find", "delete"]);
  });

  it("calls it the SAME database when the live side sees the nonce, and still cleans up", async () => {
    const f = fakes({ aliased: true });
    expect(await proveScratchSeparate(f.scratch, f.live, "n1")).toBe("same");
    expect(f.log).toEqual([`create:${CREATE_SQL}`, "insert", "regclass", "find", "delete"]);
    expect(f.state.nonces.size).toBe(0);
  });

  it("only ever reads on the live side", async () => {
    for (const options of [{}, { aliased: true }, { liveHasTable: true }]) {
      const f = fakes(options);
      await proveScratchSeparate(f.scratch, f.live, "n1");
      expect(f.liveSql.length).toBeGreaterThan(0);
      // Exactly these two statements, nothing else (a stray second statement or a write would not match).
      for (const sql of f.liveSql) expect(LIVE_READS).toContain(sql);
      expect(Object.keys(f.live)).toEqual(["$queryRaw"]);
    }
  });

  it("is unproven, never separate, when the live query throws (at either step), and still cleans up", async () => {
    for (const options of [{ failRegclass: true }, { liveHasTable: true, failFind: true }]) {
      const f = fakes(options);
      expect(await proveScratchSeparate(f.scratch, f.live, "n1")).toBe("unproven");
      expect(f.log).toContain("delete");
      expect(f.state.nonces.size).toBe(0);
    }
  });

  it("is unproven when the live side answers in a shape it does not understand", async () => {
    const answers: Options[] = [
      { regclassAnswer: undefined, findAnswer: undefined, liveHasTable: true, failFind: false },
      { regclassAnswer: "nope" },
      { regclassAnswer: [] },
      { regclassAnswer: [{ name: 7 }] },
      { regclassAnswer: [{ other: 1 }] },
      { regclassAnswer: [{ name: null }, { name: null }] },
      { liveHasTable: true, findAnswer: "nope" },
    ];
    const verdicts: string[] = [];
    for (const options of answers) {
      const f = fakes(options);
      verdicts.push(await proveScratchSeparate(f.scratch, f.live, "n1"));
    }
    // The first entry is a normal answer (table seen, nonce absent): separate. Every odd shape is unproven.
    expect(verdicts).toEqual(["separate", "unproven", "unproven", "unproven", "unproven", "unproven", "unproven"]);
  });

  it("is unproven, with no live query and no cleanup, when the practice table cannot be made", async () => {
    const f = fakes({ failCreate: true });
    expect(await proveScratchSeparate(f.scratch, f.live, "n1")).toBe("unproven");
    expect(f.live.$queryRaw).not.toHaveBeenCalled();
    expect(f.log).toEqual([`create:${CREATE_SQL}`]);
  });

  it("is unproven, with no live query, when the nonce cannot be written", async () => {
    const f = fakes({ failInsert: true });
    expect(await proveScratchSeparate(f.scratch, f.live, "n1")).toBe("unproven");
    expect(f.live.$queryRaw).not.toHaveBeenCalled();
  });

  it("keeps its verdict when the cleanup fails", async () => {
    expect(await proveScratchSeparate(...pair(fakes({ failDelete: true })), "n1")).toBe("separate");
    expect(await proveScratchSeparate(...pair(fakes({ failDelete: true, aliased: true })), "n1")).toBe("same");
  });

  it("never throws and never returns an error's text", async () => {
    const f = fakes({ failRegclass: true });
    const verdict = await proveScratchSeparate(f.scratch, f.live, "n1");
    expect(["separate", "same", "unproven"]).toContain(verdict);
    expect(verdict).not.toContain("SECRETPASSWORD");
  });

  it("makes a fresh random nonce each time when none is given", async () => {
    const a = fakes();
    const b = fakes();
    await proveScratchSeparate(a.scratch, a.live);
    await proveScratchSeparate(b.scratch, b.live);
    const [first] = a.state.insertedWith as string[];
    const [second] = b.state.insertedWith as string[];
    expect(typeof first).toBe("string");
    expect(first.length).toBeGreaterThanOrEqual(16);
    expect(first).not.toBe(second);
  });
});

function pair(f: ReturnType<typeof fakes>): [typeof f.scratch, typeof f.live] {
  return [f.scratch, f.live];
}

describe("scratchRefusal still stops the plain cases before any connection exists", () => {
  it("refuses the same address, and passes a separate one", () => {
    const live = "postgresql://live_user:p@ep-live-xyz.us-east-2.aws.neon.tech/livedb";
    expect(scratchRefusal({ BACKUP_SCRATCH_DATABASE_URL: live, DATABASE_URL: live })).not.toBeNull();
    expect(scratchRefusal({ BACKUP_SCRATCH_DATABASE_URL: "postgresql://u:p@ep-scratch.us-east-2.aws.neon.tech/s", DATABASE_URL: live })).toBeNull();
  });
});
