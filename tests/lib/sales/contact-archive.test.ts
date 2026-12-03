import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Archiving and restoring a person or an organization through the archive
// route: who may do it (the owner or an admin, and only while the viewer may
// see the contact), the one guarded write, the one history row, and that
// nothing else is touched. Also locks that the default Contacts list never
// shows an archived contact. Run against a fake database whose delegates record
// every call, and a fake Sales gate. Nothing here reaches a real database or a
// real session.

const requireSalesUserMock = vi.fn();
vi.mock("@/lib/sales/access", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/sales/access")>();
  return { ...actual, requireSalesUser: () => requireSalesUserMock() };
});
vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));

type Row = Record<string, unknown>;
type Args = { where: Row; data: Row; select?: Row };
type SalesActor = import("@/lib/sales/access").SalesActor;

/** The owner of the contacts below (a see-own rep), another see-own rep, a non-admin who sees everything, and an admin. */
const owner: SalesActor = { userId: "r", isAdmin: false, seesAllDeals: false, via: "user" };
const otherRep: SalesActor = { userId: "b", isAdmin: false, seesAllDeals: false, via: "user" };
const seesAll: SalesActor = { userId: "s", isAdmin: false, seesAllDeals: true, via: "user" };
const admin: SalesActor = { userId: "z", isAdmin: true, seesAllDeals: true, via: "user" };

const NOW = new Date("2026-12-03T16:00:00.000Z");
const ARCHIVED_AT = new Date("2026-11-20T10:00:00.000Z");

/** What a see-own rep "r" may see: their own contacts, or ones on their own live deals or leads. */
const SEE_OWN_R = [
  { ownerId: "r" },
  { deals: { some: { ownerId: "r", archivedAt: null } } },
  { leads: { some: { ownerId: "r", archivedAt: null } } },
];

const state = {
  people: [] as Row[],
  organizations: [] as Row[],
  /** How many guarded writes in a row match nothing, as if another request got there first. */
  misses: 0,
  audits: [] as Row[],
};

const selected = (row: Row, select?: Row) =>
  select ? Object.fromEntries(Object.keys(select).map((key) => [key, row[key]])) : row;

/** One branch of the see-own `OR`: owned by the person, or on one of their live deals or leads. */
const matchesBranch = (row: Row, branch: Row) => {
  if ("ownerId" in branch) return row.ownerId === branch.ownerId;
  const linked = (branch.deals ?? branch.leads) as { some: { ownerId: string; archivedAt: null } };
  const owners = (("deals" in branch ? row.dealOwnerIds : row.leadOwnerIds) ?? []) as string[];
  return linked.some.archivedAt === null && owners.includes(linked.some.ownerId);
};

/** `archivedAt: null` means live, `{ not: null }` means archived, and leaving it out means either. */
const matchesArchived = (row: Row, archivedAt: unknown) => {
  if (archivedAt === undefined) return true;
  if (archivedAt === null) return row.archivedAt === null;
  return (archivedAt as { not: null }).not === null && row.archivedAt !== null;
};

const matches = (row: Row, where: Row) =>
  (where.id === undefined || row.id === where.id) &&
  matchesArchived(row, where.archivedAt) &&
  (where.mergedIntoId === undefined || row.mergedIntoId === where.mergedIntoId) &&
  (where.ownerId === undefined || row.ownerId === where.ownerId) &&
  (where.OR === undefined || (where.OR as Row[]).some((branch) => matchesBranch(row, branch)));

/** A guarded write: lands only on a row still in the state the write's `where` repeats, and applies `data` to it. */
const guardedUpdate = (rows: Row[], args: Args) => {
  if (state.misses > 0) {
    state.misses -= 1;
    return { count: 0 };
  }
  const row = rows.find((candidate) => matches(candidate, args.where));
  if (!row) return { count: 0 };
  Object.assign(row, args.data);
  return { count: 1 };
};

const contactDelegate = (rows: () => Row[]) => ({
  findFirst: vi.fn(async (args: Args) => {
    const row = rows().find((candidate) => matches(candidate, args.where));
    return row ? selected(row, args.select) : null;
  }),
  findMany: vi.fn(async (args: Args) => rows().filter((candidate) => matches(candidate, args.where))),
  create: vi.fn(),
  update: vi.fn(),
  updateMany: vi.fn(async (args: Args) => guardedUpdate(rows(), args)),
  delete: vi.fn(),
  deleteMany: vi.fn(),
});

/** A delegate nothing may write through: the related rows an archive leaves alone. */
const untouchedDelegate = () => ({
  create: vi.fn(),
  createMany: vi.fn(),
  update: vi.fn(),
  updateMany: vi.fn(),
  upsert: vi.fn(),
  delete: vi.fn(),
  deleteMany: vi.fn(),
});

const db = {
  salesPerson: contactDelegate(() => state.people),
  salesOrganization: contactDelegate(() => state.organizations),
  salesDeal: untouchedDelegate(),
  salesLead: untouchedDelegate(),
  salesNote: untouchedDelegate(),
  salesActivity: untouchedDelegate(),
  salesAuditLog: { create: vi.fn(async (args: { data: Row }) => void state.audits.push(args.data)) },
  $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(db)),
};
vi.mock("@/lib/prisma", () => ({ prisma: db }));

const archiveRoute = await import("@/app/api/sales/contacts/[kind]/[contactId]/archive/route");
const { loadContactRows } = await import("@/lib/sales/contacts-page");
const { PermissionError } = await import("@/lib/permissions");

const BASE = "http://localhost/api/sales/contacts";
const HEADERS = { "content-type": "application/json", "x-forwarded-for": "203.0.113.9" };

const archive = (kind: string, contactId: string, body: unknown) =>
  archiveRoute.POST(
    new Request(`${BASE}/${kind}/${contactId}/archive`, { method: "POST", body: JSON.stringify(body), headers: HEADERS }),
    { params: Promise.resolve({ kind, contactId }) },
  );

const asActor = (actor: SalesActor) => requireSalesUserMock.mockResolvedValue(actor);

/** Every write the fake database saw, in any table. */
const allWrites = () =>
  Object.values(db).flatMap((delegate) =>
    typeof delegate === "function"
      ? []
      : Object.entries(delegate)
          .filter(([name]) => /^(create|createMany|update|updateMany|upsert|delete|deleteMany)$/.test(name))
          .flatMap(([, fn]) => (fn as ReturnType<typeof vi.fn>).mock.calls),
  );

const SARAH = { id: "p1", name: "Sarah Example", ownerId: "r", archivedAt: null, mergedIntoId: null };
const OAK = { id: "o1", name: "Oak Creek Dental", ownerId: "r", archivedAt: null, mergedIntoId: null };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  for (const delegate of Object.values(db)) {
    if (typeof delegate === "function") delegate.mockClear();
    else for (const fn of Object.values(delegate)) (fn as ReturnType<typeof vi.fn>).mockClear();
  }
  state.people = [
    { ...SARAH },
    // Already archived, so a restore can find it.
    { ...SARAH, id: "p-archived", name: "Sarah E.", archivedAt: ARCHIVED_AT },
    // Merged into p1: archived with the id it went to, so it is never brought back through its old id.
    { ...SARAH, id: "p-merged", name: "Sarah M.", archivedAt: ARCHIVED_AT, mergedIntoId: "p1" },
  ];
  state.organizations = [{ ...OAK }, { ...OAK, id: "o-archived", name: "Elm Dental", archivedAt: ARCHIVED_AT }];
  state.misses = 0;
  state.audits = [];
  requireSalesUserMock.mockReset().mockResolvedValue(owner);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("POST /api/sales/contacts/[kind]/[contactId]/archive: archive", () => {
  it("lets the owner archive a person with one guarded write", async () => {
    const res = await archive("people", "p1", { archived: true });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(db.salesPerson.findFirst.mock.calls).toEqual([
      [
        {
          where: { id: "p1", mergedIntoId: null, archivedAt: null, OR: SEE_OWN_R },
          select: { ownerId: true, archivedAt: true },
        },
      ],
    ]);
    expect(db.salesPerson.updateMany.mock.calls).toEqual([
      [{ where: { id: "p1", archivedAt: null, mergedIntoId: null }, data: { archivedAt: NOW } }],
    ]);
    expect(state.people[0].archivedAt).toEqual(NOW);
    expect(db.$transaction).toHaveBeenCalledTimes(1);
  });

  it("lets the owner archive an organization", async () => {
    const res = await archive("organizations", "o1", { archived: true });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(db.salesOrganization.updateMany.mock.calls).toEqual([
      [{ where: { id: "o1", archivedAt: null, mergedIntoId: null }, data: { archivedAt: NOW } }],
    ]);
    expect(state.organizations[0].archivedAt).toEqual(NOW);
    expect(db.salesPerson.updateMany).not.toHaveBeenCalled();
  });

  it("lets an admin archive a contact they do not own", async () => {
    asActor(admin);
    const res = await archive("people", "p1", { archived: true });

    expect(res.status).toBe(200);
    expect(state.people[0].archivedAt).toEqual(NOW);
    expect(state.audits[0]).toMatchObject({ actorId: "z" });
  });

  it("refuses someone who sees the contact through their own deal but does not own it", async () => {
    state.people[0].dealOwnerIds = ["b"];
    asActor(otherRep);
    const rep = await archive("people", "p1", { archived: true });

    expect(rep.status).toBe(403);
    expect(await rep.json()).toEqual({ error: "Only the contact's owner or an admin can change this contact." });

    asActor(seesAll);
    const everyone = await archive("people", "p1", { archived: true });
    expect(everyone.status).toBe(403);

    expect(state.people[0].archivedAt).toBeNull();
    expect(allWrites()).toEqual([]);
  });

  it("answers not found to someone who cannot see the contact, so its existence is not confirmed", async () => {
    asActor(otherRep);
    const res = await archive("people", "p1", { archived: true });

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Contact not found." });
    expect(state.people[0].archivedAt).toBeNull();
    expect(allWrites()).toEqual([]);
  });

  it("writes one history row naming the contact, the change and who made it", async () => {
    const res = await archive("people", "p1", { archived: true });

    expect(res.status).toBe(200);
    expect(state.audits).toEqual([
      expect.objectContaining({
        entityType: "SalesPerson",
        entityId: "p1",
        action: "archived",
        actorType: "USER",
        actorId: "r",
        before: { archivedAt: null },
        after: { archivedAt: "2026-12-03T16:00:00.000Z" },
        ipAddress: "203.0.113.9",
      }),
    ]);

    await archive("organizations", "o1", { archived: true });
    expect(state.audits[1]).toMatchObject({ entityType: "SalesOrganization", entityId: "o1", action: "archived" });
  });

  it("answers not found the second time, with one write and one history row", async () => {
    expect((await archive("people", "p1", { archived: true })).status).toBe(200);
    const again = await archive("people", "p1", { archived: true });

    expect(again.status).toBe(404);
    expect(await again.json()).toEqual({ error: "Contact not found." });
    expect(db.salesPerson.updateMany).toHaveBeenCalledTimes(1);
    expect(state.audits).toHaveLength(1);
  });

  it("answers not found and writes no history when another request archived it first", async () => {
    state.misses = 1;
    const res = await archive("people", "p1", { archived: true });

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Contact not found." });
    expect(state.audits).toEqual([]);
  });

  it("changes nothing but the contact's own archived date and its history row", async () => {
    state.people[0].dealOwnerIds = ["r"];
    state.people[0].leadOwnerIds = ["r"];
    await archive("people", "p1", { archived: true });
    await archive("organizations", "o1", { archived: true });

    // Grouped by table: the person's write, the organization's, then the two history rows. No deal, lead, note or activity write.
    expect(allWrites()).toEqual([
      [{ where: { id: "p1", archivedAt: null, mergedIntoId: null }, data: { archivedAt: NOW } }],
      [{ where: { id: "o1", archivedAt: null, mergedIntoId: null }, data: { archivedAt: NOW } }],
      [{ data: expect.objectContaining({ entityType: "SalesPerson", entityId: "p1", action: "archived" }) }],
      [{ data: expect.objectContaining({ entityType: "SalesOrganization", entityId: "o1", action: "archived" }) }],
    ]);
  });
});

describe("POST /api/sales/contacts/[kind]/[contactId]/archive: restore", () => {
  it("lets the owner restore an archived contact, clearing its archived date", async () => {
    const person = await archive("people", "p-archived", { archived: false });
    expect(person.status).toBe(200);
    expect(await person.json()).toEqual({ ok: true });
    expect(db.salesPerson.findFirst.mock.calls[0][0].where).toEqual({
      id: "p-archived",
      mergedIntoId: null,
      archivedAt: { not: null },
      OR: SEE_OWN_R,
    });
    expect(db.salesPerson.updateMany.mock.calls).toEqual([
      [{ where: { id: "p-archived", archivedAt: { not: null }, mergedIntoId: null }, data: { archivedAt: null } }],
    ]);
    expect(state.people[1].archivedAt).toBeNull();

    const organization = await archive("organizations", "o-archived", { archived: false });
    expect(organization.status).toBe(200);
    expect(state.organizations[1].archivedAt).toBeNull();
  });

  it("writes a restored history row holding the date it had", async () => {
    await archive("people", "p-archived", { archived: false });
    await archive("organizations", "o-archived", { archived: false });

    expect(state.audits).toEqual([
      expect.objectContaining({
        entityType: "SalesPerson",
        entityId: "p-archived",
        action: "restored",
        actorId: "r",
        before: { archivedAt: "2026-11-20T10:00:00.000Z" },
        after: { archivedAt: null },
      }),
      expect.objectContaining({
        entityType: "SalesOrganization",
        entityId: "o-archived",
        action: "restored",
        before: { archivedAt: "2026-11-20T10:00:00.000Z" },
        after: { archivedAt: null },
      }),
    ]);
  });

  it("answers not found for a contact that is not archived, writing nothing", async () => {
    const res = await archive("people", "p1", { archived: false });

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Contact not found." });
    expect(allWrites()).toEqual([]);
  });

  it("answers not found for a contact that was merged into another, writing nothing", async () => {
    asActor(admin);
    const res = await archive("people", "p-merged", { archived: false });

    expect(res.status).toBe(404);
    expect(state.people[2].archivedAt).toEqual(ARCHIVED_AT);
    expect(allWrites()).toEqual([]);
  });

  it("refuses a non-owner a restore, and lets an admin restore it", async () => {
    state.people[1].dealOwnerIds = ["b"];
    asActor(otherRep);
    const notYours = await archive("people", "p-archived", { archived: false });
    expect(notYours.status).toBe(403);
    expect(state.people[1].archivedAt).toEqual(ARCHIVED_AT);
    expect(allWrites()).toEqual([]);

    asActor(admin);
    expect((await archive("people", "p-archived", { archived: false })).status).toBe(200);
    expect(state.people[1].archivedAt).toBeNull();
  });
});

describe("POST /api/sales/contacts/[kind]/[contactId]/archive: input", () => {
  it.each([[{}], [{ archived: "yes" }], [{ archived: true, extra: 1 }]])("refuses %j and writes nothing", async (body) => {
    const res = await archive("people", "p1", body);

    expect(res.status).toBe(400);
    expect(db.$transaction).not.toHaveBeenCalled();
    expect(allWrites()).toEqual([]);
  });

  it("answers Invalid input for a body without a true or false", async () => {
    const res = await archive("people", "p1", {});

    expect(await res.json()).toEqual({ error: "Invalid input." });
  });

  it("refuses an unknown kind, and someone without Sales access, writing nothing", async () => {
    const unknown = await archive("widgets", "p1", { archived: true });
    expect(unknown.status).toBe(400);
    expect(await unknown.json()).toEqual({ error: "Invalid input." });

    requireSalesUserMock.mockRejectedValue(new PermissionError(403, "You don't have access to Sales."));
    const denied = await archive("people", "p1", { archived: true });
    expect(denied.status).toBe(403);
    expect(await denied.json()).toEqual({ error: "You don't have access to Sales." });

    expect(db.$transaction).not.toHaveBeenCalled();
    expect(allWrites()).toEqual([]);
  });
});

describe("the default Contacts list hides archived contacts", () => {
  const query = (tab: "people" | "organizations") => ({ tab, scope: "everyone" as const, q: "", cursor: null });

  it.each([
    ["an admin", admin],
    ["a rep", owner],
  ])("leaves an archived person out of the people list for %s", async (_who, actor) => {
    state.people = [
      { ...SARAH, _count: { deals: 0 }, organization: null },
      { ...SARAH, id: "p-gone", name: "Archived Person", archivedAt: ARCHIVED_AT, _count: { deals: 0 }, organization: null },
    ];
    const page = await loadContactRows(actor, query("people"));

    expect(db.salesPerson.findMany.mock.calls[0][0].where).toMatchObject({ archivedAt: null });
    expect(page.rows.map((row) => row.id)).toEqual(["p1"]);
  });

  it.each([
    ["an admin", admin],
    ["a rep", owner],
  ])("leaves an archived organization out of the organizations list for %s", async (_who, actor) => {
    state.organizations = [
      { ...OAK, people: [], _count: { deals: 0 } },
      { ...OAK, id: "o-gone", name: "Archived Practice", archivedAt: ARCHIVED_AT, people: [], _count: { deals: 0 } },
    ];
    const page = await loadContactRows(actor, query("organizations"));

    expect(db.salesOrganization.findMany.mock.calls[0][0].where).toMatchObject({ archivedAt: null });
    expect(page.rows.map((row) => row.id)).toEqual(["o1"]);
  });
});
