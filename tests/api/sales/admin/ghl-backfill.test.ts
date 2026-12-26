import { beforeEach, describe, expect, it, vi } from "vitest";

// The three one-time HighLevel backfill routes: admin only, same-origin only, and each does
// only its own job. HighLevel, the database and the drain are faked.

const requireAdminMock = vi.fn();
vi.mock("@/lib/permissions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/permissions")>();
  return { ...actual, requireAdmin: () => requireAdminMock() };
});
vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/ghl/drain", () => ({ drainGhlOutboxBatch: vi.fn(), scheduleGhlDrain: vi.fn() }));

const ghlMock = vi.hoisted(() => ({
  fetchGhlPipelines: vi.fn(),
  findGhlContactId: vi.fn(),
  ghlConfigured: vi.fn(),
  ghlErrorResponse: vi.fn(() => null),
}));
vi.mock("@/lib/sales/ghl-admin", () => ({ ...ghlMock, NOT_CONFIGURED: "not configured" }));

const prismaMock = vi.hoisted(() => ({
  salesPipeline: { findMany: vi.fn() },
  salesPerson: { findMany: vi.fn(), findUnique: vi.fn(), update: vi.fn(), count: vi.fn() },
  salesDeal: { findMany: vi.fn() },
  ghlSyncOutbox: { createMany: vi.fn() },
  ghlSyncConfig: { upsert: vi.fn() },
}));
vi.mock("@/lib/prisma", () => ({ prisma: prismaMock }));

const discover = await import("@/app/api/sales/admin/ghl-backfill/discover-config/route");
const contacts = await import("@/app/api/sales/admin/ghl-backfill/backfill-contacts/route");
const opportunities = await import("@/app/api/sales/admin/ghl-backfill/create-missing-opportunities/route");
const { PermissionError } = await import("@/lib/permissions");

const req = (name: string, body?: unknown, headers: Record<string, string> = {}) =>
  new Request(`http://localhost/api/sales/admin/ghl-backfill/${name}`, {
    method: "POST",
    body: body === undefined ? undefined : JSON.stringify(body),
    headers: { "content-type": "application/json", ...headers },
  });

beforeEach(() => {
  requireAdminMock.mockResolvedValue({ userId: "admin-1", isAdmin: true });
  ghlMock.ghlConfigured.mockReturnValue(true);
  for (const model of Object.values(prismaMock)) Object.values(model).forEach((fn) => fn.mockReset());
  ghlMock.fetchGhlPipelines.mockReset();
  ghlMock.findGhlContactId.mockReset();
});

const routes = [
  ["discover-config", () => discover.POST(req("discover-config", {}))],
  ["backfill-contacts", () => contacts.POST(req("backfill-contacts", {}))],
  ["create-missing-opportunities", () => opportunities.POST(req("create-missing-opportunities"))],
] as const;

describe("ghl-backfill routes are admin only", () => {
  it.each(routes)("%s answers 403 to a non-admin and does nothing", async (_name, call) => {
    requireAdminMock.mockRejectedValue(new PermissionError(403, "This action is for admins only."));
    expect((await call()).status).toBe(403);
    expect(ghlMock.fetchGhlPipelines).not.toHaveBeenCalled();
    expect(ghlMock.findGhlContactId).not.toHaveBeenCalled();
    expect(prismaMock.ghlSyncOutbox.createMany).not.toHaveBeenCalled();
    expect(prismaMock.ghlSyncConfig.upsert).not.toHaveBeenCalled();
  });

  it.each(["backfill-contacts", "create-missing-opportunities"] as const)("%s refuses another site", async (name) => {
    const route = name === "backfill-contacts" ? contacts : opportunities;
    const res = await route.POST(req(name, undefined, { origin: "https://evil.example", host: "localhost" }));
    expect(res.status).toBe(403);
  });
});

describe("discover-config", () => {
  beforeEach(() => {
    ghlMock.fetchGhlPipelines.mockResolvedValue([
      { id: "gp1", name: "Direct Mail", stages: [{ id: "gs1", name: "Proposal Sent" }] },
    ]);
    prismaMock.salesPipeline.findMany.mockResolvedValue([
      {
        key: "direct-mail",
        name: "direct  mail",
        stages: [
          { key: "proposal-sent", name: "Proposal Sent" },
          { key: "won", name: "Won" },
        ],
      },
      { key: "other", name: "Other", stages: [] },
    ]);
  });

  it("previews by name without saving", async () => {
    const body = await (await discover.POST(req("discover-config", {}))).json();
    expect(body.saved).toBe(false);
    expect(body.unmatchedPipelines).toEqual(["Other"]);
    expect(body.unmatchedStages).toEqual(["direct  mail / Won"]);
    expect(prismaMock.ghlSyncConfig.upsert).not.toHaveBeenCalled();
  });

  it("saves the matched maps on confirm", async () => {
    await discover.POST(req("discover-config", { confirm: true }));
    expect(prismaMock.ghlSyncConfig.upsert.mock.calls[0][0].update).toEqual({
      pipelineMap: { "direct-mail": { ghlPipelineId: "gp1" } },
      stageMap: { "direct-mail:proposal-sent": { ghlStageId: "gs1" } },
    });
  });

  it("answers 503 when the sync is not configured", async () => {
    ghlMock.ghlConfigured.mockReturnValue(false);
    expect((await discover.POST(req("discover-config", {}))).status).toBe(503);
    expect(ghlMock.fetchGhlPipelines).not.toHaveBeenCalled();
  });
});

describe("backfill-contacts", () => {
  it("links a match, reports no match, and skips an id already used", async () => {
    prismaMock.salesPerson.findMany.mockResolvedValue([
      { id: "p1", name: "A", email: "a@x.com", phone: null },
      { id: "p2", name: "B", email: "b@x.com", phone: "555" },
      { id: "p3", name: "C", email: "c@x.com", phone: null },
    ]);
    ghlMock.findGhlContactId.mockImplementation(async (p: { email: string }) =>
      p.email === "a@x.com" ? "c1" : p.email === "c@x.com" ? "c3" : null,
    );
    prismaMock.salesPerson.findUnique.mockImplementation(async ({ where }: { where: { ghlContactId: string } }) =>
      where.ghlContactId === "c3" ? { id: "other" } : null,
    );
    prismaMock.salesPerson.count.mockResolvedValue(2);

    const body = await (await contacts.POST(req("backfill-contacts", {}))).json();
    expect(body).toMatchObject({ scanned: 3, lastId: "p3", matched: 1, no_match: 1, already_linked: 1, error: 0, remaining: 2 });
    expect(prismaMock.salesPerson.update).toHaveBeenCalledTimes(1);
    expect(prismaMock.salesPerson.update).toHaveBeenCalledWith({ where: { id: "p1" }, data: { ghlContactId: "c1" } });
    expect(ghlMock.findGhlContactId).toHaveBeenCalledWith(expect.objectContaining({ name: "B", email: "b@x.com", phone: "555" }));
  });

  it("goes on after the last person of the call before, so people with no match never hold up the rest", async () => {
    prismaMock.salesPerson.findMany.mockResolvedValue([]);
    prismaMock.salesPerson.count.mockResolvedValue(100);

    const body = await (await contacts.POST(req("backfill-contacts", { afterId: "p100" }))).json();
    expect(body).toMatchObject({ scanned: 0, lastId: null });
    expect(prismaMock.salesPerson.findMany.mock.calls[0][0]).toMatchObject({
      where: { ghlContactId: null, id: { gt: "p100" } },
      orderBy: { id: "asc" },
    });
  });

  it("leaves out deleted people and people merged into someone else", async () => {
    prismaMock.salesPerson.findMany.mockResolvedValue([]);
    prismaMock.salesPerson.count.mockResolvedValue(0);
    await contacts.POST(req("backfill-contacts", {}));
    const unlinked = { ghlContactId: null, archivedAt: null, mergedIntoId: null };
    expect(prismaMock.salesPerson.findMany.mock.calls[0][0].where).toEqual(unlinked);
    expect(prismaMock.salesPerson.count).toHaveBeenCalledWith({ where: unlinked });
  });
});

describe("create-missing-opportunities", () => {
  it("queues one keyed deal.created row per open deal and ignores repeats", async () => {
    prismaMock.salesDeal.findMany.mockResolvedValue([
      { id: "d1", title: "One" },
      { id: "d2", title: "Two" },
    ]);
    prismaMock.ghlSyncOutbox.createMany.mockResolvedValue({ count: 1 });

    const body = await (await opportunities.POST(req("create-missing-opportunities"))).json();
    expect(body).toMatchObject({ openWithoutOpportunity: 2, queued: 1, alreadyQueued: 1 });
    const arg = prismaMock.ghlSyncOutbox.createMany.mock.calls[0][0];
    expect(arg.skipDuplicates).toBe(true);
    expect(arg.data.map((r: { idempotencyKey: string }) => r.idempotencyKey)).toEqual([
      "deal.created:d1:backfill",
      "deal.created:d2:backfill",
    ]);
    expect(prismaMock.salesDeal.findMany.mock.calls[0][0].where).toMatchObject({ status: "OPEN", ghlOpportunityId: null });
  });

  it("leaves delivery cards out: the HighLevel sender skips them, so they would stay 'without an opportunity' forever", async () => {
    prismaMock.salesDeal.findMany.mockResolvedValue([]);
    prismaMock.ghlSyncOutbox.createMany.mockResolvedValue({ count: 0 });

    await opportunities.POST(req("create-missing-opportunities"));
    expect(prismaMock.salesDeal.findMany.mock.calls[0][0].where).toMatchObject({
      pipeline: { kind: { in: ["SALES", "CONSULTING"] } },
    });
  });
});
