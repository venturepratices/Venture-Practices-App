import { beforeEach, describe, expect, it, vi } from "vitest";

// POST /api/sales/deals/:dealId/delivery-card through the real route, against
// the small in-memory database and a fake Sales gate. Nothing here reaches a
// real database or a real session.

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

const route = await import("@/app/api/sales/deals/[dealId]/delivery-card/route");

const owner: SalesActor = { userId: "m-rob", isAdmin: false, seesAllDeals: false, via: "user" };
const HEADERS = { "content-type": "application/json", host: "app.example.com" };
const ctx = (dealId: string) => ({ params: Promise.resolve({ dealId }) });
const post = (body: unknown, headers: Record<string, string> = {}, dealId = "d-src") =>
  route.POST(
    new Request(`https://app.example.com/api/sales/deals/${dealId}/delivery-card`, {
      method: "POST",
      body: JSON.stringify(body),
      headers: { ...HEADERS, ...headers },
    }),
    ctx(dealId),
  );

let fake: FakeSalesDb;

beforeEach(() => {
  fake = makeFakeSalesDb();
  holder.db = fake.db;
  requireSalesUserMock.mockReset().mockResolvedValue(owner);
  fake.seed("teamMember", { id: "m-rob", name: "Robert Rep", email: "rob@venture.test", isAdmin: false, canUseSales: true });
  fake.seed("salesPipeline", { id: "p-dm", key: "direct-mail", name: "Direct Mail", kind: "SALES", position: 1, archivedAt: null });
  fake.seed("salesPipeline", { id: "p-cd", key: "client-delivery", name: "Client Delivery", kind: "DELIVERY", position: 4, archivedAt: null });
  fake.seed("salesStage", { id: "dm-won", pipelineId: "p-dm", key: "deal-won", name: "Deal Won", position: 5, archivedAt: null });
  fake.seed("salesStage", { id: "cd-agreement", pipelineId: "p-cd", key: "agreement-signed", name: "Agreement Signed", position: 1, archivedAt: null });
  fake.seed("salesOrganization", { id: "o-lumos", name: "Lumos Dental Studio", ownerId: "m-rob" });
  fake.seed("salesDeal", { id: "d-src", title: "Lumos Dental Studio", pipelineId: "p-dm", stageId: "dm-won", ownerId: "m-rob", organizationId: "o-lumos", personId: null });
});

describe("POST /api/sales/deals/:dealId/delivery-card", () => {
  it("creates the card and answers 201 with its id", async () => {
    const res = await post({ stage: "agreement-signed", mailingNumber: 2 });

    expect(res.status).toBe(201);
    const body = await res.json();
    expect(fake.tables.salesDeal.find((row) => row.id === body.deal.id)).toMatchObject({
      title: "Lumos Dental Studio \u2014 Mailing 02",
      pipelineId: "p-cd",
    });
  });

  it("refuses someone without Sales access", async () => {
    requireSalesUserMock.mockRejectedValue(new PermissionError(403, "You don't have access to Sales."));
    const res = await post({ stage: "agreement-signed", mailingNumber: 1 });

    expect(res.status).toBe(403);
    expect(fake.tables.salesDeal).toHaveLength(1);
  });

  it("refuses a request from another site before it reads anything", async () => {
    const res = await post({ stage: "agreement-signed", mailingNumber: 1 }, { origin: "https://evil.example" });

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "Request blocked." });
    expect(fake.tables.salesDeal).toHaveLength(1);
  });

  it("refuses a stage that is not offered and a mailing past 6", async () => {
    const stage = await post({ stage: "production", mailingNumber: 1 });
    expect(stage.status).toBe(400);
    const mailing = await post({ stage: "agreement-signed", mailingNumber: 7 });
    expect(mailing.status).toBe(400);
    expect(await mailing.json()).toEqual({ error: "Pick a mailing number from 1 to 6." });
    expect(fake.tables.salesDeal).toHaveLength(1);
  });

  it("answers 403 to a rep who does not own the deal", async () => {
    requireSalesUserMock.mockResolvedValue({ ...owner, userId: "m-other", seesAllDeals: true });
    const res = await post({ stage: "agreement-signed", mailingNumber: 1 });

    expect(res.status).toBe(403);
    expect(fake.tables.salesDeal).toHaveLength(1);
  });
});
