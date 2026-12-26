import { beforeEach, describe, expect, it, vi } from "vitest";

import type { SalesActor } from "@/lib/sales/access";

// The two demo cleanups against a fake database that, like the real one,
// refuses to delete a deal or lead another row still points at
// (onDelete: Restrict) and undoes everything when a transaction fails.

vi.mock("server-only", () => ({}));

type Row = Record<string, unknown>;
type Args = { where?: Row };

const CHILDREN = ["hotListEntry", "salesCustomFieldValue", "salesNote", "salesFile", "salesActivity"] as const;
const TABLES = ["salesDeal", "salesLead", "salesPerson", "salesOrganization", ...CHILDREN] as const;
type Table = (typeof TABLES)[number];
let db: Record<Table, Row[]>;

const RELATION: Record<string, Table> = { deals: "salesDeal", leads: "salesLead", people: "salesPerson", activities: "salesActivity", notes: "salesNote", files: "salesFile" };

function matches(table: Table, row: Row, where: Row = {}): boolean {
  return Object.entries(where).every(([key, condition]) => {
    if (key === "OR") return (condition as Row[]).some((branch) => matches(table, row, branch));
    if (condition !== null && typeof condition === "object") {
      const c = condition as Row;
      if ("in" in c) return (c.in as unknown[]).includes(row[key]);
      if ("startsWith" in c) return String(row[key] ?? "").startsWith(c.startsWith as string);
      if ("none" in c) {
        const column = table === "salesPerson" ? "personId" : "organizationId";
        return key === "history" || !db[RELATION[key]].some((child) => child[column] === row.id);
      }
    }
    return row[key] === condition;
  });
}

const delegate = (table: Table) => ({
  findMany: async ({ where }: Args = {}) => db[table].filter((row) => matches(table, row, where)),
  deleteMany: async ({ where }: Args = {}) => {
    const going = db[table].filter((row) => matches(table, row, where));
    const column = table === "salesDeal" ? "dealId" : table === "salesLead" ? "leadId" : null;
    if (column && CHILDREN.some((child) => db[child].some((row) => going.some((gone) => gone.id === row[column])))) {
      throw new Error("Foreign key constraint violated");
    }
    db[table] = db[table].filter((row) => !going.includes(row));
    return { count: going.length };
  },
});

const prismaFake = {
  ...Object.fromEntries(TABLES.map((table) => [table, delegate(table)])),
  $transaction: async (run: (tx: unknown) => Promise<unknown>) => {
    const before = structuredClone(db);
    try {
      return await run(prismaFake);
    } catch (error) {
      db = before;
      throw error;
    }
  },
} as Record<string, unknown>;
vi.mock("@/lib/prisma", () => ({ prisma: prismaFake }));

const { removeDemoData } = await import("@/lib/sales/demo-clean");
const { clearDemoHotEntries } = await import("@/lib/sales/hot-100/demo");

const admin: SalesActor = { userId: "a", isAdmin: true, seesAllDeals: true, via: "user" };
const ids = (table: Table) => db[table].map((row) => row.id);

beforeEach(() => {
  db = Object.fromEntries(TABLES.map((table) => [table, []])) as unknown as Record<Table, Row[]>;
});

describe("Settings > Demo data > Remove", () => {
  it("removes TEST deals and leads that are, or once were, on a Hot 100", async () => {
    db.salesDeal = [{ id: "d1", title: "TEST Maple Grove", personId: null, organizationId: null }, { id: "real", title: "Real deal" }];
    db.salesLead = [{ id: "l1", title: "TEST Lead", personId: null, organizationId: null, convertedDealId: null }];
    db.hotListEntry = [
      { id: "h1", userId: "a", dealId: "d1", leadId: null, droppedAt: new Date() },
      { id: "h2", userId: "b", dealId: null, leadId: "l1", droppedAt: null },
      { id: "h3", userId: "b", dealId: "real", leadId: null, droppedAt: null },
    ];
    const summary = await removeDemoData();
    expect(summary.removed).toMatchObject({ deals: 1, leads: 1 });
    expect(ids("salesDeal")).toEqual(["real"]);
    expect(ids("salesLead")).toEqual([]);
    expect(ids("hotListEntry")).toEqual(["h3"]);
  });

  it("a dry run touches no Hot 100 row", async () => {
    db.salesDeal = [{ id: "d1", title: "TEST Maple Grove", personId: null, organizationId: null }];
    db.hotListEntry = [{ id: "h1", userId: "a", dealId: "d1", leadId: null }];
    await removeDemoData({ dryRun: true });
    expect(ids("hotListEntry")).toEqual(["h1"]);
  });
});

describe("Hot 100 > Clear demo", () => {
  const demoDeal = {
    id: "d1",
    ownerId: "a",
    title: "DEMO: Lighthouse Dental — 3 locations launch",
    personId: "p1",
    organizationId: "o1",
  };

  beforeEach(() => {
    db.salesOrganization = [{ id: "o1", name: "DEMO: Lighthouse Dental Group" }];
    db.salesPerson = [{ id: "p1", name: "DEMO: Priya Shah", organizationId: "o1" }];
  });

  it("never touches a real deal somebody titled DEMO: themselves", async () => {
    db.salesDeal = [demoDeal, { id: "real", ownerId: "a", title: "DEMO: Smith Dental", personId: null, organizationId: null }];
    db.salesActivity = [{ id: "act", dealId: "real" }];
    expect(await clearDemoHotEntries(admin)).toEqual({ removedDeals: 1 });
    expect(ids("salesDeal")).toEqual(["real"]);
    expect(ids("salesActivity")).toEqual(["act"]);
    expect(ids("salesPerson")).toEqual([]);
    expect(ids("salesOrganization")).toEqual([]);
  });

  it("works when people added to a demo deal: a note, a field value, a file, another person's Hot 100 row", async () => {
    db.salesDeal = [demoDeal];
    for (const child of CHILDREN) db[child] = [{ id: child, dealId: "d1", leadId: null, userId: "someone-else" }];
    expect(await clearDemoHotEntries(admin)).toEqual({ removedDeals: 1 });
    for (const child of CHILDREN) expect(ids(child), child).toEqual([]);
  });

  it("keeps a demo person or practice something else still uses", async () => {
    db.salesDeal = [demoDeal, { id: "real", ownerId: "b", title: "Real", personId: "p1", organizationId: "o1" }];
    await clearDemoHotEntries(admin);
    expect(ids("salesPerson")).toEqual(["p1"]);
    expect(ids("salesOrganization")).toEqual(["o1"]);
  });
});
