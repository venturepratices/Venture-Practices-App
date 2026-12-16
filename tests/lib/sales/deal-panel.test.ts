import { describe, expect, it, vi } from "vitest";

// The deal panel read model, run against a small fake database whose delegates
// record every call. The default `prisma` import is mocked only so loading the
// modules stays inert.
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));

const { loadDealPanel } = await import("@/lib/sales/deal-panel");
const { endOfDay } = await import("@/lib/utils");

type SalesActor = import("@/lib/sales/access").SalesActor;
type Row = Record<string, unknown>;
type Args = { where: Row; [key: string]: unknown };

const rep: SalesActor = { userId: "r", isAdmin: false, seesAllDeals: false, via: "user" };
const seesAll: SalesActor = { userId: "r", isAdmin: false, seesAllDeals: true, via: "user" };
const admin: SalesActor = { userId: "a", isAdmin: true, seesAllDeals: true, via: "user" };

const PIPELINE = { id: "p1", key: "direct-mail", name: "Direct Mail", kind: "SALES" };
const STAGES = [
  {
    id: "s1",
    key: "lead-in",
    name: "Lead In",
    position: 1,
    probability: 10,
    isWon: false,
    isLost: false,
    requiresValue: false,
    isNoShow: false,
    rottingDays: 14,
  },
];

const deal = (extra: Row = {}) => ({
  id: "d1",
  title: "Oak Creek Dental",
  status: "OPEN",
  valueCents: 1_440_000,
  mrrCents: 120_000,
  stageId: "s1",
  stageEnteredAt: new Date("2026-11-01T15:00:00Z"),
  lostReason: null,
  lostComment: null,
  source: "Referral",
  ownerId: "r",
  personId: "pe1",
  organizationId: "o1",
  owner: { id: "r", name: "Rachel P." },
  organization: { id: "o1", name: "Oak Creek Dental", phone: "(512) 555-0100" },
  person: { id: "pe1", name: "Sarah K.", email: "sarah@oakcreek.example", phone: "(512) 555-0142", ownerId: "r" },
  expectedCloseDate: null,
  pipeline: PIPELINE,
  ...extra,
});

const field = (key: string, label: string, position: number, pipelineKeys: string[], extra: Row = {}) => ({
  id: `f-${key}`,
  key,
  label,
  entity: "DEAL",
  fieldType: "DATE",
  options: [],
  pipelineKeys,
  position,
  ...extra,
});
const FIELDS = [
  field("target-start-date", "Target Start Date", 1, []),
  field("territory-hold-expiry", "Territory Hold Expiry", 2, ["direct-mail", "new-mover-mail"]),
  field("engagement-type", "Engagement Type", 3, ["marketing-agency"], { fieldType: "SELECT", options: ["Start-up"] }),
  field("practice-zip", "Practice ZIP", 4, [], { entity: "LEAD", fieldType: "TEXT" }),
];

const holdCheck = {
  id: "act2",
  type: "DEADLINE",
  subject: "Territory hold check",
  dueAt: endOfDay("2026-11-12"),
  hasTime: false,
  createdBy: "rule:territory-hold",
  ownerId: "r",
};
const firstCall = {
  id: "act1",
  type: "CALL",
  subject: "First call",
  dueAt: endOfDay("2026-11-06"),
  hasTime: false,
  createdBy: "r",
  ownerId: "r",
};

const signedContract = {
  id: "f1",
  name: "Signed contract.pdf",
  sizeBytes: 1000,
  contentType: "application/pdf",
  stageName: "Proposal Sent",
  createdAt: new Date("2026-11-05T15:00:00Z"),
  uploadedBy: { name: "Sarah K." },
};

function fakeDb(opts: { deal?: Row | null; values?: Row[]; activities?: Row[]; files?: Row[]; links?: Row[]; notes?: Row[] } = {}) {
  return {
    // The practice's address and ZIP, read only for a delivery card.
    salesOrganization: { findFirst: vi.fn<(args: Args) => Promise<unknown>>(async () => ({ address: "100 Test Lane, Charlotte NC", zip: "28270" })) },
    salesDealLink: { findMany: vi.fn<(args: Args) => Promise<unknown>>(async () => opts.links ?? []) },
    salesNote: { findMany: vi.fn<(args: Args) => Promise<unknown>>(async () => opts.notes ?? []) },
    salesFile: { findMany: vi.fn<(args: Args) => Promise<unknown>>(async () => opts.files ?? []) },
    salesDeal: { findFirst: vi.fn<(args: Args) => Promise<unknown>>(async () => (opts.deal === undefined ? deal() : opts.deal)) },
    salesStage: { findMany: vi.fn<(args: Args) => Promise<unknown>>(async () => STAGES) },
    salesActivity: { findMany: vi.fn<(args: Args) => Promise<unknown>>(async () => opts.activities ?? [firstCall]) },
    // Honours the entity filter it is given, like the database would.
    salesCustomField: {
      findMany: vi.fn(async (args: Args) => FIELDS.filter((f) => args.where.entity === undefined || f.entity === args.where.entity)),
    },
    salesCustomFieldValue: { findMany: vi.fn<(args: Args) => Promise<unknown>>(async () => opts.values ?? []) },
    teamMember: { findMany: vi.fn<(args: Args) => Promise<unknown>>(async () => [{ id: "r", name: "Rachel P." }, { id: "b", name: "Ben S." }]) },
  };
}

describe("loadDealPanel", () => {
  it("looks the deal up through the who-can-see filter", async () => {
    const db = fakeDb();
    await loadDealPanel(rep, "d1", db as never);

    expect(db.salesDeal.findFirst).toHaveBeenCalledTimes(1);
    expect(db.salesDeal.findFirst.mock.calls[0][0].where).toEqual({ id: "d1", archivedAt: null, ownerId: "r" });
  });

  it("returns null for a deal that is archived, hidden or missing", async () => {
    const db = fakeDb({ deal: null });

    expect(await loadDealPanel(rep, "d1", db as never)).toBeNull();
    expect(db.salesActivity.findMany).not.toHaveBeenCalled();
  });

  it("loads a deal that sits in a Delivery pipeline", async () => {
    const db = fakeDb({ deal: deal({ pipeline: { ...PIPELINE, kind: "DELIVERY" } }) });

    const panel = await loadDealPanel(admin, "d1", db as never);

    expect(panel?.deal.id).toBe("d1");
    expect(panel?.pipeline.kind).toBe("DELIVERY");
  });

  it("reads the person's email and phone and the practice's phone, for the Contact card", async () => {
    const db = fakeDb();
    await loadDealPanel(rep, "d1", db as never);

    // Email also tells the Gmail section who to look up. Phone is read so the
    // Contact card at the top can show it; one deal is one record, so this is
    // not a list query (lists still never select email or phone).
    const select = db.salesDeal.findFirst.mock.calls[0][0].select as { person: { select: Row }; organization: { select: Row } };
    expect(select.person.select).toMatchObject({ id: true, name: true, email: true, phone: true, ownerId: true });
    expect(select.organization.select).toMatchObject({ id: true, name: true, phone: true });
  });

  it("does not read the practice's address or ZIP for a Sales deal: the select is only id, name and phone", async () => {
    const db = fakeDb();
    const panel = await loadDealPanel(rep, "d1", db as never);

    const select = db.salesDeal.findFirst.mock.calls[0][0].select as { organization: { select: Row } };
    expect(select.organization.select).toEqual({ id: true, name: true, phone: true });
    expect(db.salesOrganization.findFirst).not.toHaveBeenCalled();
    expect(panel?.deal.organization).toEqual({ id: "o1", name: "Oak Creek Dental", phone: "(512) 555-0100", address: null, zip: null });
  });

  it("reads the practice's address and ZIP for a delivery card, and only its own", async () => {
    const db = fakeDb({ deal: deal({ pipeline: { ...PIPELINE, kind: "DELIVERY" } }) });
    const panel = await loadDealPanel(rep, "d1", db as never);

    expect(db.salesOrganization.findFirst).toHaveBeenCalledTimes(1);
    expect(db.salesOrganization.findFirst.mock.calls[0][0]).toEqual({ where: { id: "o1" }, select: { address: true, zip: true } });
    expect(panel?.deal.organization).toEqual({
      id: "o1",
      name: "Oak Creek Dental",
      phone: "(512) 555-0100",
      address: "100 Test Lane, Charlotte NC",
      zip: "28270",
    });
  });

  it("reads no address for a delivery card that has no practice", async () => {
    const db = fakeDb({ deal: deal({ pipeline: { ...PIPELINE, kind: "DELIVERY" }, organizationId: null, organization: null }) });
    const panel = await loadDealPanel(rep, "d1", db as never);

    expect(db.salesOrganization.findFirst).not.toHaveBeenCalled();
    expect(panel?.deal.organization).toBeNull();
  });

  it("lets the contact's owner or an admin fill in the person's details from the card, nobody else", async () => {
    const theirs = deal({ person: { id: "pe1", name: "Sarah K.", email: null, phone: null, ownerId: "b" } });

    expect((await loadDealPanel(seesAll, "d1", fakeDb({ deal: theirs }) as never))?.deal.person?.canEdit).toBe(false);
    expect((await loadDealPanel(admin, "d1", fakeDb({ deal: theirs }) as never))?.deal.person?.canEdit).toBe(true);
    expect((await loadDealPanel(rep, "d1", fakeDb() as never))?.deal.person?.canEdit).toBe(true);
  });

  it("never hands the person's owner id to the browser", async () => {
    const panel = await loadDealPanel(rep, "d1", fakeDb() as never);

    expect(JSON.stringify(panel?.deal.person)).not.toContain("ownerId");
  });

  it("lets only the owner or an admin edit", async () => {
    expect((await loadDealPanel(seesAll, "d1", fakeDb({ deal: deal({ ownerId: "b" }) }) as never))?.canEdit).toBe(false);
    expect((await loadDealPanel(seesAll, "d1", fakeDb() as never))?.canEdit).toBe(true);
    expect((await loadDealPanel(admin, "d1", fakeDb({ deal: deal({ ownerId: "b" }) }) as never))?.canEdit).toBe(true);
  });

  it("gives the deal, its pipeline, stages, open activities and the team", async () => {
    const db = fakeDb();
    const panel = await loadDealPanel(rep, "d1", db as never);

    expect(panel?.deal).toEqual({
      id: "d1",
      title: "Oak Creek Dental",
      status: "OPEN",
      valueCents: 1_440_000,
      mrrCents: 120_000,
      stageId: "s1",
      stageEnteredAt: "2026-11-01T15:00:00.000Z",
      lostReason: null,
      lostComment: null,
      source: "Referral",
      owner: { id: "r", name: "Rachel P." },
      organization: { id: "o1", name: "Oak Creek Dental", phone: "(512) 555-0100", address: null, zip: null },
      person: { id: "pe1", name: "Sarah K.", email: "sarah@oakcreek.example", phone: "(512) 555-0142", canEdit: true },
      expectedCloseDate: null,
    });
    expect(panel?.pipeline).toEqual(PIPELINE);
    expect(panel?.stages).toEqual(STAGES);
    expect(db.salesStage.findMany.mock.calls[0][0]).toMatchObject({
      where: { pipelineId: "p1", archivedAt: null },
      orderBy: { position: "asc" },
    });
    expect(panel?.openActivities).toEqual([{ ...firstCall, dueAt: endOfDay("2026-11-06").toISOString() }]);
    expect(db.salesActivity.findMany.mock.calls[0][0].where).toEqual({ dealId: "d1", doneAt: null, archivedAt: null });
    expect(panel?.members).toEqual([
      { id: "r", name: "Rachel P." },
      { id: "b", name: "Ben S." },
    ]);
  });

  it("gives the expected close as its Eastern day", async () => {
    const db = fakeDb({ deal: deal({ expectedCloseDate: endOfDay("2026-11-30") }) });
    const panel = await loadDealPanel(rep, "d1", db as never);

    expect(db.salesDeal.findFirst.mock.calls[0][0].select).toMatchObject({ expectedCloseDate: true });
    // Stored as 11:59 PM Eastern on Nov 30, which is already Dec 1 in UTC.
    expect(endOfDay("2026-11-30").toISOString().slice(0, 10)).toBe("2026-12-01");
    expect(panel?.deal.expectedCloseDate).toBe("2026-11-30");
    expect((await loadDealPanel(rep, "d1", fakeDb() as never))?.deal.expectedCloseDate).toBeNull();
  });

  it("shows the deal fields for its pipeline, in order, with stored values", async () => {
    const db = fakeDb({ values: [{ fieldId: "f-territory-hold-expiry", value: "2026-11-19" }] });
    const panel = await loadDealPanel(rep, "d1", db as never);

    expect(db.salesCustomFieldValue.findMany.mock.calls[0][0].where).toEqual({ dealId: "d1" });
    expect(panel?.fields).toEqual([
      { key: "target-start-date", label: "Target Start Date", fieldType: "DATE", options: [], value: null },
      { key: "territory-hold-expiry", label: "Territory Hold Expiry", fieldType: "DATE", options: [], value: "2026-11-19" },
    ]);
  });

  it("shows the territory hold with its open check", async () => {
    const db = fakeDb({
      values: [{ fieldId: "f-territory-hold-expiry", value: "2026-11-19" }],
      activities: [firstCall, holdCheck],
    });
    const panel = await loadDealPanel(rep, "d1", db as never);

    expect(panel?.territoryHold).toEqual({ expiry: "2026-11-19", checkDueAt: endOfDay("2026-11-12").toISOString() });
  });

  it("shows a hold without a check when the check is gone", async () => {
    const panel = await loadDealPanel(
      rep,
      "d1",
      fakeDb({ values: [{ fieldId: "f-territory-hold-expiry", value: "2026-11-19" }] }) as never,
    );

    expect(panel?.territoryHold).toEqual({ expiry: "2026-11-19", checkDueAt: null });
  });

  it("shows no hold when the expiry is empty", async () => {
    const panel = await loadDealPanel(rep, "d1", fakeDb({ activities: [holdCheck] }) as never);

    expect(panel?.territoryHold).toBeNull();
  });

  it("lists the deal's live files, newest first, without where they are stored", async () => {
    const db = fakeDb({ files: [signedContract] });
    const panel = await loadDealPanel(rep, "d1", db as never);

    expect(db.salesFile.findMany).toHaveBeenCalledTimes(1);
    const args = db.salesFile.findMany.mock.calls[0][0];
    expect(args).toMatchObject({
      where: { dealId: "d1", archivedAt: null },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: 50,
    });
    expect(args.where).toEqual({ dealId: "d1", archivedAt: null });
    // The store's pathname and the checksum never reach the screen.
    expect(Object.keys(args.select as Row)).not.toContain("blobPathname");
    expect(Object.keys(args.select as Row)).not.toContain("sha256");
    expect(panel?.files).toEqual([
      {
        id: "f1",
        name: "Signed contract.pdf",
        sizeBytes: 1000,
        contentType: "application/pdf",
        stageName: "Proposal Sent",
        uploadedBy: "Sarah K.",
        createdAt: "2026-11-05T15:00:00.000Z",
        canRemove: true,
      },
    ]);
  });

  it("lets only the deal owner or an admin remove files", async () => {
    const othersDeal = { deal: deal({ ownerId: "b" }), files: [{ ...signedContract, uploadedBy: { name: "Ben Example" } }] };

    expect((await loadDealPanel(seesAll, "d1", fakeDb(othersDeal) as never))?.files).toEqual([
      expect.objectContaining({ id: "f1", uploadedBy: "Ben E.", canRemove: false }),
    ]);
    expect((await loadDealPanel(admin, "d1", fakeDb(othersDeal) as never))?.files).toEqual([
      expect.objectContaining({ id: "f1", canRemove: true }),
    ]);
  });

  it("gives the pinned document links, oldest first and capped, to everyone who can see the deal", async () => {
    const pinned = [{ id: "l1", label: "Deck", url: "https://docs.google.com/presentation/d/x" }];
    const db = fakeDb({ deal: deal({ ownerId: "b" }), links: pinned });

    const panel = await loadDealPanel(seesAll, "d1", db as never);

    expect(panel?.links).toEqual(pinned);
    expect(db.salesDealLink.findMany.mock.calls[0][0]).toMatchObject({
      where: { dealId: "d1" },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      take: 20,
    });
  });

  it("gives an empty link list when none are pinned", async () => {
    expect((await loadDealPanel(rep, "d1", fakeDb() as never))?.links).toEqual([]);
  });
});
