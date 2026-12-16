import { beforeEach, describe, expect, it, vi } from "vitest";

// F3: booking a later mailing closes the earlier cards' open "Build the next
// mailing plan" task (the delivery mockup: "Booking the next mailing closes
// this"). resetInHomeWeekChecks runs inside setDealField's transaction; here it
// runs against a small fake transaction that keeps its rows and reads the
// query's where the way Postgres would, so what is archived is checked by value.
// F6: an archived In-Home Week field is ignored by every in-home lookup.

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));

type Row = Record<string, unknown>;
type Where = Record<string, unknown>;

// Jan 10 2027, 10 AM Eastern: Mar 21 is 70 days away, so card 2's own rule makes nothing.
const now = new Date("2027-01-10T15:00:00Z");

const state = {
  deals: [] as Row[],
  activities: [] as Row[],
  audits: [] as Row[],
  locks: [] as string[],
};

const card = (id: string, extra: Row = {}): Row => ({
  id,
  organizationId: "lumos",
  status: "OPEN",
  archivedAt: null,
  pipelineKey: "client-delivery",
  inHomeWeek: null,
  fieldArchived: false,
  ...extra,
});
const task = (id: string, dealId: string, extra: Row = {}): Row => ({
  id,
  dealId,
  type: "TASK",
  subject: "Build the next mailing plan",
  createdBy: "rule:next-plan",
  doneAt: null,
  archivedAt: null,
  ...extra,
});

/** A card's In-Home Week value matches `{ field: {...}, value: {...} }`; a field filter without archivedAt also matches an archived field. */
function inHomeMatches(d: Row, some: { field: Where; value: { lt?: string; gt?: string } }): boolean {
  if (some.field.key !== "in-home-week" || some.field.entity !== "DEAL") return false;
  if (d.fieldArchived && some.field.archivedAt === null) return false;
  return typeof d.inHomeWeek === "string" && compare(d, some.value);
}
function compare(d: Row, value: { lt?: string; gt?: string }): boolean {
  const date = d.inHomeWeek as string;
  return (value.lt === undefined || date < value.lt) && (value.gt === undefined || date > value.gt);
}
/** The deal filter as Prisma would apply it: organization, not this card, open Client Delivery, and the in-home test. */
function dealMatches(d: Row, where: Where): boolean {
  const pipeline = where.pipeline as Where;
  const some = (where.customValues as { some: { field: Where; value: { lt?: string; gt?: string } } }).some;
  return (
    d.organizationId === where.organizationId &&
    d.id !== (where.id as { not: string }).not &&
    d.status === where.status &&
    d.archivedAt === where.archivedAt &&
    d.pipelineKey === pipeline.key &&
    inHomeMatches(d, some)
  );
}

const tx = {
  $executeRaw: vi.fn(async (_strings: TemplateStringsArray, name: string) => {
    state.locks.push(name);
    return 0;
  }),
  salesDeal: {
    findFirst: vi.fn(async ({ where }: { where: Where }) => {
      const hit = state.deals.find((d) => dealMatches(d, where));
      return hit ? { id: hit.id } : null;
    }),
  },
  salesActivity: {
    findMany: vi.fn(async ({ where }: { where: Where }) => {
      if (where.deal !== undefined) {
        // The earlier cards' open plan tasks.
        return state.activities
          .filter(
            (a) =>
              a.createdBy === where.createdBy &&
              a.doneAt === where.doneAt &&
              a.archivedAt === where.archivedAt &&
              state.deals.some((d) => d.id === a.dealId && dealMatches(d, where.deal as Where)),
          )
          .map((a) => ({ id: a.id, dealId: a.dealId, type: a.type, subject: a.subject }));
      }
      const createdBy = where.createdBy as { in: string[] } | undefined;
      const or = where.OR as Row[] | undefined;
      return state.activities.filter(
        (a) =>
          a.dealId === where.dealId &&
          a.archivedAt === where.archivedAt &&
          (createdBy === undefined || createdBy.in.includes(a.createdBy as string)) &&
          (!("doneAt" in where) || a.doneAt === where.doneAt) &&
          (!or || or.some((o) => ("doneAt" in o ? a.doneAt === o.doneAt : a.createdBy === o.createdBy))),
      );
    }),
    updateMany: vi.fn(async ({ where, data }: { where: Where; data: Row }) => {
      const ids = (where.id as { in: string[] }).in;
      let count = 0;
      state.activities = state.activities.map((a) => {
        if (!ids.includes(a.id as string) || a.doneAt !== where.doneAt || a.archivedAt !== where.archivedAt) return a;
        count += 1;
        return { ...a, ...data };
      });
      return { count };
    }),
    create: vi.fn(async ({ data }: { data: Row }) => {
      state.activities.push({ id: "act-new", doneAt: null, archivedAt: null, ...data });
      return { id: "act-new" };
    }),
  },
  salesAuditLog: {
    create: vi.fn(async ({ data }: { data: Row }) => {
      state.audits.push(data);
      return { id: `audit-${state.audits.length}` };
    }),
  },
  ghlSyncOutbox: { create: vi.fn() },
};

const { resetInHomeWeekChecks } = await import("@/lib/sales/delivery-check");

const reset = (id: string, inHomeWeek: string | null, extra: Partial<{ organizationId: string | null; isOpen: boolean }> = {}) => {
  const row = state.deals.find((d) => d.id === id)!;
  row.inHomeWeek = inHomeWeek;
  return resetInHomeWeekChecks(
    tx as never,
    { id, ownerId: "robert", organizationId: (row.organizationId as string | null) ?? null, isOpen: true, ...extra },
    inHomeWeek,
    now,
  );
};
const archived = () => state.activities.filter((a) => a.archivedAt !== null).map((a) => a.id);

beforeEach(() => {
  for (const delegate of Object.values(tx)) {
    if (typeof delegate === "function") delegate.mockClear();
    else for (const fn of Object.values(delegate)) fn.mockClear();
  }
  // Three Lumos cards, as in the go-live set: card 1 already has its open plan task.
  state.deals = [
    card("lumos-1", { inHomeWeek: "2027-02-07" }),
    card("lumos-2", { inHomeWeek: null }),
    card("lumos-3", { inHomeWeek: null }),
  ];
  state.activities = [task("plan-1", "lumos-1")];
  state.audits = [];
  state.locks = [];
});

describe("resetInHomeWeekChecks: booking a later mailing (F3)", () => {
  it("setting card 2 to 2027-03-21 archives card 1's open plan task, with a rule history row on card 1", async () => {
    await reset("lumos-2", "2027-03-21");

    expect(archived()).toEqual(["plan-1"]);
    expect(state.activities.find((a) => a.id === "plan-1")?.archivedAt).toEqual(now);
    const removed = state.audits.filter((row) => row.action === "activity_removed");
    expect(removed).toHaveLength(1);
    expect(removed[0]).toMatchObject({
      entityType: "SalesDeal",
      entityId: "lumos-1",
      action: "activity_removed",
      actorType: "SYSTEM",
      before: { activityId: "plan-1", type: "TASK", subject: "Build the next mailing plan" },
    });
  });

  it("asks for exactly the earlier open cards' open plan tasks", async () => {
    await reset("lumos-2", "2027-03-21");

    const call = tx.salesActivity.findMany.mock.calls.find(([args]) => args.where.deal !== undefined);
    expect(call?.[0]).toEqual({
      where: {
        createdBy: "rule:next-plan",
        doneAt: null,
        archivedAt: null,
        deal: {
          organizationId: "lumos",
          id: { not: "lumos-2" },
          status: "OPEN",
          archivedAt: null,
          pipeline: { key: "client-delivery", archivedAt: null },
          customValues: { some: { field: { key: "in-home-week", entity: "DEAL", archivedAt: null }, value: { lt: "2027-03-21" } } },
        },
      },
      select: { id: true, dealId: true, type: true, subject: true },
    });
  });

  it("leaves a sibling on a later or the same date alone", async () => {
    state.deals.push(card("later", { inHomeWeek: "2027-04-25" }), card("same", { inHomeWeek: "2027-03-21" }));
    state.activities.push(task("plan-later", "later"), task("plan-same", "same"));

    await reset("lumos-2", "2027-03-21");

    expect(archived()).toEqual(["plan-1"]);
  });

  it("leaves a WON, LOST or archived sibling, another pipeline's card and another organization's card alone", async () => {
    state.deals.push(
      card("won", { inHomeWeek: "2027-02-01", status: "WON" }),
      card("lost", { inHomeWeek: "2027-02-01", status: "LOST" }),
      card("gone", { inHomeWeek: "2027-02-01", archivedAt: new Date("2027-01-01T15:00:00Z") }),
      card("consulting", { inHomeWeek: "2027-02-01", pipelineKey: "consulting-delivery" }),
      card("other", { inHomeWeek: "2027-02-01", organizationId: "elsewhere" }),
    );
    state.activities.push(
      task("plan-won", "won"),
      task("plan-lost", "lost"),
      task("plan-gone", "gone"),
      task("plan-consulting", "consulting"),
      task("plan-other", "other"),
    );

    await reset("lumos-2", "2027-03-21");

    expect(archived()).toEqual(["plan-1"]);
  });

  it("leaves card 1's other activities alone: a person's task, a finished plan task, the missing-date task", async () => {
    state.activities.push(
      task("call", "lumos-1", { type: "CALL", subject: "Call Dana", createdBy: "robert" }),
      task("plan-done", "lumos-1", { doneAt: new Date("2027-01-05T15:00:00Z") }),
      task("nodate", "lumos-1", { subject: "Add the in-home date", createdBy: "rule:in-home-week-missing" }),
    );

    await reset("lumos-2", "2027-03-21");

    expect(archived()).toEqual(["plan-1"]);
  });

  it("closes nothing on siblings when the date is cleared", async () => {
    await reset("lumos-2", null);

    expect(archived()).toEqual([]);
    expect(tx.salesActivity.findMany.mock.calls.some(([args]) => args.where.deal !== undefined)).toBe(false);
  });

  it("closes nothing on siblings when the edited card is not open", async () => {
    await reset("lumos-2", "2027-03-21", { isOpen: false });

    expect(archived()).toEqual([]);
  });

  it("a card without an organization behaves as before: no organization lock, no sibling look", async () => {
    state.deals = [card("solo-1", { organizationId: null, inHomeWeek: "2027-02-07" }), card("solo-2", { organizationId: null })];
    state.activities = [task("plan-solo", "solo-1")];

    await reset("solo-2", "2027-03-21");

    expect(archived()).toEqual([]);
    expect(state.locks).toEqual(["delivery-check:solo-2"]);
    expect(tx.salesActivity.findMany.mock.calls.some(([args]) => args.where.deal !== undefined)).toBe(false);
  });

  it("takes the organization's lock first, then the card's, before reading anything", async () => {
    await reset("lumos-2", "2027-03-21");

    expect(state.locks.slice(0, 2)).toEqual(["delivery-org:lumos", "delivery-check:lumos-2"]);
    const secondLock = tx.$executeRaw.mock.invocationCallOrder[1];
    expect(secondLock).toBeLessThan(tx.salesActivity.findMany.mock.invocationCallOrder[0]);
  });
});

describe("in-home lookups ignore an archived In-Home Week field (F6)", () => {
  it("a sibling whose date lives on an archived field does not count as an earlier mailing", async () => {
    state.deals[0].fieldArchived = true;

    await reset("lumos-2", "2027-03-21");

    expect(archived()).toEqual([]);
  });

  it("nor as a later mailing: the plan task is still made", async () => {
    // Card 2 is within 60 days; card 3's later date sits on an archived field.
    state.deals[2].inHomeWeek = "2027-04-25";
    state.deals[2].fieldArchived = true;

    await reset("lumos-2", "2027-02-20");

    expect(tx.salesActivity.create).toHaveBeenCalledTimes(1);
    const later = tx.salesDeal.findFirst.mock.calls[0][0].where as Where;
    expect((later.customValues as { some: { field: Where } }).some.field).toEqual({ key: "in-home-week", entity: "DEAL", archivedAt: null });
  });
});
