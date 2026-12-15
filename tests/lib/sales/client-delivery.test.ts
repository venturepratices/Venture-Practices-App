import { beforeEach, describe, expect, it, vi } from "vitest";

// The Client Delivery urgency board: the bucket a card falls into (Robert's
// Dec 8 email spec, quoted in docs/superpowers/plans/2026-12-15-client-
// delivery-tracker-scope.md), the manual and automatic ways a client lands on
// the board (the hybrid DJ picked 2026-12-15), and the weekly check that turns
// an urgent card into a dated task. Against a small fake database.

const requireSalesUserMock = vi.fn();
vi.mock("@/lib/sales/access", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/sales/access")>();
  return { ...actual, requireSalesUser: () => requireSalesUserMock() };
});
vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));

type Row = Record<string, unknown>;
type Args = { where: Row; data?: Row; select?: Row; orderBy?: unknown; [key: string]: unknown };
type SalesActor = import("@/lib/sales/access").SalesActor;

const now = new Date("2026-11-05T15:00:00Z"); // app time (Eastern): Nov 5

const admin: SalesActor = { userId: "z", isAdmin: true, seesAllDeals: true, via: "user" };
const rep: SalesActor = { userId: "r", isAdmin: false, seesAllDeals: false, via: "user" };
const meta = { ipAddress: "203.0.113.9", userAgent: null };

const {
  deliveryUrgency,
  loadClientDeliveryBoard,
  addToClientDelivery,
  maybeStartClientDelivery,
  runClientDeliveryCheck,
} = await import("@/lib/sales/client-delivery");

describe("deliveryUrgency (the four card states, Robert's spec)", () => {
  it("is flagged when there is no date and nothing already open for it", () => {
    expect(deliveryUrgency(null, false, now)).toBe("flagged");
  });

  it("reads as on-track when there is no date but a check is already in motion", () => {
    expect(deliveryUrgency(null, true, now)).toBe("on-track");
  });

  it("is overdue once the date has passed", () => {
    expect(deliveryUrgency("2026-11-04", false, now)).toBe("overdue");
    expect(deliveryUrgency("2026-01-01", false, now)).toBe("overdue");
  });

  it("is within-60 on the trigger day itself and up through day 60", () => {
    expect(deliveryUrgency("2026-11-05", false, now)).toBe("within-60");
    expect(deliveryUrgency("2027-01-04", false, now)).toBe("within-60"); // 60 days out
  });

  it("is on-track past the 60-day window", () => {
    expect(deliveryUrgency("2027-01-05", false, now)).toBe("on-track"); // 61 days out
    expect(deliveryUrgency("2027-06-01", false, now)).toBe("on-track");
  });
});

// --- loadClientDeliveryBoard ---

const PIPELINE = { id: "cd1", key: "client-delivery", archivedAt: null };
const STAGE = { id: "st1", name: "Agreement Signed" };

function dealRow(overrides: Row = {}): Row {
  return {
    id: "d1",
    title: "Oak Creek Family Dentistry",
    ownerId: "r",
    owner: { name: "Robert Ortiz" },
    person: null,
    organization: { name: "Oak Creek Family Dentistry" },
    stage: STAGE,
    customValues: [],
    ...overrides,
  };
}

describe("loadClientDeliveryBoard", () => {
  const boardDb = {
    salesPipeline: { findFirst: vi.fn(async (): Promise<typeof PIPELINE | null> => PIPELINE) },
    salesDeal: { findMany: vi.fn<(args: Args) => Promise<Row[]>>(async () => []) },
    salesActivity: { findMany: vi.fn<(args: Args) => Promise<Row[]>>(async () => []) },
    teamMember: { findMany: vi.fn(async () => [{ id: "r", name: "Robert Ortiz" }]) },
  };

  beforeEach(() => {
    for (const delegate of Object.values(boardDb)) for (const fn of Object.values(delegate)) fn.mockClear();
  });

  it("is null when the Client Delivery pipeline isn't seeded", async () => {
    boardDb.salesPipeline.findFirst.mockResolvedValueOnce(null);
    expect(await loadClientDeliveryBoard(admin, now, boardDb as never)).toBeNull();
  });

  it("buckets cards into the four fixed columns, in order", async () => {
    boardDb.salesDeal.findMany.mockResolvedValueOnce([
      dealRow({ id: "flagged-1", customValues: [] }),
      dealRow({ id: "overdue-1", customValues: [{ value: "2026-10-01" }] }),
      dealRow({ id: "track-1", customValues: [{ value: "2027-06-01" }] }),
    ]);
    const data = await loadClientDeliveryBoard(admin, now, boardDb as never);

    expect(data?.columns.map((c) => c.urgency)).toEqual(["flagged", "overdue", "within-60", "on-track"]);
    expect(data?.columns[0].cards.map((c) => c.id)).toEqual(["flagged-1"]);
    expect(data?.columns[1].cards.map((c) => c.id)).toEqual(["overdue-1"]);
    expect(data?.columns[3].cards.map((c) => c.id)).toEqual(["track-1"]);
    expect(data?.summary).toEqual({ total: 3, overdue: 1, flagged: 1 });
  });

  it("reads an open mailing-plan check so a no-date card isn't flagged while one is in motion", async () => {
    boardDb.salesDeal.findMany.mockResolvedValueOnce([dealRow({ id: "d1", customValues: [] })]);
    boardDb.salesActivity.findMany.mockResolvedValueOnce([{ dealId: "d1" }]);
    const data = await loadClientDeliveryBoard(admin, now, boardDb as never);

    const card = data?.columns.flatMap((c) => c.cards).find((c) => c.id === "d1");
    expect(card?.urgency).toBe("on-track");
    expect(card?.hasOpenMailingPlanActivity).toBe(true);
  });

  it("narrows to the person's own deals unless they see everyone's (the Deals board's own rule)", async () => {
    await loadClientDeliveryBoard(rep, now, boardDb as never);
    expect(boardDb.salesDeal.findMany.mock.calls[0][0].where).toMatchObject({ ownerId: "r" });

    boardDb.salesDeal.findMany.mockClear();
    await loadClientDeliveryBoard(admin, now, boardDb as never);
    expect(boardDb.salesDeal.findMany.mock.calls[0][0].where.ownerId).toBeUndefined();
  });
});

// --- addToClientDelivery / maybeStartClientDelivery ---

describe("addToClientDelivery (the manual half of the hybrid)", () => {
  function fakeDb() {
    const locks: string[] = [];
    const db = {
      teamMember: { findFirst: vi.fn(async () => ({ id: "z" })) },
      salesPipeline: { findFirst: vi.fn(async () => ({ id: "cd1" })) },
      salesStage: { findFirst: vi.fn(async () => ({ id: "st1", name: "Agreement Signed" })) },
      salesOrganization: {
        findFirst: vi.fn(async (): Promise<{ id: string; name: string } | null> => ({ id: "org1", name: "Oak Creek" })),
        create: vi.fn(async (args: Args) => ({ id: "new-org", ...args.data })),
      },
      salesPerson: {
        findFirst: vi.fn(async (): Promise<{ id: string; name: string } | null> => null),
        create: vi.fn(async (args: Args) => ({ id: "new-person", ...args.data })),
      },
      salesDeal: {
        findFirst: vi.fn(async (): Promise<{ id: string } | null> => null),
        create: vi.fn(async (args: Args) => ({ id: "new-deal", ...args.data })),
      },
      salesAuditLog: { create: vi.fn(async () => {}) },
      $executeRaw: vi.fn(async (_strings: TemplateStringsArray, ...values: unknown[]) => {
        locks.push(String(values[0]));
        return 0;
      }),
    };
    return { ...db, locks, $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(db)) };
  }

  it("refuses with no person or organization, touching no database at all", async () => {
    const db = fakeDb();
    const result = await addToClientDelivery(admin, { ownerId: "z", organization: null, person: null }, meta, now, db as never);
    expect(result).toMatchObject({ ok: false, status: 400 });
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it("refuses a second card for the same organization (one card per client)", async () => {
    const db = fakeDb();
    db.salesDeal.findFirst.mockResolvedValueOnce({ id: "existing" });

    const result = await addToClientDelivery(admin, { ownerId: "z", organization: { id: "org1" }, person: null }, meta, now, db as never);

    expect(result).toMatchObject({ ok: false, status: 409 });
    expect(db.salesDeal.create).not.toHaveBeenCalled();
  });

  it("starts a card for a picked organization", async () => {
    const db = fakeDb();
    const result = await addToClientDelivery(admin, { ownerId: "z", organization: { id: "org1" }, person: null }, meta, now, db as never);

    expect(result).toEqual({ ok: true, deal: { id: "new-deal" } });
    expect(db.salesDeal.create.mock.calls[0][0].data).toMatchObject({
      title: "Oak Creek",
      pipelineId: "cd1",
      stageId: "st1",
      ownerId: "z",
      organizationId: "org1",
      personId: null,
    });
  });

  it("takes an advisory lock on the client before checking for a duplicate, so two requests take turns", async () => {
    const db = fakeDb();
    const result = await addToClientDelivery(admin, { ownerId: "z", organization: { id: "org1" }, person: null }, meta, now, db as never);

    expect(result).toEqual({ ok: true, deal: { id: "new-deal" } });
    expect(db.locks).toEqual(["client-delivery:org-id:org1"]);
    expect(db.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(db.salesDeal.findFirst.mock.invocationCallOrder[0]);
  });

  it("locks on the normalized name, not an id, and still creates a new organization, when adding a brand-new client by typing its name", async () => {
    const db = fakeDb();
    db.salesOrganization.findFirst.mockResolvedValue(null); // nothing with this name exists yet, for every lookup (before and after the lock)

    const result = await addToClientDelivery(admin, { ownerId: "z", organization: { name: "Oak Creek" }, person: null }, meta, now, db as never);

    expect(result).toEqual({ ok: true, deal: { id: "new-deal" } });
    expect(db.locks).toEqual(["client-delivery:org-name:oakcreek"]);
    expect(db.salesOrganization.create).toHaveBeenCalledTimes(1);
  });

  it("reuses an existing organization found by name (no duplicate created) and locks on its id, matching the key the auto-add-on-Won path would use for the same client", async () => {
    const db = fakeDb(); // default: salesOrganization.findFirst already returns an existing org1, salesDeal.findFirst returns no card yet

    const result = await addToClientDelivery(admin, { ownerId: "z", organization: { name: "Oak Creek" }, person: null }, meta, now, db as never);

    expect(result).toEqual({ ok: true, deal: { id: "new-deal" } });
    expect(db.salesOrganization.create).not.toHaveBeenCalled();
    expect(db.salesDeal.create.mock.calls[0][0].data).toMatchObject({ organizationId: "org1" });
    expect(db.locks).toEqual(["client-delivery:org-id:org1"]);
  });

  it("refuses a duplicate from typing the same new name twice, before creating a second organization (closes the race two concurrent adds could hit)", async () => {
    const db = fakeDb();
    // The nameKey lookup finds the organization and card an earlier, now-serialized call already made.
    db.salesOrganization.findFirst.mockResolvedValueOnce({ id: "org1", name: "Oak Creek" });
    db.salesDeal.findFirst.mockResolvedValueOnce({ id: "existing" });

    const result = await addToClientDelivery(admin, { ownerId: "z", organization: { name: "Oak Creek" }, person: null }, meta, now, db as never);

    expect(result).toMatchObject({ ok: false, status: 409 });
    expect(db.salesOrganization.create).not.toHaveBeenCalled();
    expect(db.salesDeal.create).not.toHaveBeenCalled();
  });
});

describe("maybeStartClientDelivery (the auto half: a Sales/Consulting deal is marked Won)", () => {
  function tx(overrides: Partial<Record<string, unknown>> = {}) {
    return {
      salesPipeline: { findFirst: vi.fn(async () => ({ id: "cd1" })) },
      salesDeal: { findFirst: vi.fn(async () => null), create: vi.fn(async (args: Args) => ({ id: "new-cd-deal", ...args.data })) },
      salesStage: { findFirst: vi.fn(async () => ({ id: "st1", name: "Agreement Signed" })) },
      salesOrganization: { findUnique: vi.fn(async () => ({ name: "Oak Creek Family Dentistry" })) },
      salesPerson: { findUnique: vi.fn(async () => null) },
      teamMember: { findFirst: vi.fn(async () => null) }, // Robert not Sales-eligible yet (canUseSales off)
      salesAuditLog: { create: vi.fn(async () => {}) },
      $executeRaw: vi.fn<(strings: TemplateStringsArray, ...values: unknown[]) => Promise<number>>(async () => 0),
      ...overrides,
    };
  }

  it("does nothing for a deal with no organization and no person", async () => {
    const t = tx();
    const result = await maybeStartClientDelivery(t as never, { organizationId: null, personId: null, ownerId: "s1" }, now);
    expect(result).toEqual({ created: false });
    expect(t.salesPipeline.findFirst).not.toHaveBeenCalled();
  });

  it("does nothing when a Client Delivery card already exists for that organization", async () => {
    const t = tx({ salesDeal: { findFirst: vi.fn(async () => ({ id: "existing" })), create: vi.fn() } });
    const result = await maybeStartClientDelivery(t as never, { organizationId: "org1", personId: null, ownerId: "s1" }, now);
    expect(result).toEqual({ created: false });
    expect(t.salesDeal.create).not.toHaveBeenCalled();
  });

  it("takes an advisory lock on the client before checking for a duplicate, so two Won events take turns", async () => {
    const t = tx();
    const result = await maybeStartClientDelivery(t as never, { organizationId: "org1", personId: "p1", ownerId: "s1" }, now);

    expect(result.created).toBe(true);
    expect(t.$executeRaw.mock.calls.map((call) => String(call[1]))).toEqual(["client-delivery:org-id:org1", "client-delivery:person-id:p1"]);
    expect(t.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(t.salesDeal.findFirst.mock.invocationCallOrder[0]);
  });

  it("creates a card owned by the won deal's owner when Robert doesn't yet qualify as a Sales member", async () => {
    const t = tx();
    const result = await maybeStartClientDelivery(t as never, { organizationId: "org1", personId: null, ownerId: "s1" }, now);

    expect(result.created).toBe(true);
    expect(t.salesDeal.create.mock.calls[0][0].data).toMatchObject({
      title: "Oak Creek Family Dentistry",
      pipelineId: "cd1",
      stageId: "st1",
      ownerId: "s1",
      organizationId: "org1",
      personId: null,
      valueCents: 0,
      mrrCents: 0,
    });
  });

  it("defaults to Robert once he qualifies as a Sales member", async () => {
    const t = tx({ teamMember: { findFirst: vi.fn(async () => ({ id: "robert-id" })) } });
    const result = await maybeStartClientDelivery(t as never, { organizationId: "org1", personId: null, ownerId: "s1" }, now);

    expect(result.created).toBe(true);
    expect(t.salesDeal.create.mock.calls[0][0].data).toMatchObject({ ownerId: "robert-id" });
  });
});

// --- runClientDeliveryCheck (the weekly Monday cron) ---

describe("runClientDeliveryCheck", () => {
  function checkDb(deals: Row[], openActivityDealIds: string[] = []) {
    const created: Row[] = [];
    const audits: Row[] = [];
    const base = {
      salesPipeline: { findFirst: vi.fn(async (): Promise<{ id: string } | null> => ({ id: "cd1" })) },
      salesDeal: { findMany: vi.fn(async () => deals) },
      salesActivity: {
        findMany: vi.fn(async () => openActivityDealIds.map((dealId) => ({ dealId }))),
        findFirst: vi.fn(async (): Promise<{ id: string } | null> => null),
        create: vi.fn(async (args: Args) => {
          const row = { id: `act-${created.length}`, ...args.data };
          created.push(row);
          return row;
        }),
      },
      salesAuditLog: { create: vi.fn(async (args: Args) => audits.push(args.data!)) },
    };
    return { ...base, $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(base)), created, audits };
  }

  it("checks nothing and creates nothing when the pipeline isn't seeded", async () => {
    const db = checkDb([]);
    db.salesPipeline.findFirst.mockResolvedValueOnce(null);
    expect(await runClientDeliveryCheck(now, db as never)).toEqual({ checked: 0, created: [] });
  });

  it("skips a deal with no date at all: flagged stays a board state, not a cron-created task", async () => {
    const db = checkDb([{ id: "d1", ownerId: "r", title: "No date yet", customValues: [] }]);
    const result = await runClientDeliveryCheck(now, db as never);
    expect(result).toEqual({ checked: 1, created: [] });
    expect(db.salesActivity.create).not.toHaveBeenCalled();
  });

  it("skips a deal more than 60 days out", async () => {
    const db = checkDb([{ id: "d1", ownerId: "r", title: "Far out", customValues: [{ value: "2027-06-01" }] }]);
    expect(await runClientDeliveryCheck(now, db as never)).toEqual({ checked: 1, created: [] });
  });

  it("skips a deal that already has a mailing plan in motion", async () => {
    const db = checkDb([{ id: "d1", ownerId: "r", title: "Overdue but handled", customValues: [{ value: "2026-10-01" }] }], ["d1"]);
    expect(await runClientDeliveryCheck(now, db as never)).toEqual({ checked: 1, created: [] });
    expect(db.salesActivity.create).not.toHaveBeenCalled();
  });

  it("creates a dated task for an overdue deal, owned by the deal's owner", async () => {
    const db = checkDb([{ id: "d1", ownerId: "r", title: "Oak Creek", customValues: [{ value: "2026-10-01" }] }]);
    const result = await runClientDeliveryCheck(now, db as never);

    expect(result).toEqual({ checked: 1, created: [{ dealId: "d1", ownerId: "r", title: "Oak Creek", overdue: true }] });
    expect(db.created[0]).toMatchObject({
      type: "TASK",
      subject: "Build the next mailing plan",
      hasTime: false,
      ownerId: "r",
      dealId: "d1",
      createdBy: "rule:client-delivery",
    });
    expect(db.audits).toHaveLength(1);
    expect(db.audits[0]).toMatchObject({ action: "activity_added", actorType: "SYSTEM" });
  });

  it("creates one for a deal within the 60-day window too, marked not overdue", async () => {
    const db = checkDb([{ id: "d1", ownerId: "r", title: "Soon", customValues: [{ value: "2026-12-10" }] }]);
    const result = await runClientDeliveryCheck(now, db as never);
    expect(result.created).toEqual([{ dealId: "d1", ownerId: "r", title: "Soon", overdue: false }]);
  });

  it("skips a deal whose own transaction finds one already there, even though the batch pre-filter missed it (two overlapping cron runs)", async () => {
    const db = checkDb([{ id: "d1", ownerId: "r", title: "Oak Creek", customValues: [{ value: "2026-10-01" }] }]);
    db.salesActivity.findFirst.mockResolvedValueOnce({ id: "act-from-the-other-run" });

    const result = await runClientDeliveryCheck(now, db as never);

    expect(result).toEqual({ checked: 1, created: [] });
    expect(db.salesActivity.create).not.toHaveBeenCalled();
  });
});
