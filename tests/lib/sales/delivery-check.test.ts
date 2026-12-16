import { beforeEach, describe, expect, it, vi } from "vitest";

// Robert's next-plan rule on Client Delivery cards (build brief item 7):
// In-Home Week is the last scheduled mailing date. Once it is 60 days away (or
// has passed) with nothing planned after it, the card gets a "Build the next
// mailing plan" task; with no date and no next step it gets an "Add the
// in-home date" task due in a week. Run against a small fake database that
// keeps its rows, so a second run proves the check is idempotent.

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));

type Row = Record<string, unknown>;
type Args = { where: Row; data?: Row; select?: Row; [key: string]: unknown };

// 10 AM Eastern on Wednesday Dec 16 2026.
const now = new Date("2026-12-16T15:00:00Z");

const state = {
  /** inHomeWeek / valueUpdatedAt stand for the deal's In-Home Week custom value. */
  deals: [] as Row[],
  activities: [] as Row[],
  audits: [] as Row[],
  /** Deal ids whose transaction blows up, to prove one bad deal does not stop the rest. */
  failing: new Set<string>(),
  /** Hides rows from the batched activity read, so only the in-transaction re-check can see them. */
  hideFromBatch: false,
  /** Hides sibling cards from the batched read, so only the in-transaction re-check can see them. */
  hideSiblingsFromBatch: false,
  /** How many page reads of the cards so far, and what happens just before the second one. */
  pageReads: 0,
  betweenPages: null as (() => void) | null,
};

const SET_ON = new Date("2026-12-01T15:00:00Z");
const deal = (id: string, extra: Row = {}): Row => ({
  id,
  ownerId: "robert",
  organizationId: null,
  status: "OPEN",
  archivedAt: null,
  pipelineKey: "client-delivery",
  ownerIsMember: true,
  inHomeWeek: null,
  valueUpdatedAt: SET_ON,
  ...extra,
});
const activity = (id: string, dealId: string, extra: Row = {}): Row => ({
  id,
  dealId,
  type: "TASK",
  subject: "Something",
  createdBy: "robert",
  doneAt: null,
  archivedAt: null,
  ...extra,
});

const eligible = (d: Row, where: Row) =>
  d.status === where.status &&
  d.archivedAt === where.archivedAt &&
  d.pipelineKey === (where.pipeline as { key: string }).key &&
  (where.owner === undefined || d.ownerIsMember === true);
/** A card another mailing of the same organization could be: open, unarchived, Client Delivery. */
const isOpenDeliveryCard = (d: Row) => d.status === "OPEN" && d.archivedAt === null && d.pipelineKey === "client-delivery";
const shape = (d: Row) => ({
  id: d.id,
  ownerId: d.ownerId,
  organizationId: d.organizationId,
  customValues: d.inHomeWeek === null ? [] : [{ value: d.inHomeWeek, updatedAt: d.valueUpdatedAt }],
});

const db = {
  salesDeal: {
    findMany: vi.fn(async (args: Args) => {
      if (args.where.organizationId !== undefined) {
        // The batched read of every open Client Delivery card of the page's organizations.
        if (state.hideSiblingsFromBatch) return [];
        const orgs = (args.where.organizationId as { in: string[] }).in;
        return state.deals.filter((d) => orgs.includes(d.organizationId as string) && isOpenDeliveryCard(d)).map(shape);
      }
      state.pageReads += 1;
      if (state.pageReads > 20) throw new Error("The check kept reading the same page: paging does not advance.");
      if (state.pageReads === 2) state.betweenPages?.();
      // Keyset paging: the next page is every matching card after the last id seen.
      const after = (args.where.id as { gt: string } | undefined)?.gt;
      const live = state.deals.filter((d) => eligible(d, args.where)).sort((a, b) => String(a.id).localeCompare(String(b.id)));
      return live.filter((d) => after === undefined || String(d.id) > after).slice(0, args.take as number).map(shape);
    }),
    findFirst: vi.fn(async (args: Args) => {
      if (args.where.organizationId !== undefined) {
        // The in-transaction look for a later mailing of the same organization.
        const later = (args.where.customValues as { some: { value: { gt: string } } }).some.value.gt;
        const hit = state.deals.find(
          (d) =>
            d.organizationId === args.where.organizationId &&
            d.id !== (args.where.id as { not: string }).not &&
            isOpenDeliveryCard(d) &&
            typeof d.inHomeWeek === "string" &&
            d.inHomeWeek > later,
        );
        return hit ? { id: hit.id } : null;
      }
      if (state.failing.has(args.where.id as string)) throw new Error("connection reset");
      const row = state.deals.find((d) => d.id === args.where.id && eligible(d, args.where));
      return row ? shape(row) : null;
    }),
  },
  salesActivity: {
    findMany: vi.fn(async (args: Args) => {
      const dealId = args.where.dealId as string | { in: string[] };
      if (state.hideFromBatch && typeof dealId !== "string") return [];
      const ids = typeof dealId === "string" ? [dealId] : dealId.in;
      return state.activities
        .filter(
          (a) =>
            ids.includes(a.dealId as string) &&
            a.archivedAt === args.where.archivedAt &&
            (args.where.OR as Row[]).some((or) => ("doneAt" in or ? a.doneAt === or.doneAt : a.createdBy === or.createdBy)),
        )
        .map((a) => ({ dealId: a.dealId, createdBy: a.createdBy, doneAt: a.doneAt }));
    }),
    create: vi.fn(async (args: Args) => {
      const row = { id: `new-${state.activities.length + 1}`, doneAt: null, archivedAt: null, ...args.data };
      state.activities.push(row);
      return { id: row.id };
    }),
  },
  salesAuditLog: { create: vi.fn(async (args: { data: Row }) => state.audits.push(args.data)) },
  $executeRaw: vi.fn<(...args: unknown[]) => Promise<number>>(async () => 0),
  $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(db)),
};
vi.mock("@/lib/prisma", () => ({ prisma: db }));

const { inHomeWeekTrigger } = await import("@/lib/sales/rules");
const { runDeliveryCheck } = await import("@/lib/sales/delivery-check");
const { SALES_MEMBER_WHERE } = await import("@/lib/sales/access");
const { endOfDay } = await import("@/lib/utils");

const created = () => state.activities.filter((a) => String(a.id).startsWith("new-"));

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  for (const delegate of Object.values(db)) {
    if (typeof delegate === "function") delegate.mockClear();
    else for (const fn of Object.values(delegate)) fn.mockClear();
  }
  state.deals = [];
  state.activities = [];
  state.audits = [];
  state.failing = new Set();
  state.hideFromBatch = false;
  state.hideSiblingsFromBatch = false;
  state.pageReads = 0;
  state.betweenPages = null;
});

describe("inHomeWeekTrigger", () => {
  // Today is Dec 16 2026, so 60 days out is Feb 14 2027.
  it.each([
    ["61 days out", "2027-02-15", "none"],
    ["exactly 60 days out", "2027-02-14", "plan"],
    ["59 days out", "2027-02-13", "plan"],
    ["today", "2026-12-16", "plan"],
    ["in the past", "2026-11-01", "plan"],
    ["far in the future", "2028-01-01", "none"],
  ] as const)("%s is %s", (_name, date, expected) => {
    expect(inHomeWeekTrigger(date, now)).toBe(expected);
  });

  it("flags a card with no date", () => {
    expect(inHomeWeekTrigger(null, now)).toBe("flag");
    expect(inHomeWeekTrigger("", now)).toBe("flag");
  });

  it("counts days in app time, not UTC", () => {
    // 11 PM Eastern Dec 16 is already Dec 17 in UTC; Feb 14 is still exactly 60 days out in app time.
    const lateEvening = new Date("2026-12-17T04:00:00Z");
    expect(inHomeWeekTrigger("2027-02-14", lateEvening)).toBe("plan");
    expect(inHomeWeekTrigger("2027-02-15", lateEvening)).toBe("none");
  });
});

describe("runDeliveryCheck", () => {
  it("reads open, unarchived Client Delivery cards owned by a current Sales member, in bounded pages", async () => {
    await runDeliveryCheck(now, db as never);

    const args = db.salesDeal.findMany.mock.calls[0][0];
    expect(args.where).toEqual({
      status: "OPEN",
      archivedAt: null,
      pipeline: { key: "client-delivery", archivedAt: null },
      owner: SALES_MEMBER_WHERE,
    });
    expect(args.take).toBeGreaterThan(0);
  });

  it("makes one 'Build the next mailing plan' task due today for the card owner when the date is within 60 days", async () => {
    state.deals = [deal("d1", { inHomeWeek: "2027-02-14" })];

    expect(await runDeliveryCheck(now, db as never)).toEqual({ planCreated: 1, flagCreated: 0, failed: 0 });

    expect(db.salesActivity.create.mock.calls[0][0].data).toEqual({
      type: "TASK",
      subject: "Build the next mailing plan",
      dueAt: endOfDay("2026-12-16"),
      hasTime: false,
      ownerId: "robert",
      dealId: "d1",
      createdBy: "rule:next-plan",
    });
    expect(state.audits).toEqual([
      expect.objectContaining({
        entityType: "SalesDeal",
        entityId: "d1",
        action: "activity_added",
        actorType: "SYSTEM",
        actorId: null,
        after: {
          activityId: "new-1",
          type: "TASK",
          subject: "Build the next mailing plan",
          dueAt: endOfDay("2026-12-16").toISOString(),
          hasTime: false,
          createdBy: "rule:next-plan",
        },
      }),
    ]);
  });

  it("makes the plan task for a date already in the past", async () => {
    state.deals = [deal("d1", { inHomeWeek: "2026-11-01" })];
    expect((await runDeliveryCheck(now, db as never)).planCreated).toBe(1);
  });

  it("leaves a card alone when the date is more than 60 days away", async () => {
    state.deals = [deal("d1", { inHomeWeek: "2027-02-15" })];

    expect(await runDeliveryCheck(now, db as never)).toEqual({ planCreated: 0, flagCreated: 0, failed: 0 });
    expect(db.salesActivity.create).not.toHaveBeenCalled();
  });

  it("makes none when a plan task is already open", async () => {
    state.deals = [deal("d1", { inHomeWeek: "2027-02-14" })];
    state.activities = [activity("a1", "d1", { subject: "Build the next mailing plan", createdBy: "rule:next-plan" })];

    expect(await runDeliveryCheck(now, db as never)).toEqual({ planCreated: 0, flagCreated: 0, failed: 0 });
    expect(db.salesActivity.create).not.toHaveBeenCalled();
  });

  it("makes none again once the plan task was finished after the date was set", async () => {
    state.deals = [deal("d1", { inHomeWeek: "2027-02-14", valueUpdatedAt: SET_ON })];
    state.activities = [
      activity("a1", "d1", { createdBy: "rule:next-plan", doneAt: new Date("2026-12-10T15:00:00Z") }),
    ];

    expect((await runDeliveryCheck(now, db as never)).planCreated).toBe(0);
  });

  it("starts the countdown over when the date was moved after the old plan task was finished", async () => {
    state.deals = [deal("d1", { inHomeWeek: "2027-02-14", valueUpdatedAt: new Date("2026-12-12T15:00:00Z") })];
    state.activities = [
      activity("a1", "d1", { createdBy: "rule:next-plan", doneAt: new Date("2026-12-10T15:00:00Z") }),
    ];

    expect((await runDeliveryCheck(now, db as never)).planCreated).toBe(1);
  });

  it("ignores a plan task that was archived (the date moved) and makes a fresh one", async () => {
    state.deals = [deal("d1", { inHomeWeek: "2027-02-14" })];
    state.activities = [activity("a1", "d1", { createdBy: "rule:next-plan", archivedAt: new Date("2026-12-02T15:00:00Z") })];

    expect((await runDeliveryCheck(now, db as never)).planCreated).toBe(1);
  });

  it("flags a card with no date: 'Add the in-home date' due in 7 days", async () => {
    state.deals = [deal("d1")];

    expect(await runDeliveryCheck(now, db as never)).toEqual({ planCreated: 0, flagCreated: 1, failed: 0 });

    expect(db.salesActivity.create.mock.calls[0][0].data).toEqual({
      type: "TASK",
      subject: "Add the in-home date",
      dueAt: endOfDay("2026-12-23"),
      hasTime: false,
      ownerId: "robert",
      dealId: "d1",
      createdBy: "rule:in-home-week-missing",
    });
    expect(state.audits[0]).toMatchObject({ action: "activity_added", actorType: "SYSTEM", after: { createdBy: "rule:in-home-week-missing" } });
  });

  it("does not flag a card that already has any open next step", async () => {
    state.deals = [deal("d1")];
    state.activities = [activity("a1", "d1", { type: "CALL", subject: "Call the practice" })];

    expect(await runDeliveryCheck(now, db as never)).toEqual({ planCreated: 0, flagCreated: 0, failed: 0 });
  });

  it("flags a card whose only activities are finished or archived", async () => {
    state.deals = [deal("d1")];
    state.activities = [
      activity("a1", "d1", { doneAt: new Date("2026-12-10T15:00:00Z") }),
      activity("a2", "d1", { archivedAt: new Date("2026-12-10T15:00:00Z") }),
    ];

    expect((await runDeliveryCheck(now, db as never)).flagCreated).toBe(1);
  });

  it("makes the plan task even when the card has other open next steps", async () => {
    state.deals = [deal("d1", { inHomeWeek: "2027-01-10" })];
    state.activities = [activity("a1", "d1", { type: "CALL", subject: "Call the practice" })];

    expect((await runDeliveryCheck(now, db as never)).planCreated).toBe(1);
  });

  it("skips WON, LOST and archived cards, other pipelines and owners without Sales access", async () => {
    state.deals = [
      deal("won", { status: "WON" }),
      deal("lost", { status: "LOST" }),
      deal("gone", { archivedAt: new Date("2026-12-01T15:00:00Z") }),
      deal("sales", { pipelineKey: "direct-mail" }),
      deal("left", { ownerIsMember: false }),
    ];

    expect(await runDeliveryCheck(now, db as never)).toEqual({ planCreated: 0, flagCreated: 0, failed: 0 });
    expect(db.salesActivity.create).not.toHaveBeenCalled();
  });

  it("is idempotent: a second run creates nothing", async () => {
    state.deals = [deal("plan", { inHomeWeek: "2027-02-14" }), deal("flag")];

    expect(await runDeliveryCheck(now, db as never)).toEqual({ planCreated: 1, flagCreated: 1, failed: 0 });
    expect(await runDeliveryCheck(now, db as never)).toEqual({ planCreated: 0, flagCreated: 0, failed: 0 });
    expect(created()).toHaveLength(2);
  });

  it("re-checks inside the transaction, so a task made since the batch read is not doubled", async () => {
    state.deals = [deal("d1", { inHomeWeek: "2027-02-14" })];
    state.activities = [activity("a1", "d1", { createdBy: "rule:next-plan" })];
    state.hideFromBatch = true;

    expect(await runDeliveryCheck(now, db as never)).toEqual({ planCreated: 0, flagCreated: 0, failed: 0 });
    expect(db.salesActivity.create).not.toHaveBeenCalled();
    expect(db.$executeRaw).toHaveBeenCalled();
  });

  it("reads every card's activities in one query, not one per card", async () => {
    state.deals = [deal("a", { inHomeWeek: "2028-01-01" }), deal("b", { inHomeWeek: "2028-01-01" }), deal("c", { inHomeWeek: "2028-01-01" })];

    await runDeliveryCheck(now, db as never);

    expect(db.salesActivity.findMany).toHaveBeenCalledTimes(1);
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it("gives each card its own transaction and carries on past one that fails", async () => {
    state.deals = [deal("a"), deal("b")];
    state.failing = new Set(["a"]);

    expect(await runDeliveryCheck(now, db as never)).toEqual({ planCreated: 0, flagCreated: 1, failed: 1 });
    expect(db.$transaction).toHaveBeenCalledTimes(2);
    expect(created().map((row) => row.dealId)).toEqual(["b"]);
    expect(console.error).toHaveBeenCalled();
  });

  it("logs only the failure's message for a card that fails, never the whole error", async () => {
    state.deals = [deal("a")];
    state.failing = new Set(["a"]);

    vi.mocked(console.error).mockClear();
    await runDeliveryCheck(now, db as never);

    expect(console.error).toHaveBeenCalledTimes(1);
    expect(console.error).toHaveBeenCalledWith("Sales delivery check failed for card a:", "connection reset");
  });

  it("counts every card that fails, so the cron can report it", async () => {
    state.deals = [deal("a"), deal("b"), deal("c")];
    state.failing = new Set(["a", "c"]);

    expect(await runDeliveryCheck(now, db as never)).toEqual({ planCreated: 0, flagCreated: 1, failed: 2 });
  });

  it("takes the card's lock before it re-reads the card, so the re-read cannot be stale", async () => {
    state.deals = [deal("d1")];

    await runDeliveryCheck(now, db as never);

    // (The rule asks for the same lock again; holding it twice in one transaction is harmless.)
    expect(db.$executeRaw.mock.calls[0].slice(1)).toEqual(["delivery-check:d1"]);
    const cardRead = db.salesDeal.findFirst.mock.invocationCallOrder[0];
    expect(db.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(cardRead);
  });

  it("takes the organization's lock before the card's lock for a card with an organization (F3), the same order as a person's edit", async () => {
    state.deals = [deal("d1", { organizationId: "lumos" })];

    await runDeliveryCheck(now, db as never);

    expect(db.$executeRaw.mock.calls.slice(0, 2).map((call) => call.slice(1))).toEqual([["delivery-org:lumos"], ["delivery-check:d1"]]);
    const cardRead = db.salesDeal.findFirst.mock.invocationCallOrder[0];
    expect(db.$executeRaw.mock.invocationCallOrder[1]).toBeLessThan(cardRead);
  });

  it("reads the In-Home Week only from a field that is not archived (F6)", async () => {
    state.deals = [deal("d1")];

    await runDeliveryCheck(now, db as never);

    const pageRead = db.salesDeal.findMany.mock.calls[0][0] as unknown as { select: { customValues: { where: unknown } } };
    expect(pageRead.select.customValues.where).toEqual({ field: { key: "in-home-week", entity: "DEAL", archivedAt: null } });
  });

  it("pages by id, so a card that stops matching between pages cannot make the next card be skipped", async () => {
    // 201 cards: page one is c000 to c199 and ends on c199. That card is closed before page two is read.
    state.deals = Array.from({ length: 201 }, (_, index) => deal(`c${String(index).padStart(3, "0")}`));
    state.betweenPages = () => {
      Object.assign(state.deals[199], { status: "WON" });
    };

    const result = await runDeliveryCheck(now, db as never);

    // c199 was done with page one already; the point is that c200, the first card of page two, is not skipped.
    expect(result).toEqual({ planCreated: 0, flagCreated: 201, failed: 0 });
    expect(created().map((row) => row.dealId)).toContain("c200");
    const secondPage = db.salesDeal.findMany.mock.calls.filter(([args]) => args.where.organizationId === undefined)[1][0];
    expect(secondPage.where.id).toEqual({ gt: "c199" });
    expect(secondPage).not.toHaveProperty("cursor");
    expect(secondPage).not.toHaveProperty("skip");
  });
});

describe("runDeliveryCheck: a later mailing already booked", () => {
  // Brief item 5: a card is one mailing; later mailings are their own cards. The plan task is for a
  // mailing with nothing booked after it. Three cards for one practice, like the go-live Lumos set.
  const lumos = () => [
    deal("lumos-1", { organizationId: "lumos", inHomeWeek: "2027-02-07" }),
    deal("lumos-2", { organizationId: "lumos", inHomeWeek: "2027-03-21" }),
    deal("lumos-3", { organizationId: "lumos", inHomeWeek: "2027-04-25" }),
  ];

  it("Feb 1: the first two cards are due but have later mailings, the third is not due yet: no task at all", async () => {
    state.deals = lumos();

    expect(await runDeliveryCheck(new Date("2027-02-01T15:00:00Z"), db as never)).toEqual({ planCreated: 0, flagCreated: 0, failed: 0 });
    expect(db.salesActivity.create).not.toHaveBeenCalled();
  });

  it("Mar 1: only the last mailing (Apr 25, now inside 60 days) gets 'Build the next mailing plan'", async () => {
    state.deals = lumos();

    expect(await runDeliveryCheck(new Date("2027-03-01T15:00:00Z"), db as never)).toEqual({ planCreated: 1, flagCreated: 0, failed: 0 });
    expect(created().map((row) => row.dealId)).toEqual(["lumos-3"]);
  });

  it("a card with no organization behaves as before", async () => {
    state.deals = [deal("a", { inHomeWeek: "2027-02-07" }), deal("b", { inHomeWeek: "2027-03-21" })];

    expect((await runDeliveryCheck(new Date("2027-03-01T15:00:00Z"), db as never)).planCreated).toBe(2);
  });

  it("a later sibling that is WON, LOST, archived or another organization's does not suppress the task", async () => {
    state.deals = [
      deal("mine", { organizationId: "lumos", inHomeWeek: "2027-02-07" }),
      deal("won", { organizationId: "lumos", inHomeWeek: "2027-03-21", status: "WON" }),
      deal("lost", { organizationId: "lumos", inHomeWeek: "2027-03-22", status: "LOST" }),
      deal("gone", { organizationId: "lumos", inHomeWeek: "2027-03-23", archivedAt: new Date("2027-01-01T15:00:00Z") }),
      deal("other", { organizationId: "elsewhere", inHomeWeek: "2027-03-24" }),
    ];

    const result = await runDeliveryCheck(new Date("2027-02-01T15:00:00Z"), db as never);

    expect(created().map((row) => row.dealId)).toContain("mine");
    expect(result.planCreated).toBe(2);
  });

  it("a sibling on the same date, or an earlier one, is not a later mailing", async () => {
    state.deals = [
      deal("a", { organizationId: "lumos", inHomeWeek: "2027-02-07" }),
      deal("b", { organizationId: "lumos", inHomeWeek: "2027-02-07" }),
    ];

    expect((await runDeliveryCheck(new Date("2027-02-01T15:00:00Z"), db as never)).planCreated).toBe(2);
  });

  it("a sibling with no date yet is not a later mailing", async () => {
    state.deals = [deal("a", { organizationId: "lumos", inHomeWeek: "2027-02-07" }), deal("b", { organizationId: "lumos", inHomeWeek: null })];

    expect((await runDeliveryCheck(new Date("2027-02-01T15:00:00Z"), db as never)).planCreated).toBe(1);
  });

  it("the no-date flag is unchanged by siblings", async () => {
    state.deals = [deal("a", { organizationId: "lumos" }), deal("b", { organizationId: "lumos", inHomeWeek: "2027-04-25" })];

    expect(await runDeliveryCheck(new Date("2027-02-01T15:00:00Z"), db as never)).toEqual({ planCreated: 0, flagCreated: 1, failed: 0 });
  });

  it("reads every sibling in one query for the whole page, not one per card", async () => {
    state.deals = lumos();
    await runDeliveryCheck(new Date("2027-03-01T15:00:00Z"), db as never);

    const siblingReads = db.salesDeal.findMany.mock.calls.filter(([args]) => args.where.organizationId !== undefined);
    expect(siblingReads).toHaveLength(1);
    expect(siblingReads[0][0].where).toMatchObject({
      organizationId: { in: ["lumos"] },
      status: "OPEN",
      archivedAt: null,
      pipeline: { key: "client-delivery", archivedAt: null },
    });
  });

  it("re-checks inside the transaction, so a later mailing booked since the batch read still suppresses the task", async () => {
    state.deals = lumos();
    state.hideSiblingsFromBatch = true;

    expect(await runDeliveryCheck(new Date("2027-02-01T15:00:00Z"), db as never)).toEqual({ planCreated: 0, flagCreated: 0, failed: 0 });
    expect(db.salesActivity.create).not.toHaveBeenCalled();
  });
});
