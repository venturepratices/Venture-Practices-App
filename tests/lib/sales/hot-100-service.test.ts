import { beforeEach, describe, expect, it, vi } from "vitest";

import type { SalesActor } from "@/lib/sales/access";

// The Hot 100 list against a small fake database: an entry counts only while its
// deal or lead is still there and still visible to its person, and "Do it"
// writes its history row. Nothing here reaches a real database or session.

vi.mock("server-only", () => ({}));
vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));

type Row = Record<string, unknown>;

const NOW = new Date("2026-12-23T15:00:00Z");
const rep: SalesActor = { userId: "r", isAdmin: false, seesAllDeals: false, via: "user" };
const seesAll: SalesActor = { ...rep, seesAllDeals: true };
const admin: SalesActor = { userId: "r", isAdmin: true, seesAllDeals: true, via: "user" };

const state = { deals: [] as Row[], leads: [] as Row[], entries: [] as Row[], activities: [] as Row[], audits: [] as Row[] };

const isPlain = (value: unknown): value is Row => value !== null && typeof value === "object" && !(value instanceof Date);

/** Equality, `not`, `gte`, `OR`, and a filter through an entry's deal or lead. */
function matches(row: Row, where: Row): boolean {
  return Object.entries(where).every(([key, condition]) => {
    if (key === "OR") return (condition as Row[]).some((branch) => matches(row, branch));
    if (key === "deal" || key === "lead") {
      const parent = (key === "deal" ? state.deals : state.leads).find((r) => r.id === row[`${key}Id`]);
      return parent !== undefined && matches(parent, condition as Row);
    }
    if (isPlain(condition) && "not" in condition) return row[key] !== condition.not;
    if (isPlain(condition) && "gte" in condition) return row[key] != null && (row[key] as Date) >= (condition.gte as Date);
    return row[key] === condition;
  });
}

type Args = { where: Row; data: Row };
const prismaFake = {
  teamMember: { findUnique: vi.fn(async () => ({ salesSeesAllDeals: false })) },
  salesDeal: { findFirst: async ({ where }: Args) => state.deals.find((r) => matches(r, where)) ?? null },
  salesLead: { findFirst: async ({ where }: Args) => state.leads.find((r) => matches(r, where)) ?? null },
  hotListEntry: {
    findMany: async ({ where }: Args) => state.entries.filter((r) => matches(r, where)),
    findFirst: async ({ where }: Args) => state.entries.find((r) => matches(r, where)) ?? null,
    count: async ({ where }: Args) => state.entries.filter((r) => matches(r, where)).length,
    aggregate: async () => ({ _max: { rank: state.entries.length } }),
    create: async ({ data }: Args) => {
      const row = { id: `new${state.entries.length}`, droppedAt: null, ...data };
      state.entries.push(row);
      return row;
    },
    update: async ({ where, data }: Args) => Object.assign(state.entries.find((r) => r.id === where.id)!, data),
  },
  salesActivity: {
    create: async ({ data }: Args) => {
      state.activities.push(data);
      return { id: "act1" };
    },
  },
  salesAuditLog: {
    create: async ({ data }: Args) => {
      state.audits.push(data);
      return {};
    },
  },
  $transaction: async (run: (tx: unknown) => Promise<unknown>) => run(prismaFake),
};
vi.mock("@/lib/prisma", () => ({ prisma: prismaFake }));

const { addHotEntry, countHotEntries, getMondayPinnedIds, HOT_CAP, listHotEntries, patchHotEntry, recordDoIt } = await import(
  "@/lib/sales/hot-100/service"
);

const deal = (id: string, extra: Row = {}): Row => ({ id, ownerId: "r", archivedAt: null, ...extra });
const entry = (id: string, extra: Row = {}): Row => ({
  id,
  userId: "r",
  dealId: null,
  leadId: null,
  droppedAt: null,
  pinnedForWeekAt: null,
  rank: 1,
  ...extra,
});
const ids = (rows: { id: string }[]) => rows.map((row) => row.id);

beforeEach(() => {
  state.deals = [
    deal("mine"),
    deal("deleted", { archivedAt: NOW }),
    deal("someone-elses", { ownerId: "x" }),
  ];
  state.leads = [deal("my-lead"), deal("deleted-lead", { archivedAt: NOW })];
  state.entries = [
    entry("e-mine", { dealId: "mine" }),
    entry("e-deleted", { dealId: "deleted" }),
    entry("e-other", { dealId: "someone-elses" }),
    entry("e-lead", { leadId: "my-lead" }),
    entry("e-deleted-lead", { leadId: "deleted-lead" }),
    entry("e-dropped", { dealId: "mine", droppedAt: NOW }),
    entry("e-not-my-list", { dealId: "mine", userId: "x" }),
  ];
  state.activities = [];
  state.audits = [];
});

describe("what is on the list", () => {
  it("leaves out deleted records, and for a see-own rep the deals of others", async () => {
    expect(ids(await listHotEntries(rep))).toEqual(["e-mine", "e-lead"]);
    expect(ids(await listHotEntries(seesAll))).toEqual(["e-mine", "e-other", "e-lead"]);
    expect(ids(await listHotEntries(admin))).toEqual(["e-mine", "e-other", "e-lead"]);
  });

  it("the sidebar count is the number of rows the list shows", async () => {
    expect(await countHotEntries({ userId: "r", isAdmin: false })).toBe(2);
    prismaFake.teamMember.findUnique.mockResolvedValueOnce({ salesSeesAllDeals: true });
    expect(await countHotEntries({ userId: "r", isAdmin: false })).toBe(3);
    expect(await countHotEntries({ userId: "r", isAdmin: true })).toBe(3);
  });

  it("hidden entries keep their row", async () => {
    await listHotEntries(rep);
    expect(state.entries).toHaveLength(7);
  });
});

describe("adding", () => {
  it("refuses a deal the person may not see, or a deleted one", async () => {
    state.entries = [];
    expect(await addHotEntry(rep, { dealId: "someone-elses" }, NOW)).toEqual({ ok: false, code: "NOT_FOUND" });
    expect(await addHotEntry(rep, { dealId: "deleted" }, NOW)).toEqual({ ok: false, code: "NOT_FOUND" });
    expect(await addHotEntry(rep, { leadId: "deleted-lead" }, NOW)).toEqual({ ok: false, code: "NOT_FOUND" });
    expect(await addHotEntry(seesAll, { dealId: "someone-elses" }, NOW)).toMatchObject({ ok: true });
  });

  it("entries on deleted deals do not use up the 100 slots", async () => {
    state.entries = Array.from({ length: HOT_CAP }, (_, i) => entry(`e${i}`, { dealId: i === 0 ? "deleted" : "other" }));
    state.deals.push(deal("other"));
    expect(await addHotEntry(rep, { dealId: "mine" }, NOW)).toMatchObject({ ok: true });
    expect(await addHotEntry(rep, { leadId: "my-lead" }, NOW)).toEqual({ ok: false, code: "FULL" });
  });
});

describe("Monday picks", () => {
  it("a pick on a deleted deal does not block a new one", async () => {
    for (const id of ["e-deleted", "e-deleted-lead", "e-other"]) state.entries.find((e) => e.id === id)!.pinnedForWeekAt = NOW;
    expect(await getMondayPinnedIds(rep, NOW)).toEqual([]);
    expect(await patchHotEntry(rep, "e-mine", { pinnedForWeek: true }, NOW)).toMatchObject({ ok: true });
    expect(await getMondayPinnedIds(rep, NOW)).toEqual(["e-mine"]);
  });
});

describe("Do it", () => {
  it("writes the finished task and its history row on a deal", async () => {
    expect(await recordDoIt(rep, "e-mine", { ipAddress: "1.2.3.4" }, NOW)).toEqual({ ok: true, activityId: "act1" });
    expect(state.activities).toEqual([expect.objectContaining({ dealId: "mine", leadId: null, ownerId: "r", doneAt: NOW })]);
    expect(state.audits).toEqual([
      expect.objectContaining({
        entityType: "SalesDeal",
        entityId: "mine",
        action: "activity_done",
        actorId: "r",
        ipAddress: "1.2.3.4",
        after: { activityId: "act1", type: "TASK", subject: "Hot 100: next action done" },
      }),
    ]);
  });

  it("writes a lead's history row against the lead", async () => {
    await recordDoIt(rep, "e-lead", {}, NOW);
    expect(state.audits).toEqual([expect.objectContaining({ entityType: "SalesLead", entityId: "my-lead", action: "activity_done" })]);
  });

  it("still lets a rep who sees everyone's deals work another rep's deal on their own list", async () => {
    expect(await recordDoIt(seesAll, "e-other", {}, NOW)).toMatchObject({ ok: true });
  });

  it.each(["e-deleted", "e-deleted-lead", "e-other", "e-dropped", "e-not-my-list"])("writes nothing for %s", async (id) => {
    expect(await recordDoIt(rep, id, {}, NOW)).toEqual({ ok: false, code: "NOT_FOUND" });
    expect(state.activities).toEqual([]);
    expect(state.audits).toEqual([]);
  });
});
