// A small in-memory stand-in for the Sales tables, for tests that run real
// Sales code (a booking, a lead's convert) from start to finish without a
// database. It understands the parts of Prisma's query language the Sales code
// uses: equality, null, in / not / lt / lte / gt / gte / contains, AND / OR /
// NOT, a filter through a relation (`person: { emailKey }`), `select` with a
// nested relation, `orderBy` and `take`. It is a test aid, not a copy of
// Postgres: what it cannot read it throws on, so a query it does not know
// fails the test instead of passing by accident.

export type Row = Record<string, unknown>;
type Args = { where?: Row; data?: Row; select?: Row; orderBy?: Row | Row[]; take?: number };

type Relation = { table: string; kind: "one" | "many" | "reverse-one"; field: string };

/** Which delegate each relation name points at, and through which column. */
const RELATIONS: Record<string, Record<string, Relation>> = {
  salesPipeline: { stages: { table: "salesStage", kind: "many", field: "pipelineId" } },
  salesStage: { pipeline: { table: "salesPipeline", kind: "one", field: "pipelineId" } },
  salesPerson: { organization: { table: "salesOrganization", kind: "one", field: "organizationId" } },
  salesLead: {
    person: { table: "salesPerson", kind: "one", field: "personId" },
    organization: { table: "salesOrganization", kind: "one", field: "organizationId" },
  },
  salesDeal: {
    stage: { table: "salesStage", kind: "one", field: "stageId" },
    pipeline: { table: "salesPipeline", kind: "one", field: "pipelineId" },
    person: { table: "salesPerson", kind: "one", field: "personId" },
    organization: { table: "salesOrganization", kind: "one", field: "organizationId" },
    convertedFromLead: { table: "salesLead", kind: "reverse-one", field: "convertedDealId" },
    links: { table: "salesDealLink", kind: "many", field: "dealId" },
  },
  salesDealLink: { deal: { table: "salesDeal", kind: "one", field: "dealId" } },
  salesActivity: { deal: { table: "salesDeal", kind: "one", field: "dealId" } },
  salesCustomFieldValue: { field: { table: "salesCustomField", kind: "one", field: "fieldId" } },
};

const TABLES = [
  "teamMember",
  "salesPipeline",
  "salesStage",
  "salesOrganization",
  "salesPerson",
  "salesLead",
  "salesDeal",
  "salesActivity",
  "salesNote",
  "salesDealLink",
  "salesCustomField",
  "salesCustomFieldValue",
  "salesAuditLog",
] as const;
type TableName = (typeof TABLES)[number];

const isObject = (value: unknown): value is Row => value !== null && typeof value === "object" && !(value instanceof Date) && !Array.isArray(value);
const same = (a: unknown, b: unknown) => (a instanceof Date && b instanceof Date ? a.getTime() === b.getTime() : a === b);
const time = (value: unknown) => (value instanceof Date ? value.getTime() : (value as number));

export function makeFakeSalesDb() {
  const tables = Object.fromEntries(TABLES.map((name) => [name, [] as Row[]])) as Record<TableName, Row[]>;
  const counters: Record<string, number> = {};
  const locks: string[] = [];

  const relationOf = (table: string, name: string): Relation | undefined => RELATIONS[table]?.[name];

  function resolve(row: Row, relation: Relation): Row | Row[] | null {
    const target = tables[relation.table as TableName];
    if (relation.kind === "one") return target.find((candidate) => candidate.id === row[relation.field]) ?? null;
    if (relation.kind === "reverse-one") return target.find((candidate) => candidate[relation.field] === row.id) ?? null;
    return target.filter((candidate) => candidate[relation.field] === row.id);
  }

  function matchValue(actual: unknown, expected: unknown): boolean {
    if (expected === null) return actual === null || actual === undefined;
    if (isObject(expected)) {
      return Object.entries(expected).every(([op, operand]) => {
        switch (op) {
          case "equals":
            return typeof actual === "string" && typeof operand === "string" && (expected.mode === "insensitive" ? actual.toLowerCase() === operand.toLowerCase() : actual === operand);
          case "mode":
            return true;
          case "not":
            return !matchValue(actual, operand);
          case "in":
            return (operand as unknown[]).some((item) => same(item, actual));
          case "lt":
            return actual !== null && actual !== undefined && time(actual) < time(operand);
          case "lte":
            return actual !== null && actual !== undefined && time(actual) <= time(operand);
          case "gt":
            return actual !== null && actual !== undefined && time(actual) > time(operand);
          case "gte":
            return actual !== null && actual !== undefined && time(actual) >= time(operand);
          default:
            throw new Error(`The fake database does not know the filter "${op}".`);
        }
      });
    }
    return same(actual === undefined ? null : actual, expected);
  }

  function matches(table: string, row: Row, where: Row | undefined): boolean {
    if (!where) return true;
    return Object.entries(where).every(([key, expected]) => {
      if (key === "AND") return (expected as Row[]).every((branch) => matches(table, row, branch));
      if (key === "OR") return (expected as Row[]).some((branch) => matches(table, row, branch));
      if (key === "NOT") return !matches(table, row, expected as Row);
      const relation = relationOf(table, key);
      if (relation) {
        const found = resolve(row, relation);
        if (expected === null) return found === null;
        if (Array.isArray(found)) throw new Error("The fake database cannot filter on a list relation.");
        return found !== null && matches(relation.table, found, expected as Row);
      }
      return matchValue(row[key], expected);
    });
  }

  function project(table: string, row: Row, select: Row | undefined): Row {
    if (!select) return { ...row };
    const out: Row = {};
    for (const [key, value] of Object.entries(select)) {
      if (value === false) continue;
      const relation = relationOf(table, key);
      if (!relation) {
        out[key] = row[key] === undefined ? null : row[key];
        continue;
      }
      const found = resolve(row, relation);
      const sub = isObject(value) ? (value as Args) : {};
      if (Array.isArray(found)) {
        out[key] = sorted(found.filter((candidate) => matches(relation.table, candidate, sub.where)), sub.orderBy).map((candidate) =>
          project(relation.table, candidate, sub.select),
        );
      } else {
        out[key] = found ? project(relation.table, found, sub.select) : null;
      }
    }
    return out;
  }

  function sorted(rows: Row[], orderBy: Args["orderBy"]): Row[] {
    if (!orderBy) return rows;
    const keys = (Array.isArray(orderBy) ? orderBy : [orderBy]).flatMap((entry) => Object.entries(entry));
    return [...rows].sort((a, b) => {
      for (const [key, direction] of keys) {
        const av = a[key] instanceof Date ? (a[key] as Date).getTime() : (a[key] as number | string);
        const bv = b[key] instanceof Date ? (b[key] as Date).getTime() : (b[key] as number | string);
        if (av === bv) continue;
        return (av < bv ? -1 : 1) * (direction === "desc" ? -1 : 1);
      }
      return 0;
    });
  }

  const DEFAULTS: Partial<Record<TableName, () => Row>> = {
    salesLead: () => ({ status: "OPEN", archivedAt: null, convertedDealId: null, ghlContactId: null }),
    salesDeal: () => ({ status: "OPEN", archivedAt: null, valueCents: 0, mrrCents: 0 }),
    salesActivity: () => ({ doneAt: null, archivedAt: null, ghlAppointmentId: null, note: null, dealId: null, leadId: null, personId: null }),
    salesPerson: () => ({ archivedAt: null, mergedIntoId: null }),
    salesOrganization: () => ({ archivedAt: null, mergedIntoId: null }),
    salesNote: () => ({ archivedAt: null, dealId: null, leadId: null }),
  };

  function delegate(name: TableName) {
    const rows = tables[name];
    const select = (rowsIn: Row[], args: Args) => sorted(rowsIn, args.orderBy).slice(0, args.take ?? rowsIn.length).map((row) => project(name, row, args.select));
    const unique = (where: Row | undefined) => {
      if (!where) return undefined;
      const [[key, value]] = Object.entries(where);
      if (Object.keys(where).length !== 1) throw new Error("The fake database reads only one unique field at a time.");
      return rows.find((row) => same(row[key], value));
    };
    const update = (row: Row, data: Row) => {
      for (const [key, value] of Object.entries(data)) row[key] = value;
      row.updatedAt = new Date();
    };
    return {
      findMany: async (args: Args = {}) => select(rows.filter((row) => matches(name, row, args.where)), args),
      findFirst: async (args: Args = {}) => select(rows.filter((row) => matches(name, row, args.where)), { ...args, take: 1 })[0] ?? null,
      findUnique: async (args: Args) => {
        const row = unique(args.where);
        return row ? project(name, row, args.select) : null;
      },
      count: async (args: Args = {}) => rows.filter((row) => matches(name, row, args.where)).length,
      create: async (args: Args) => {
        const data = args.data as Row;
        counters[name] = (counters[name] ?? 0) + 1;
        const row: Row = { id: `${name}-${counters[name]}`, createdAt: new Date(), updatedAt: new Date(), ...DEFAULTS[name]?.(), ...data };
        if (name === "salesActivity" && row.ghlAppointmentId && rows.some((other) => other.ghlAppointmentId === row.ghlAppointmentId)) {
          throw Object.assign(new Error("Unique constraint failed on the fields: (`ghlAppointmentId`)"), { code: "P2002" });
        }
        rows.push(row);
        return project(name, row, args.select);
      },
      update: async (args: Args) => {
        const row = unique(args.where);
        if (!row) throw new Error("Record to update not found.");
        update(row, args.data as Row);
        return project(name, row, args.select);
      },
      deleteMany: async (args: Args = {}) => {
        const hit = rows.filter((row) => matches(name, row, args.where));
        for (const row of hit) rows.splice(rows.indexOf(row), 1);
        return { count: hit.length };
      },
      updateMany: async (args: Args) => {
        const hit = rows.filter((row) => matches(name, row, args.where));
        for (const row of hit) update(row, args.data as Row);
        return { count: hit.length };
      },
      updateManyAndReturn: async (args: Args) => {
        const hit = rows.filter((row) => matches(name, row, args.where));
        for (const row of hit) update(row, args.data as Row);
        return hit.map((row) => project(name, row, args.select));
      },
    };
  }

  const db = {
    ...(Object.fromEntries(TABLES.map((name) => [name, delegate(name)])) as Record<TableName, ReturnType<typeof delegate>>),
    $executeRaw: async (_strings: TemplateStringsArray, ...values: unknown[]) => {
      locks.push(String(values[0]));
      return 0;
    },
  };

  /** Adds a ready-made row to a table (ids are the caller's), with the table's defaults filled in. */
  function seed(name: TableName, row: Row): Row {
    const full: Row = { createdAt: new Date("2026-11-01T12:00:00Z"), updatedAt: new Date("2026-11-01T12:00:00Z"), ...DEFAULTS[name]?.(), ...row };
    tables[name].push(full);
    return full;
  }

  return { db, tables, locks, seed };
}

export type FakeSalesDb = ReturnType<typeof makeFakeSalesDb>;
