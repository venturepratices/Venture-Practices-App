import { describe, expect, it, vi } from "vitest";

import { proveScratchSeparate, scratchRefusal } from "@/lib/drive/scratch-guard";

// The practice restore wipes its target. Comparing addresses cannot tell every alias of the live
// database from a separate one (a trailing dot, an IP address, a proxy host, Neon's endpoint option),
// so the restore also WRITES a nonce through the practice connection and LOOKS for it through the
// app's own connection. proveScratchSeparate is that probe; here it runs against fakes.
//
// Every statement names the schema ("public") that the restore itself writes to, so the probe checks
// exactly the schema that would be wiped, whatever search_path the practice connection starts with.

const TABLE = 'public."_backup_scratch_probe"';
const CREATE_SQL = `CREATE TABLE IF NOT EXISTS ${TABLE} (nonce text)`;
const DROP_SQL = `DROP TABLE IF EXISTS ${TABLE}`;
const LOOK_SQL = `SELECT 1 AS found FROM ${TABLE} WHERE nonce = ? LIMIT 1`;
/** The only two statements the live connection may run (the nonce is a parameter, shown here as "?"). */
const LIVE_READS = ["SELECT to_regclass('public._backup_scratch_probe')::text AS name", LOOK_SQL];

/** Every place a statement names the probe table that is not written as `public."..."` or `public...`. */
function unqualified(sql: string): number {
  return [...sql.matchAll(/_backup_scratch_probe/g)].filter((hit) => !/public\."?$/.test(sql.slice(0, hit.index))).length;
}

type Options = {
  /** The practice connection and the live connection reach the same database. */
  aliased?: boolean;
  /** The live database has a table of that name even though it is not the practice database's. */
  liveHasTable?: boolean;
  failCreate?: boolean;
  failInsert?: boolean;
  failDelete?: boolean;
  failDrop?: boolean;
  failConfirm?: boolean;
  failRegclass?: boolean;
  failFind?: boolean;
  /** What the table lookup answers instead of the real shape. */
  regclassAnswer?: unknown;
  findAnswer?: unknown;
  /** What the practice side's own look at its nonce answers instead of the real shape. */
  confirmAnswer?: unknown;
};

function fakes(options: Options = {}) {
  const log: string[] = [];
  const liveSql: string[] = [];
  const scratchSql: string[] = [];
  const state = { tableCreated: false, nonces: new Set<unknown>(), insertedWith: [] as unknown[], insertSql: "" };
  const sqlOf = (strings: TemplateStringsArray) => strings.join("?");

  const scratch = {
    $executeRawUnsafe: vi.fn(async (sql: string) => {
      scratchSql.push(sql);
      if (sql.startsWith("DROP")) {
        log.push(`drop:${sql}`);
        if (options.failDrop) throw new Error("drop failed SECRETPASSWORD");
        state.tableCreated = false;
        state.nonces.clear();
        return 0;
      }
      log.push(`create:${sql}`);
      if (options.failCreate) throw new Error("permission denied postgresql://u:SECRETPASSWORD@host/db");
      state.tableCreated = true;
      return 0;
    }),
    $executeRaw: vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = sqlOf(strings);
      scratchSql.push(sql);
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
    $queryRaw: vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      scratchSql.push(sqlOf(strings));
      log.push("confirm");
      if (options.failConfirm) throw new Error("confirm failed SECRETPASSWORD");
      if (options.confirmAnswer !== undefined) return options.confirmAnswer;
      return state.nonces.has(values[0]) ? [{ found: 1 }] : [];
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
  return { scratch, live, log, liveSql, scratchSql, state };
}

describe("proveScratchSeparate", () => {
  it("writes the nonce on the practice side, looks on the live side, checks its own nonce is still there, cleans up, drops the table, and calls a separate database separate", async () => {
    const f = fakes();
    const verdict = await proveScratchSeparate(f.scratch, f.live, "nonce-under-test");
    expect(verdict).toBe("separate");
    expect(f.log).toEqual([`create:${CREATE_SQL}`, "insert", "regclass", "confirm", "delete", `drop:${DROP_SQL}`]);
    expect(f.state.nonces.size).toBe(0);
    expect(f.state.tableCreated).toBe(false);
  });

  it("sends the nonce as a parameter, never inside the SQL text", async () => {
    const f = fakes({ aliased: true });
    await proveScratchSeparate(f.scratch, f.live, "nonce-under-test");
    expect(f.state.insertedWith).toEqual(["nonce-under-test"]);
    expect(f.state.insertSql).toBe(`INSERT INTO ${TABLE} (nonce) VALUES (?)`);
    for (const sql of [...f.liveSql, ...f.scratchSql]) expect(sql).not.toContain("nonce-under-test");
  });

  it("is still separate when the live database has a table of that name that does not hold the nonce", async () => {
    const f = fakes({ liveHasTable: true });
    expect(await proveScratchSeparate(f.scratch, f.live, "n1")).toBe("separate");
    expect(f.log).toEqual([`create:${CREATE_SQL}`, "insert", "regclass", "find", "confirm", "delete", `drop:${DROP_SQL}`]);
  });

  it("calls it the SAME database when the live side sees the nonce, and still cleans up and drops the table", async () => {
    const f = fakes({ aliased: true });
    expect(await proveScratchSeparate(f.scratch, f.live, "n1")).toBe("same");
    expect(f.log).toEqual([`create:${CREATE_SQL}`, "insert", "regclass", "find", "delete", `drop:${DROP_SQL}`]);
    expect(f.state.nonces.size).toBe(0);
    expect(f.state.tableCreated).toBe(false);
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

  it("names the schema in EVERY statement, on both sides, so it tests the schema the restore wipes", async () => {
    for (const options of [{}, { aliased: true }, { liveHasTable: true }, { liveHasTable: true, aliased: true }]) {
      const f = fakes(options);
      await proveScratchSeparate(f.scratch, f.live, "n1");
      const statements = [...f.scratchSql, ...f.liveSql];
      // create, insert, delete and drop on the practice side (and its own look when the live side saw nothing); at least the table lookup on the live side.
      expect(f.scratchSql.length).toBeGreaterThanOrEqual(4);
      expect(f.liveSql.length).toBeGreaterThanOrEqual(1);
      for (const sql of statements) {
        expect(sql).toMatch(/public\.("?)_backup_scratch_probe\1/);
        expect(unqualified(sql)).toBe(0);
      }
    }
  });

  it("is unproven, never separate, when the live query throws (at either step), and still cleans up and drops the table", async () => {
    for (const options of [{ failRegclass: true }, { liveHasTable: true, failFind: true }]) {
      const f = fakes(options);
      expect(await proveScratchSeparate(f.scratch, f.live, "n1")).toBe("unproven");
      expect(f.log).toContain("delete");
      expect(f.log.at(-1)).toBe(`drop:${DROP_SQL}`);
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

  it("is unproven when the practice side cannot show its own nonce again, or answers in a shape it does not understand", async () => {
    for (const options of [{ failConfirm: true }, { confirmAnswer: [] }, { confirmAnswer: "nope" }, { confirmAnswer: [{ found: 1 }, { found: 1 }] }]) {
      for (const world of [{}, { liveHasTable: true }]) {
        const f = fakes({ ...options, ...world });
        expect(await proveScratchSeparate(f.scratch, f.live, "n1")).toBe("unproven");
        expect(f.log).toContain("delete");
        expect(f.log.at(-1)).toBe(`drop:${DROP_SQL}`);
      }
    }
  });

  it("does not need the practice side's look when the live side already saw the nonce", async () => {
    const f = fakes({ aliased: true, failConfirm: true });
    expect(await proveScratchSeparate(f.scratch, f.live, "n1")).toBe("same");
    expect(f.log).not.toContain("confirm");
  });

  it("is unproven, with no live query, no cleanup and no drop, when the practice table cannot be made", async () => {
    const f = fakes({ failCreate: true });
    expect(await proveScratchSeparate(f.scratch, f.live, "n1")).toBe("unproven");
    expect(f.live.$queryRaw).not.toHaveBeenCalled();
    expect(f.log).toEqual([`create:${CREATE_SQL}`]);
  });

  it("is unproven, with no live query, when the nonce cannot be written, and still cleans up and drops the table", async () => {
    const f = fakes({ failInsert: true });
    expect(await proveScratchSeparate(f.scratch, f.live, "n1")).toBe("unproven");
    expect(f.live.$queryRaw).not.toHaveBeenCalled();
    expect(f.log).toEqual([`create:${CREATE_SQL}`, "insert", "delete", `drop:${DROP_SQL}`]);
  });

  it("keeps its verdict when the cleanup fails, and still drops the table", async () => {
    for (const [options, verdict] of [
      [{ failDelete: true }, "separate"],
      [{ failDelete: true, aliased: true }, "same"],
    ] as const) {
      const f = fakes(options);
      expect(await proveScratchSeparate(f.scratch, f.live, "n1")).toBe(verdict);
      expect(f.log.at(-1)).toBe(`drop:${DROP_SQL}`);
    }
  });

  it("drops the table after the delete, whatever the verdict", async () => {
    for (const options of [{}, { aliased: true }, { failRegclass: true }, { liveHasTable: true }]) {
      const f = fakes(options);
      await proveScratchSeparate(f.scratch, f.live, "n1");
      expect(f.log.indexOf("delete")).toBeGreaterThan(-1);
      expect(f.log.indexOf(`drop:${DROP_SQL}`)).toBeGreaterThan(f.log.indexOf("delete"));
    }
  });

  it("keeps its verdict when the drop fails, with or without a failing delete", async () => {
    for (const [options, verdict] of [
      [{ failDrop: true }, "separate"],
      [{ failDrop: true, aliased: true }, "same"],
      [{ failDrop: true, failRegclass: true }, "unproven"],
      [{ failDrop: true, failDelete: true }, "separate"],
      [{ failDrop: true, failDelete: true, aliased: true }, "same"],
    ] as const) {
      const f = fakes(options);
      expect(await proveScratchSeparate(f.scratch, f.live, "n1")).toBe(verdict);
    }
  });

  it("never throws and never returns an error's text", async () => {
    const f = fakes({ failRegclass: true, failDrop: true, failDelete: true });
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

// ---------------------------------------------------------------------------
// One in-memory database that understands schemas, so the probe is tested against a real kind of
// aliasing: two connections to the SAME database whose default schemas (search_path) differ.
// ---------------------------------------------------------------------------

type Database = { tables: Map<string, Set<unknown>> };

function database(): Database {
  return { tables: new Map() };
}

/**
 * A connection to `db` whose unqualified table names resolve to `searchPath`, like a Postgres session
 * (the pg driver honours `options=-c search_path=...` in the address). A statement that names a schema
 * uses it. `hooks.before` runs before the statement that matches, to model something else changing the
 * database at that moment.
 */
function session(db: Database, searchPath: string, hooks: { before?: (kind: "regclass" | "find") => void } = {}) {
  const keyOf = (sql: string): string => {
    const hit = sql.match(/(?:(\w+)\.)?"?_backup_scratch_probe"?/);
    if (!hit) throw new Error(`a statement this fake does not understand: ${sql}`);
    return `${hit[1] ?? searchPath}._backup_scratch_probe`;
  };
  const rowsOf = (key: string): Set<unknown> => {
    const table = db.tables.get(key);
    if (!table) throw new Error(`relation ${key} does not exist`);
    return table;
  };
  const sqlOf = (strings: TemplateStringsArray) => strings.join("?");
  return {
    $executeRawUnsafe: vi.fn(async (sql: string) => {
      const key = keyOf(sql);
      if (sql.startsWith("CREATE")) {
        if (!db.tables.has(key)) db.tables.set(key, new Set());
      } else if (sql.startsWith("DROP")) {
        db.tables.delete(key);
      } else {
        throw new Error("unexpected statement");
      }
      return 0;
    }),
    $executeRaw: vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = sqlOf(strings);
      const rows = rowsOf(keyOf(sql));
      if (sql.startsWith("INSERT")) rows.add(values[0]);
      else if (sql.startsWith("DELETE")) rows.delete(values[0]);
      else throw new Error("unexpected statement");
      return 1;
    }),
    $queryRaw: vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = sqlOf(strings);
      if (sql.includes("to_regclass")) {
        hooks.before?.("regclass");
        return [{ name: db.tables.has(keyOf(sql)) ? "_backup_scratch_probe" : null }];
      }
      hooks.before?.("find");
      return rowsOf(keyOf(sql)).has(values[0]) ? [{ found: 1 }] : [];
    }),
  };
}

describe("proveScratchSeparate against one in-memory database that has schemas", () => {
  it("refuses the SAME database even when the practice connection's default schema is not public", async () => {
    const db = database();
    db.tables.set("tenant._other", new Set()); // the other schema exists and is usable
    const scratch = session(db, "tenant");
    const live = session(db, "public");
    expect(await proveScratchSeparate(scratch, live, "n1")).toBe("same");
  });

  it("refuses the same database when the LIVE connection's default schema is not public either", async () => {
    const db = database();
    expect(await proveScratchSeparate(session(db, "public"), session(db, "tenant"), "n1")).toBe("same");
    expect(await proveScratchSeparate(session(db, "other"), session(db, "tenant"), "n1")).toBe("same");
  });

  it("refuses the same database when both connections use public", async () => {
    const db = database();
    expect(await proveScratchSeparate(session(db, "public"), session(db, "public"), "n1")).toBe("same");
  });

  it("calls two different databases separate whatever their default schemas are", async () => {
    for (const [a, b] of [
      ["public", "public"],
      ["tenant", "public"],
      ["public", "tenant"],
    ]) {
      expect(await proveScratchSeparate(session(database(), a), session(database(), b), "n1")).toBe("separate");
    }
  });

  it("leaves nothing behind in the live database when it was the same one, or in a separate one", async () => {
    const same = database();
    await proveScratchSeparate(session(same, "tenant"), session(same, "public"), "n1");
    expect([...same.tables.keys()]).toEqual([]);

    const apart = database();
    await proveScratchSeparate(session(apart, "public"), session(database(), "public"), "n1");
    expect([...apart.tables.keys()]).toEqual([]);
  });

  it("leaves a table the live database already had before the probe alone, apart from its own", async () => {
    const db = database();
    db.tables.set("public.clients", new Set(["a row"]));
    await proveScratchSeparate(session(db, "public"), session(db, "public"), "n1");
    expect([...db.tables.keys()]).toEqual(["public.clients"]);
    expect([...(db.tables.get("public.clients") ?? [])]).toEqual(["a row"]);
  });

  // Another probe finishing at the same moment drops the shared table (it cleans up after itself). That
  // must never make an aliased database look separate: our own row is gone with the table, and a probe that
  // cannot show its own row again has proved nothing.
  it("is unproven, not separate, when another probe drops the shared table between our write and the live look", async () => {
    const db = database();
    const scratch = session(db, "public");
    const live = session(db, "public", { before: (kind) => kind === "regclass" && db.tables.delete("public._backup_scratch_probe") });
    expect(await proveScratchSeparate(scratch, live, "n1")).toBe("unproven");
  });

  it("is unproven, not separate, when the shared table is dropped and made again (empty) before the live look at the nonce", async () => {
    const db = database();
    const scratch = session(db, "public");
    // The table lookup saw the table; then someone else drops it and makes a fresh, empty one.
    const live = session(db, "public", { before: (kind) => kind === "find" && db.tables.set("public._backup_scratch_probe", new Set()) });
    expect(await proveScratchSeparate(scratch, live, "n1")).toBe("unproven");
  });
});

describe("scratchRefusal still stops the plain cases before any connection exists", () => {
  it("refuses the same address, and passes a separate one", () => {
    const live = "postgresql://live_user:p@ep-live-xyz.us-east-2.aws.neon.tech/livedb";
    expect(scratchRefusal({ BACKUP_SCRATCH_DATABASE_URL: live, DATABASE_URL: live })).not.toBeNull();
    expect(scratchRefusal({ BACKUP_SCRATCH_DATABASE_URL: "postgresql://u:p@ep-scratch.us-east-2.aws.neon.tech/s", DATABASE_URL: live })).toBeNull();
  });
});
