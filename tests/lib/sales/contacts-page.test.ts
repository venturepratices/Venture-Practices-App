import fs from "node:fs";
import path from "node:path";

import { beforeEach, describe, expect, it, vi } from "vitest";

// The Contacts page: its URL query (client-safe parser and serializer), the
// People and Organizations lists a person may see (Decision 18, A4), never a
// person's email or phone, open-deal counts that carry the same owner filter as
// the Deals board, pages of 50 by name, and the GET route behind "Show more".
// Run with a fake database and a fake Sales gate; nothing here reaches a real
// database or a real session.

const requireSalesUserMock = vi.fn();
vi.mock("@/lib/sales/access", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/sales/access")>();
  return { ...actual, requireSalesUser: () => requireSalesUserMock() };
});
vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));

type Row = Record<string, unknown>;
type Args = { where: Row; select: Row; [key: string]: unknown };
type SalesActor = import("@/lib/sales/access").SalesActor;
type ContactsQuery = import("@/lib/sales/contacts-query").ContactsQuery;

const rep: SalesActor = { userId: "r", isAdmin: false, seesAllDeals: false, via: "user" };
const seesAll: SalesActor = { userId: "s", isAdmin: false, seesAllDeals: true, via: "user" };
const admin: SalesActor = { userId: "b", isAdmin: true, seesAllDeals: true, via: "user" };

const MEMBERS = [
  { id: "b", name: "Ben S." },
  { id: "r", name: "Robert O." },
];

const state = { people: [] as Row[], organizations: [] as Row[], auditRows: [] as Row[] };

const db = {
  salesPerson: { findMany: vi.fn<(args: Args) => Promise<unknown>>(async () => state.people) },
  salesOrganization: { findMany: vi.fn<(args: Args) => Promise<unknown>>(async () => state.organizations) },
  teamMember: { findMany: vi.fn<(args: Args) => Promise<unknown>>(async () => MEMBERS) },
  // Honors the three filters the archived lookup sends and, when asked, the newest-first order, so a
  // lookup that forgot to sort would read the oldest row and fail.
  salesAuditLog: {
    findMany: vi.fn<(args: Args) => Promise<unknown>>(async ({ where, orderBy }) => {
      const { entityType, entityId, action } = where as { entityType: string; entityId: { in: string[] }; action: string };
      const matching = state.auditRows.filter(
        (row) => row.entityType === entityType && entityId.in.includes(row.entityId as string) && row.action === action,
      );
      const newestFirst = (orderBy as Row[] | undefined)?.some((order) => order.at === "desc");
      return newestFirst ? [...matching].sort((a, b) => (b.at as Date).getTime() - (a.at as Date).getTime()) : matching;
    }),
  },
};
vi.mock("@/lib/prisma", () => ({ prisma: db }));

const { parseContactsQuery, contactsQueryToSearch, contactKindFromPath, CONTACT_PATHS } = await import(
  "@/lib/sales/contacts-query"
);
const { loadContactRows, loadContactsPage } = await import("@/lib/sales/contacts-page");
const contactsRoute = await import("@/app/api/sales/contacts/[kind]/route");
const { PermissionError } = await import("@/lib/permissions");

const DEFAULTS: ContactsQuery = { tab: "people", scope: "everyone", q: "", cursor: null };
const query = (patch: Partial<ContactsQuery> = {}): ContactsQuery => ({ ...DEFAULTS, ...patch });

// What a see-own rep ("r") may see, written out by hand (Decision 18): their
// own contacts and the ones on a live deal or lead they own.
const REP_VISIBLE = {
  archivedAt: null,
  OR: [
    { ownerId: "r" },
    { deals: { some: { ownerId: "r", archivedAt: null } } },
    { leads: { some: { ownerId: "r", archivedAt: null } } },
  ],
};
const ALL_VISIBLE = { archivedAt: null };

// The Archived view (DJ's rule): an admin sees every archived contact, anyone else only the ones
// they own (not the see-all-deals rule), and a contact archived by a merge is never listed.
const ALL_ARCHIVED = { archivedAt: { not: null }, mergedIntoId: null };
const archivedOwnedBy = (userId: string) => ({ ...ALL_ARCHIVED, ownerId: userId });

const repOpenDeals = { deals: { where: { status: "OPEN", archivedAt: null, ownerId: "r" } } };
const everyOpenDeal = { deals: { where: { status: "OPEN", archivedAt: null } } };

const storedPerson = (i: number, extra: Row = {}): Row => ({
  id: `p${i}`,
  name: `Person ${i}`,
  ownerId: "r",
  organization: null,
  _count: { deals: 0 },
  ...extra,
});
const storedOrganization = (i: number, extra: Row = {}): Row => ({
  id: `o${i}`,
  name: `Practice ${i}`,
  ownerId: "r",
  people: [],
  _count: { deals: 0 },
  ...extra,
});
const manyPeople = (count: number) => Array.from({ length: count }, (_, i) => storedPerson(i + 1));

const ARCHIVED_AT = new Date("2026-12-01T10:00:00.000Z");
const archivedPerson = (i: number, extra: Row = {}) => storedPerson(i, { archivedAt: ARCHIVED_AT, ...extra });
const archivedOrganization = (i: number, extra: Row = {}) =>
  storedOrganization(i, { archivedAt: ARCHIVED_AT, _count: { deals: 0, people: 0 }, ...extra });
/** A history row: who archived (or restored) a contact, and when. */
const auditRow = (entityId: string, at: string, extra: Row = {}): Row => ({
  entityType: "SalesPerson",
  entityId,
  action: "archived",
  actorType: "USER",
  actorId: "b",
  at: new Date(at),
  ...extra,
});

const personArgs = (call = 0) => db.salesPerson.findMany.mock.calls[call][0];
const organizationArgs = (call = 0) => db.salesOrganization.findMany.mock.calls[call][0];

beforeEach(() => {
  for (const delegate of Object.values(db)) for (const fn of Object.values(delegate)) fn.mockClear();
  state.people = [];
  state.organizations = [];
  state.auditRows = [];
  requireSalesUserMock.mockReset().mockResolvedValue(rep);
});

describe("contacts-query", () => {
  it("parses the Contacts URL", () => {
    expect(parseContactsQuery({})).toEqual({ tab: "people", scope: "everyone", q: "", cursor: null });
    expect(parseContactsQuery({ tab: "organizations", scope: "mine", q: " oak " })).toEqual({
      tab: "organizations",
      scope: "mine",
      q: "oak",
      cursor: null,
    });
    expect(parseContactsQuery({ tab: "deals" }).tab).toBe("people");
    expect(parseContactsQuery({ scope: "all" }).scope).toBe("everyone");
    expect(contactsQueryToSearch({ tab: "organizations", scope: "mine", q: "oak", cursor: "x" })).toBe(
      "tab=organizations&scope=mine&q=oak",
    );
    expect(contactsQueryToSearch(DEFAULTS)).toBe("");
    expect(contactsQueryToSearch(query({ q: "oak" }))).toBe("q=oak");
    expect(contactKindFromPath("people")).toBe("person");
    expect(contactKindFromPath("organizations")).toBe("organization");
    expect(contactKindFromPath("deals")).toBeNull();
    expect(contactKindFromPath("constructor")).toBeNull();
    expect(CONTACT_PATHS).toEqual({ person: "people", organization: "organizations" });
  });

  it("ignores a one-letter search, cuts a long one, and reads the first of a repeated param", () => {
    expect(parseContactsQuery({ q: "o" }).q).toBe("");
    expect(parseContactsQuery({ q: "x".repeat(150) }).q).toBe("x".repeat(100));
    expect(parseContactsQuery({ tab: ["organizations", "people"], q: ["oak", "elm"] })).toEqual({
      tab: "organizations",
      scope: "everyone",
      q: "oak",
      cursor: null,
    });
  });

  it("keeps a cursor of 1 to 64 characters and drops anything else", () => {
    expect(parseContactsQuery({ cursor: "p9" }).cursor).toBe("p9");
    expect(parseContactsQuery({ cursor: "c".repeat(64) }).cursor).toBe("c".repeat(64));
    expect(parseContactsQuery({ cursor: "c".repeat(65) }).cursor).toBeNull();
    expect(parseContactsQuery({ cursor: "" }).cursor).toBeNull();
  });

  it("reads the archived scope, writes it back, and sends any other scope to everyone", () => {
    expect(parseContactsQuery({ scope: "archived" })).toEqual({ tab: "people", scope: "archived", q: "", cursor: null });
    expect(parseContactsQuery({ tab: "organizations", scope: ["archived", "mine"], q: "oak" })).toEqual({
      tab: "organizations",
      scope: "archived",
      q: "oak",
      cursor: null,
    });
    expect(parseContactsQuery({ scope: "archive" }).scope).toBe("everyone");
    expect(parseContactsQuery({ scope: "Archived" }).scope).toBe("everyone");
    expect(parseContactsQuery({ scope: "" }).scope).toBe("everyone");

    expect(contactsQueryToSearch(query({ scope: "archived" }))).toBe("scope=archived");
    expect(contactsQueryToSearch(query({ tab: "organizations", scope: "archived", q: "oak", cursor: "x" }))).toBe(
      "tab=organizations&scope=archived&q=oak",
    );
    // Written, then read back, it is the same query (the cursor is never written).
    const archived = query({ tab: "organizations", scope: "archived", q: "oak" });
    expect(parseContactsQuery(Object.fromEntries(new URLSearchParams(contactsQueryToSearch(archived))))).toEqual(archived);
  });

  it("is client-safe: no prisma and no next server imports", () => {
    const source = fs.readFileSync(path.join(process.cwd(), "src", "lib", "sales", "contacts-query.ts"), "utf8");
    const imports = source.split("\n").filter((line) => line.startsWith("import "));

    for (const line of imports) {
      expect(line, line).not.toMatch(/@\/lib\/prisma|from "next\/|server-only|@\/generated\/prisma\/client/);
      if (line.includes("@/generated/prisma")) expect(line, line).toMatch(/^import type /);
    }
  });
});

describe("loadContactRows: people", () => {
  it("lists people the person may see, never their email or phone", async () => {
    state.people = [
      storedPerson(1, { name: "Sarah K.", organization: { name: "Oak Creek Dental", archivedAt: null }, _count: { deals: 2 } }),
      storedPerson(2, { name: "Laura B.", ownerId: "b" }),
    ];
    const page = await loadContactRows(rep, query());

    expect(db.salesPerson.findMany).toHaveBeenCalledTimes(1);
    expect(personArgs()).toEqual({
      where: REP_VISIBLE,
      select: {
        id: true,
        name: true,
        ownerId: true,
        organization: { select: { name: true, archivedAt: true } },
        _count: { select: repOpenDeals },
      },
      orderBy: [{ name: "asc" }, { id: "asc" }],
      take: 51,
    });
    // Lists never read a person's email or phone (spec 3.10).
    const select = JSON.stringify(personArgs().select);
    expect(select).not.toContain('"email"');
    expect(select).not.toContain('"phone"');
    expect(db.salesOrganization.findMany).not.toHaveBeenCalled();
    expect(page).toEqual({
      rows: [
        { kind: "person", id: "p1", name: "Sarah K.", organizationName: "Oak Creek Dental", organizationArchived: false, openDeals: 2, ownerId: "r" },
        { kind: "person", id: "p2", name: "Laura B.", organizationName: null, organizationArchived: false, openDeals: 0, ownerId: "b" },
      ],
      nextCursor: null,
    });
  });

  it("marks a person whose organization is archived, and nobody else, so the list can tag the name", async () => {
    state.people = [
      storedPerson(1, { name: "Maria L.", organization: { name: "Test Org", archivedAt: ARCHIVED_AT } }),
      storedPerson(2, { name: "Sarah K.", organization: { name: "Oak Creek Dental", archivedAt: null } }),
      storedPerson(3, { name: "Laura B." }),
    ];
    const page = await loadContactRows(rep, query());

    expect(page.rows.map((row) => [row.id, (row as { organizationArchived: boolean }).organizationArchived])).toEqual([
      ["p1", true],
      ["p2", false],
      ["p3", false],
    ]);
    // The row says only that it is archived, never when.
    expect(JSON.stringify(page.rows)).not.toContain("2026-12-01");
  });

  it("counts every open deal for an admin or someone who sees everyone's", async () => {
    for (const actor of [admin, seesAll]) {
      db.salesPerson.findMany.mockClear();
      await loadContactRows(actor, query());

      expect(personArgs().where, actor.userId).toEqual(ALL_VISIBLE);
      expect(personArgs().select._count, actor.userId).toEqual({ select: everyOpenDeal });
    }
  });

  it("searches by name without loosening who is visible", async () => {
    await loadContactRows(rep, query({ q: "oak" }));

    expect(personArgs().where).toEqual({
      AND: [
        REP_VISIBLE,
        {
          OR: [
            { name: { contains: "oak", mode: "insensitive" } },
            { organization: { name: { contains: "oak", mode: "insensitive" } } },
          ],
        },
      ],
    });
  });

  it("Just me means contacts I own", async () => {
    await loadContactRows(rep, query({ scope: "mine" }));
    expect(personArgs().where).toEqual({ archivedAt: null, ownerId: "r" });

    await loadContactRows(admin, query({ scope: "mine" }));
    expect(personArgs(1).where).toEqual({ archivedAt: null, ownerId: "b" });
  });

  it("pages by 50", async () => {
    state.people = manyPeople(51);
    const page = await loadContactRows(rep, query());

    expect(page.rows).toHaveLength(50);
    expect(page.rows.map((row) => row.id)).toEqual(manyPeople(50).map((row) => row.id));
    expect(page.nextCursor).toBe("p50");
    expect(personArgs()).not.toHaveProperty("cursor");

    await loadContactRows(rep, query({ cursor: "p50" }));
    expect(personArgs(1)).toMatchObject({ cursor: { id: "p50" }, skip: 1, take: 51 });
  });

  it("answers no cursor on the last page", async () => {
    state.people = manyPeople(50);
    const page = await loadContactRows(rep, query());

    expect(page.rows).toHaveLength(50);
    expect(page.nextCursor).toBeNull();
  });
});

describe("loadContactRows: organizations", () => {
  const organizationsQuery = (patch: Partial<ContactsQuery> = {}) => query({ tab: "organizations", ...patch });

  it("lists organizations with owner-filtered counts", async () => {
    state.organizations = [storedOrganization(1, { name: "Oak Creek Dental", _count: { deals: 3 } })];
    const page = await loadContactRows(rep, organizationsQuery());

    expect(db.salesOrganization.findMany).toHaveBeenCalledTimes(1);
    expect(db.salesPerson.findMany).not.toHaveBeenCalled();
    expect(organizationArgs()).toEqual({
      where: REP_VISIBLE,
      select: {
        id: true,
        name: true,
        ownerId: true,
        people: { where: REP_VISIBLE, orderBy: [{ createdAt: "asc" }, { id: "asc" }], take: 1, select: { name: true } },
        _count: { select: repOpenDeals },
      },
      orderBy: [{ name: "asc" }, { id: "asc" }],
      take: 51,
    });
    const select = JSON.stringify(organizationArgs().select);
    expect(select).not.toContain('"email"');
    expect(select).not.toContain('"phone"');
    expect(page.rows[0]).toMatchObject({ kind: "organization", id: "o1", openDeals: 3 });

    db.salesOrganization.findMany.mockClear();
    await loadContactRows(admin, organizationsQuery());
    expect(organizationArgs().select._count).toEqual({ select: everyOpenDeal });
  });

  it("names an organization's first visible person", async () => {
    state.organizations = [
      storedOrganization(1, { name: "Oak Creek Dental", people: [{ name: "Sarah K." }], _count: { deals: 1 } }),
      storedOrganization(2, { name: "Elm Street Dental", ownerId: "b" }),
    ];
    const page = await loadContactRows(rep, organizationsQuery());

    expect(page).toEqual({
      rows: [
        { kind: "organization", id: "o1", name: "Oak Creek Dental", contactName: "Sarah K.", openDeals: 1, ownerId: "r" },
        { kind: "organization", id: "o2", name: "Elm Street Dental", contactName: null, openDeals: 0, ownerId: "b" },
      ],
      nextCursor: null,
    });

    db.salesOrganization.findMany.mockClear();
    await loadContactRows(admin, organizationsQuery());
    expect((organizationArgs().select.people as Row).where).toEqual(ALL_VISIBLE);
  });

  it("searches by name without loosening who is visible", async () => {
    await loadContactRows(rep, organizationsQuery({ q: "oak" }));

    expect(organizationArgs().where).toEqual({ AND: [REP_VISIBLE, { name: { contains: "oak", mode: "insensitive" } }] });
  });

  it("Just me means organizations I own", async () => {
    await loadContactRows(rep, organizationsQuery({ scope: "mine" }));
    expect(organizationArgs().where).toEqual({ archivedAt: null, ownerId: "r" });
  });

  it("pages by 50", async () => {
    state.organizations = Array.from({ length: 51 }, (_, i) => storedOrganization(i + 1));
    const page = await loadContactRows(rep, organizationsQuery());

    expect(page.rows).toHaveLength(50);
    expect(page.nextCursor).toBe("o50");

    await loadContactRows(rep, organizationsQuery({ cursor: "o50" }));
    expect(organizationArgs(1)).toMatchObject({ cursor: { id: "o50" }, skip: 1, take: 51 });
  });
});

describe("loadContactRows: archived scope", () => {
  const archivedQuery = (patch: Partial<ContactsQuery> = {}) => query({ scope: "archived", ...patch });
  const archivedOrganizationsQuery = (patch: Partial<ContactsQuery> = {}) => archivedQuery({ tab: "organizations", ...patch });

  describe("who sees what", () => {
    it("lists every archived person for an admin, and never a live one or a merged-away one", async () => {
      state.people = [archivedPerson(1, { ownerId: "r" }), archivedPerson(2, { ownerId: "b" })];
      const page = await loadContactRows(admin, archivedQuery());

      expect(personArgs()).toEqual({
        where: ALL_ARCHIVED,
        select: {
          id: true,
          name: true,
          ownerId: true,
          organization: { select: { name: true, archivedAt: true } },
          _count: { select: everyOpenDeal },
          archivedAt: true,
        },
        orderBy: [{ name: "asc" }, { id: "asc" }],
        take: 51,
      });
      expect(page.rows.map((row) => row.id)).toEqual(["p1", "p2"]);
      expect(db.salesOrganization.findMany).not.toHaveBeenCalled();
    });

    it("lists every archived organization for an admin, and never a live one or a merged-away one", async () => {
      state.organizations = [archivedOrganization(1), archivedOrganization(2, { ownerId: "b" })];
      const page = await loadContactRows(admin, archivedOrganizationsQuery());

      expect(organizationArgs().where).toEqual(ALL_ARCHIVED);
      expect(page.rows.map((row) => row.id)).toEqual(["o1", "o2"]);
      expect(db.salesPerson.findMany).not.toHaveBeenCalled();
    });

    it("lists only the archived contacts a rep owns", async () => {
      await loadContactRows(rep, archivedQuery());
      await loadContactRows(rep, archivedOrganizationsQuery());

      expect(personArgs().where).toEqual(archivedOwnedBy("r"));
      expect(organizationArgs().where).toEqual(archivedOwnedBy("r"));
    });

    it("does not widen it for someone who sees everyone's deals", async () => {
      await loadContactRows(seesAll, archivedQuery());
      await loadContactRows(seesAll, archivedOrganizationsQuery());

      expect(personArgs().where).toEqual(archivedOwnedBy("s"));
      expect(organizationArgs().where).toEqual(archivedOwnedBy("s"));
    });

    it("keeps archived contacts out of Everyone and Just me", async () => {
      for (const scope of ["everyone", "mine"] as const) {
        for (const actor of [admin, rep]) {
          db.salesPerson.findMany.mockClear();
          db.salesOrganization.findMany.mockClear();
          await loadContactRows(actor, query({ scope }));
          await loadContactRows(actor, query({ scope, tab: "organizations" }));

          const label = `${actor.userId} ${scope}`;
          expect(personArgs().where, label).toMatchObject({ archivedAt: null });
          expect(organizationArgs().where, label).toMatchObject({ archivedAt: null });
          expect(JSON.stringify(personArgs().where), label).not.toContain("mergedIntoId");
        }
      }
    });

    it("never reads the history for Everyone or Just me", async () => {
      state.people = [storedPerson(1)];
      await loadContactRows(admin, query());
      await loadContactRows(rep, query({ scope: "mine" }));
      await loadContactRows(admin, query({ tab: "organizations" }));

      expect(db.salesAuditLog.findMany).not.toHaveBeenCalled();
    });
  });

  describe("the rows", () => {
    it("carries when each person was archived and by whom, and the organization name", async () => {
      state.people = [
        archivedPerson(1, { name: "Sarah K.", organization: { name: "Oak Creek Dental", archivedAt: null }, _count: { deals: 2 } }),
        archivedPerson(2, { name: "Laura B.", ownerId: "b", archivedAt: new Date("2026-11-20T08:30:00.000Z") }),
      ];
      state.auditRows = [
        auditRow("p1", "2026-12-01T10:00:00.000Z", { actorId: "b" }),
        auditRow("p2", "2026-11-20T08:30:00.000Z", { actorId: "r" }),
      ];
      const page = await loadContactRows(rep, archivedQuery());

      expect(page).toEqual({
        rows: [
          {
            kind: "person",
            id: "p1",
            name: "Sarah K.",
            organizationName: "Oak Creek Dental",
            organizationArchived: false,
            openDeals: 2,
            ownerId: "r",
            archivedAt: "2026-12-01T10:00:00.000Z",
            archivedById: "b",
          },
          {
            kind: "person",
            id: "p2",
            name: "Laura B.",
            organizationName: null,
            organizationArchived: false,
            openDeals: 0,
            ownerId: "b",
            archivedAt: "2026-11-20T08:30:00.000Z",
            archivedById: "r",
          },
        ],
        nextCursor: null,
      });
      // Plain values only: the whole page survives JSON.
      expect(JSON.parse(JSON.stringify(page))).toEqual(page);
    });

    it("carries when each organization was archived, by whom, and how many live people it has", async () => {
      state.organizations = [
        archivedOrganization(1, { name: "Oak Creek Dental", people: [{ name: "Sarah K." }], _count: { deals: 1, people: 2 } }),
        archivedOrganization(2, { name: "Elm Street Dental", ownerId: "b" }),
      ];
      state.auditRows = [auditRow("o1", "2026-12-01T10:00:00.000Z", { entityType: "SalesOrganization", actorId: "b" })];
      const page = await loadContactRows(admin, archivedOrganizationsQuery());

      expect(organizationArgs()).toEqual({
        where: ALL_ARCHIVED,
        select: {
          id: true,
          name: true,
          ownerId: true,
          people: { where: ALL_VISIBLE, orderBy: [{ createdAt: "asc" }, { id: "asc" }], take: 1, select: { name: true } },
          // The people this viewer may see (live ones, as in the Contact column), never more.
          _count: { select: { ...everyOpenDeal, people: { where: ALL_VISIBLE } } },
          archivedAt: true,
        },
        orderBy: [{ name: "asc" }, { id: "asc" }],
        take: 51,
      });
      expect(page).toEqual({
        rows: [
          {
            kind: "organization",
            id: "o1",
            name: "Oak Creek Dental",
            contactName: "Sarah K.",
            openDeals: 1,
            ownerId: "r",
            archivedAt: "2026-12-01T10:00:00.000Z",
            archivedById: "b",
            peopleCount: 2,
          },
          {
            kind: "organization",
            id: "o2",
            name: "Elm Street Dental",
            contactName: null,
            openDeals: 0,
            ownerId: "b",
            archivedAt: "2026-12-01T10:00:00.000Z",
            archivedById: null,
            peopleCount: 0,
          },
        ],
        nextCursor: null,
      });
    });

    it("counts only the people a see-own rep may see, so an archived organization never gives away how many more it has", async () => {
      // The database answers the narrowed count: 1 visible person out of the organization's 3 live ones.
      state.organizations = [
        archivedOrganization(1, { name: "Oak Creek Dental", people: [{ name: "Sarah K." }], _count: { deals: 0, people: 1 } }),
      ];
      const page = await loadContactRows(rep, archivedOrganizationsQuery());

      // The same viewer filter the Contact column uses, not "every live person".
      expect(organizationArgs().select._count).toEqual({ select: { ...repOpenDeals, people: { where: REP_VISIBLE } } });
      expect(organizationArgs().select.people).toMatchObject({ where: REP_VISIBLE });
      expect(page.rows[0]).toMatchObject({ contactName: "Sarah K.", peopleCount: 1 });
    });

    it("gives the Everyone and Just me rows only the one new key, organizationArchived, and nothing else new", async () => {
      state.people = [storedPerson(1)];
      state.organizations = [storedOrganization(1)];

      for (const scope of ["everyone", "mine"] as const) {
        const people = await loadContactRows(rep, query({ scope }));
        const organizations = await loadContactRows(rep, query({ scope, tab: "organizations" }));

        expect(Object.keys(people.rows[0]), scope).toEqual(["kind", "id", "name", "organizationName", "organizationArchived", "openDeals", "ownerId"]);
        expect(Object.keys(organizations.rows[0]), scope).toEqual(["kind", "id", "name", "contactName", "openDeals", "ownerId"]);
      }
    });
  });

  describe("who archived it", () => {
    it("reads the history once for the whole page, asking for the archived rows of just those people, newest first", async () => {
      state.people = [archivedPerson(1), archivedPerson(2), archivedPerson(3)];
      await loadContactRows(admin, archivedQuery());

      expect(db.salesAuditLog.findMany).toHaveBeenCalledTimes(1);
      expect(db.salesAuditLog.findMany.mock.calls[0][0]).toEqual({
        where: { entityType: "SalesPerson", entityId: { in: ["p1", "p2", "p3"] }, action: "archived" },
        orderBy: [{ at: "desc" }, { id: "desc" }],
        select: { entityId: true, actorType: true, actorId: true },
      });
    });

    it("asks for an organization's own history", async () => {
      state.organizations = [archivedOrganization(1), archivedOrganization(2)];
      await loadContactRows(admin, archivedOrganizationsQuery());

      expect(db.salesAuditLog.findMany).toHaveBeenCalledTimes(1);
      expect(db.salesAuditLog.findMany.mock.calls[0][0].where).toEqual({
        entityType: "SalesOrganization",
        entityId: { in: ["o1", "o2"] },
        action: "archived",
      });
    });

    it("names whoever archived it most recently (archived, restored, archived again)", async () => {
      state.people = [archivedPerson(1)];
      // Stored oldest first on purpose: only a newest-first lookup reads "r".
      state.auditRows = [
        auditRow("p1", "2026-10-01T09:00:00.000Z", { actorId: "b" }),
        auditRow("p1", "2026-10-02T09:00:00.000Z", { action: "restored", actorId: "b" }),
        auditRow("p1", "2026-12-01T10:00:00.000Z", { actorId: "r" }),
      ];
      const page = await loadContactRows(admin, archivedQuery());

      expect(page.rows[0]).toMatchObject({ id: "p1", archivedById: "r" });
    });

    it("answers null when there is no archived row for it", async () => {
      state.people = [archivedPerson(1), archivedPerson(2)];
      state.auditRows = [
        auditRow("p2", "2026-12-01T10:00:00.000Z", { actorId: "b" }),
        // Another kind of contact with the same id, and a restore: neither counts.
        auditRow("p1", "2026-12-01T10:00:00.000Z", { entityType: "SalesOrganization", actorId: "b" }),
        auditRow("p1", "2026-12-02T10:00:00.000Z", { action: "restored", actorId: "b" }),
      ];
      const page = await loadContactRows(admin, archivedQuery());

      expect(page.rows.map((row) => [row.id, (row as { archivedById?: string | null }).archivedById])).toEqual([
        ["p1", null],
        ["p2", "b"],
      ]);
    });

    it("answers null when it was not a person who archived it (a rule, an import, a webhook or a bot key)", async () => {
      state.people = [archivedPerson(1), archivedPerson(2), archivedPerson(3), archivedPerson(4)];
      state.auditRows = [
        auditRow("p1", "2026-12-01T10:00:00.000Z", { actorType: "SYSTEM", actorId: null }),
        auditRow("p2", "2026-12-01T10:00:00.000Z", { actorType: "WEBHOOK", actorId: null }),
        // A bot row carries the person it works for as its actorId; it is still not that person.
        auditRow("p3", "2026-12-01T10:00:00.000Z", { actorType: "BOT", actorId: "b" }),
        // The newest row decides, even when an older one has a person on it.
        auditRow("p4", "2026-11-01T10:00:00.000Z", { actorId: "b" }),
        auditRow("p4", "2026-12-01T10:00:00.000Z", { actorType: "SYSTEM", actorId: null }),
      ];
      const page = await loadContactRows(admin, archivedQuery());

      expect(page.rows.map((row) => (row as { archivedById?: string | null }).archivedById)).toEqual([null, null, null, null]);
    });

    it("does not read the history for an empty page", async () => {
      await loadContactRows(admin, archivedQuery());
      await loadContactRows(admin, archivedOrganizationsQuery());

      expect(db.salesAuditLog.findMany).not.toHaveBeenCalled();
    });
  });

  describe("paging and search", () => {
    it("pages by 50 by name, and the cursor carries on in the archived scope", async () => {
      state.people = Array.from({ length: 51 }, (_, i) => archivedPerson(i + 1));
      const first = await loadContactRows(admin, archivedQuery());

      expect(first.rows).toHaveLength(50);
      expect(first.nextCursor).toBe("p50");
      expect(personArgs()).toMatchObject({ where: ALL_ARCHIVED, orderBy: [{ name: "asc" }, { id: "asc" }], take: 51 });
      expect(personArgs()).not.toHaveProperty("cursor");
      // The history is read for the 50 rows shown, not the extra one read to know there is more.
      const asked = (db.salesAuditLog.findMany.mock.calls[0][0].where.entityId as { in: string[] }).in;
      expect(asked).toHaveLength(50);
      expect(asked).not.toContain("p51");

      state.people = [archivedPerson(51)];
      const next = await loadContactRows(admin, archivedQuery({ cursor: "p50" }));

      expect(personArgs(1)).toMatchObject({ where: ALL_ARCHIVED, cursor: { id: "p50" }, skip: 1, take: 51 });
      expect(next.rows.map((row) => row.id)).toEqual(["p51"]);
      expect(next.nextCursor).toBeNull();
    });

    it("pages organizations the same way", async () => {
      state.organizations = Array.from({ length: 51 }, (_, i) => archivedOrganization(i + 1));
      const page = await loadContactRows(admin, archivedOrganizationsQuery());

      expect(page.rows).toHaveLength(50);
      expect(page.nextCursor).toBe("o50");

      await loadContactRows(admin, archivedOrganizationsQuery({ cursor: "o50" }));
      expect(organizationArgs(1)).toMatchObject({ cursor: { id: "o50" }, skip: 1, take: 51 });
    });

    it("searches within the archived contacts without loosening who is visible", async () => {
      await loadContactRows(rep, archivedQuery({ q: "oak" }));
      await loadContactRows(rep, archivedOrganizationsQuery({ q: "oak" }));

      expect(personArgs().where).toEqual({
        AND: [
          archivedOwnedBy("r"),
          {
            OR: [
              { name: { contains: "oak", mode: "insensitive" } },
              { organization: { name: { contains: "oak", mode: "insensitive" } } },
            ],
          },
        ],
      });
      expect(organizationArgs().where).toEqual({
        AND: [archivedOwnedBy("r"), { name: { contains: "oak", mode: "insensitive" } }],
      });
    });
  });
});

describe("loadContactsPage: archived scope", () => {
  it("answers the first archived page with the members to name who archived each contact", async () => {
    state.people = [archivedPerson(1, { name: "Sarah K." })];
    state.auditRows = [auditRow("p1", "2026-12-01T10:00:00.000Z", { actorId: "b" })];
    const data = await loadContactsPage(admin, query({ scope: "archived", cursor: "p50" }));

    expect(personArgs()).not.toHaveProperty("cursor");
    expect(personArgs().where).toEqual(ALL_ARCHIVED);
    expect(data.query).toEqual({ tab: "people", scope: "archived", q: "", cursor: null });
    expect(data.rows).toEqual([
      {
        kind: "person",
        id: "p1",
        name: "Sarah K.",
        organizationName: null,
        organizationArchived: false,
        openDeals: 0,
        ownerId: "r",
        archivedAt: "2026-12-01T10:00:00.000Z",
        archivedById: "b",
      },
    ]);
    expect(data.members).toEqual(MEMBERS);
  });
});

describe("loadContactsPage", () => {
  it("answers the first page, the team members and whether to offer Everyone / Just me", async () => {
    state.people = [storedPerson(1, { name: "Sarah K." })];
    const data = await loadContactsPage(rep, query({ scope: "mine", cursor: "p50" }));

    expect(personArgs()).not.toHaveProperty("cursor");
    expect(personArgs()).not.toHaveProperty("skip");
    expect(data).toEqual({
      query: { tab: "people", scope: "mine", q: "", cursor: null },
      rows: [{ kind: "person", id: "p1", name: "Sarah K.", organizationName: null, organizationArchived: false, openDeals: 0, ownerId: "r" }],
      nextCursor: null,
      members: MEMBERS,
      canSeeEveryone: false,
    });
    expect((await loadContactsPage(admin, query())).canSeeEveryone).toBe(true);
    expect((await loadContactsPage(seesAll, query())).canSeeEveryone).toBe(true);
  });
});

describe("GET /api/sales/contacts/[kind]", () => {
  const get = (kind: string, search = "") =>
    contactsRoute.GET(new Request(`http://localhost/api/sales/contacts/${kind}${search}`), {
      params: Promise.resolve({ kind }),
    });
  const allQueries = () => Object.values(db).flatMap((delegate) => Object.values(delegate).flatMap((fn) => fn.mock.calls));

  it("answers one page of people, searched", async () => {
    state.people = [storedPerson(1, { name: "Sarah K.", organization: { name: "Oak Creek Dental", archivedAt: null } })];
    const res = await get("people", "?q=oak");

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      rows: [{ kind: "person", id: "p1", name: "Sarah K.", organizationName: "Oak Creek Dental", organizationArchived: false, openDeals: 0, ownerId: "r" }],
      nextCursor: null,
    });
    expect(personArgs().where).toMatchObject({ AND: [REP_VISIBLE, expect.anything()] });
  });

  it("reads the list from the path, not from a tab param", async () => {
    await get("organizations", "?tab=people&scope=mine&cursor=o50");

    expect(db.salesPerson.findMany).not.toHaveBeenCalled();
    expect(organizationArgs()).toMatchObject({ where: { archivedAt: null, ownerId: "r" }, cursor: { id: "o50" }, skip: 1 });
  });

  it("answers one page of the archived scope for \"Show more\"", async () => {
    requireSalesUserMock.mockResolvedValue(admin);
    state.organizations = [archivedOrganization(1, { _count: { deals: 0, people: 3 } })];
    const res = await get("organizations", "?scope=archived&cursor=o0");

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      rows: [{ kind: "organization", id: "o1", archivedAt: "2026-12-01T10:00:00.000Z", archivedById: null, peopleCount: 3 }],
      nextCursor: null,
    });
    expect(organizationArgs()).toMatchObject({ where: ALL_ARCHIVED, cursor: { id: "o0" }, skip: 1 });
  });

  it("refuses any other list", async () => {
    const res = await get("deals");

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "Invalid input." });
    expect(allQueries()).toEqual([]);
  });

  it("refuses someone without Sales access and reads nothing", async () => {
    requireSalesUserMock.mockRejectedValue(new PermissionError(403, "You don't have access to Sales."));
    const res = await get("people", "?q=oak");

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "You don't have access to Sales." });
    expect(allQueries()).toEqual([]);
  });
});
