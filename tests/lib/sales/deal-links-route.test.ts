import { beforeEach, describe, expect, it, vi } from "vitest";

// POST /api/sales/deals/:dealId/links and DELETE .../links/:linkId through the
// real routes, against the small in-memory database and a fake Sales gate.
// Nothing here reaches a real database or a real session.

const requireSalesUserMock = vi.fn();
vi.mock("@/lib/sales/access", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/sales/access")>();
  return { ...actual, requireSalesUser: () => requireSalesUserMock() };
});
vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/ghl/drain", () => ({ drainGhlOutboxBatch: vi.fn(), scheduleGhlDrain: vi.fn() }));

const holder = vi.hoisted(() => ({ db: null as unknown as Record<string, unknown> }));
vi.mock("@/lib/prisma", () => ({
  prisma: new Proxy(
    {},
    {
      get: (_target, key: string) =>
        key === "$transaction"
          ? async (fn: (tx: unknown) => Promise<unknown>) => fn({ ...holder.db, ghlSyncOutbox: { create: vi.fn() } })
          : holder.db[key],
    },
  ),
}));

import { PermissionError } from "@/lib/permissions";
import type { SalesActor } from "@/lib/sales/access";
import { makeFakeSalesDb, type FakeSalesDb } from "./fake-sales-db";

const addRoute = await import("@/app/api/sales/deals/[dealId]/links/route");
const removeRoute = await import("@/app/api/sales/deals/[dealId]/links/[linkId]/route");

const owner: SalesActor = { userId: "m-rob", isAdmin: false, seesAllDeals: false, via: "user" };
const other: SalesActor = { userId: "m-ben", isAdmin: false, seesAllDeals: true, via: "user" };
const HEADERS = { "content-type": "application/json", host: "app.example.com" };
const DRIVE = "https://drive.google.com/drive/folders/abc123";
const base = "https://app.example.com/api/sales/deals/d1/links";

const post = (body: unknown, headers: Record<string, string> = {}) =>
  addRoute.POST(new Request(base, { method: "POST", body: JSON.stringify(body), headers: { ...HEADERS, ...headers } }), {
    params: Promise.resolve({ dealId: "d1" }),
  });
const del = (linkId = "l1", headers: Record<string, string> = {}) =>
  removeRoute.DELETE(new Request(`${base}/${linkId}`, { method: "DELETE", headers: { host: "app.example.com", ...headers } }), {
    params: Promise.resolve({ dealId: "d1", linkId }),
  });

let fake: FakeSalesDb;

beforeEach(() => {
  fake = makeFakeSalesDb();
  holder.db = fake.db;
  requireSalesUserMock.mockReset().mockResolvedValue(owner);
  fake.seed("teamMember", { id: "m-rob", name: "Robert Rep", email: "rob@venture.test", isAdmin: false, canUseSales: true });
  fake.seed("salesPipeline", { id: "p-dm", key: "direct-mail", name: "Direct Mail", kind: "SALES", position: 1, archivedAt: null });
  fake.seed("salesStage", { id: "s1", pipelineId: "p-dm", key: "lead-in", name: "Lead In", position: 1, archivedAt: null });
  fake.seed("salesDeal", { id: "d1", title: "Lumos Dental Studio", pipelineId: "p-dm", stageId: "s1", ownerId: "m-rob" });
});

describe("POST /api/sales/deals/:dealId/links", () => {
  it("pins the link and answers 201 with it", async () => {
    const res = await post({ label: "Deck", url: DRIVE });

    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.link).toEqual({ id: fake.tables.salesDealLink[0].id, label: "Deck", url: DRIVE });
  });

  it.each(["javascript:alert(1)", "data:text/html,x", "http://example.com", "", "/relative", "https://u:p@example.com"])(
    "refuses %s with 400 and stores nothing",
    async (url) => {
      const res = await post({ label: "Deck", url });

      expect(res.status).toBe(400);
      expect(fake.tables.salesDealLink).toHaveLength(0);
    },
  );

  it("refuses an unknown key in the body", async () => {
    expect((await post({ label: "Deck", url: DRIVE, dealId: "x" })).status).toBe(400);
  });

  it("refuses someone without Sales access", async () => {
    requireSalesUserMock.mockRejectedValue(new PermissionError(403, "You don't have access to Sales."));

    expect((await post({ label: "Deck", url: DRIVE })).status).toBe(403);
    expect(fake.tables.salesDealLink).toHaveLength(0);
  });

  it("answers 403 to a viewer who is not the owner", async () => {
    requireSalesUserMock.mockResolvedValue(other);

    expect((await post({ label: "Deck", url: DRIVE })).status).toBe(403);
    expect(fake.tables.salesDealLink).toHaveLength(0);
  });
});

describe("DELETE /api/sales/deals/:dealId/links/:linkId", () => {
  beforeEach(() => {
    fake.seed("salesDealLink", { id: "l1", dealId: "d1", label: "Deck", url: DRIVE, createdBy: "m-rob" });
  });

  it("removes the link", async () => {
    const res = await del();

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(fake.tables.salesDealLink).toHaveLength(0);
  });

  it("answers 404 for a link that is not there", async () => {
    expect((await del("missing")).status).toBe(404);
    expect(fake.tables.salesDealLink).toHaveLength(1);
  });

  it("answers 403 to a viewer who is not the owner", async () => {
    requireSalesUserMock.mockResolvedValue(other);

    expect((await del()).status).toBe(403);
    expect(fake.tables.salesDealLink).toHaveLength(1);
  });

  it("refuses a request from another site", async () => {
    const res = await del("l1", { origin: "https://evil.example" });

    expect(res.status).toBe(403);
    expect(fake.tables.salesDealLink).toHaveLength(1);
  });

  it("refuses someone without Sales access", async () => {
    requireSalesUserMock.mockRejectedValue(new PermissionError(403, "You don't have access to Sales."));

    expect((await del()).status).toBe(403);
    expect(fake.tables.salesDealLink).toHaveLength(1);
  });
});
