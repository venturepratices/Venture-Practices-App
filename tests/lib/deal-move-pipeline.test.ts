import { beforeEach, describe, expect, it, vi } from "vitest";

// The pure helpers first, then POST /api/sales/deals/:dealId/move-pipeline through
// the real route against the small in-memory Sales database and a fake Sales
// gate. Nothing here reaches a real database or a real session.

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
          : holder.db?.[key],
    },
  ),
}));

import type { SalesActor } from "@/lib/sales/access";
import { isMoveTargetStage, movePipelineSchema, pipelineChangedAudit } from "@/lib/sales/stage-moves";
import { makeFakeSalesDb, type FakeSalesDb } from "./sales/fake-sales-db";

const route = await import("@/app/api/sales/deals/[dealId]/move-pipeline/route");

describe("moving a deal to another pipeline", () => {
  it("builds the history row with names on both sides", () => {
    const event = pipelineChangedAudit(
      { pipelineId: "p1", pipelineName: "New Mover Mail", stageId: "s1", stageName: "Lead" },
      { pipelineId: "p2", pipelineName: "Referrals", stageId: "s2", stageName: "Contacted" },
    );
    expect(event.action).toBe("pipeline_changed");
    expect(event.before).toEqual({ pipelineId: "p1", pipelineName: "New Mover Mail", stageId: "s1", stageName: "Lead" });
    expect(event.after.pipelineName).toBe("Referrals");
    expect(event.after.stageName).toBe("Contacted");
  });

  it("only allows open stages as a destination", () => {
    expect(isMoveTargetStage({ isWon: false, isLost: false })).toBe(true);
    expect(isMoveTargetStage({ isWon: true, isLost: false })).toBe(false);
    expect(isMoveTargetStage({ isWon: false, isLost: true })).toBe(false);
  });

  it("needs both ids and nothing else", () => {
    expect(movePipelineSchema.safeParse({ pipelineId: "p", stageId: "s" }).success).toBe(true);
    expect(movePipelineSchema.safeParse({ pipelineId: "p" }).success).toBe(false);
    expect(movePipelineSchema.safeParse({ pipelineId: "p", stageId: "s", extra: 1 }).success).toBe(false);
  });
});

describe("POST /api/sales/deals/[dealId]/move-pipeline", () => {
  const owner: SalesActor = { userId: "m-rob", isAdmin: false, seesAllDeals: false, via: "user" };
  const HEADERS = { "content-type": "application/json", host: "app.example.com" };
  const post = (body: unknown, dealId = "d1") =>
    route.POST(
      new Request(`https://app.example.com/api/sales/deals/${dealId}/move-pipeline`, {
        method: "POST",
        body: JSON.stringify(body),
        headers: HEADERS,
      }),
      { params: Promise.resolve({ dealId }) },
    );
  const get = (dealId: string) =>
    route.GET(new Request(`https://app.example.com/api/sales/deals/${dealId}/move-pipeline`, { headers: HEADERS }), {
      params: Promise.resolve({ dealId }),
    });
  const GATE = "Production needs a signed agreement and a processed payment. Set both to Yes first.";
  const CROSS = "Use Create delivery card to send a deal to delivery.";

  let fake: FakeSalesDb;
  const flag = (fieldId: string, value: string) => {
    fake.seed("salesCustomFieldValue", { id: `v-${fieldId}`, fieldId, dealId: "d1", value });
  };
  const stageRow = (id: string, pipelineId: string, key: string, position: number, extra: Record<string, unknown> = {}) =>
    fake.seed("salesStage", { id, pipelineId, key, name: key, position, isWon: false, isLost: false, requiresValue: false, archivedAt: null, ...extra });
  const dealRow = (id: string, pipelineId: string, stageId: string) =>
    fake.seed("salesDeal", { id, title: `Lumos Dental Studio ${id}`, pipelineId, stageId, ownerId: "m-rob", valueCents: 0, mrrCents: 0, status: "OPEN", archivedAt: null });

  beforeEach(() => {
    fake = makeFakeSalesDb();
    holder.db = fake.db;
    requireSalesUserMock.mockReset().mockResolvedValue(owner);
    fake.seed("teamMember", { id: "m-rob", name: "Robert Rep", email: "rob@venture.test", isAdmin: false, canUseSales: true });
    fake.seed("salesPipeline", { id: "p-dm", key: "direct-mail", name: "Direct Mail", kind: "SALES", position: 1, archivedAt: null });
    fake.seed("salesPipeline", { id: "p-ref", key: "referrals", name: "Referrals", kind: "SALES", position: 2, archivedAt: null });
    fake.seed("salesPipeline", { id: "p-con", key: "consulting", name: "Consulting", kind: "CONSULTING", position: 3, archivedAt: null });
    fake.seed("salesPipeline", { id: "p-cd", key: "client-delivery", name: "Client Delivery", kind: "DELIVERY", position: 4, archivedAt: null });
    fake.seed("salesPipeline", { id: "p-cons", key: "consulting-delivery", name: "Consulting Delivery", kind: "DELIVERY", position: 5, archivedAt: null });
    stageRow("dm-1", "p-dm", "new-opt-in", 1);
    stageRow("ref-1", "p-ref", "new-referral", 1);
    stageRow("con-1", "p-con", "discovery", 1);
    const cd = ["agreement-signed", "payment-confirmed", "onboarding", "creative-and-approvals", "production", "first-mailing-live", "reporting"];
    cd.forEach((key, index) => stageRow(`cd-${key}`, "p-cd", key, index + 1, { isWon: key === "reporting" }));
    stageRow("cons-1", "p-cons", "kickoff", 1);
    // A stage that happens to be keyed production in another pipeline: never gated.
    stageRow("cons-production", "p-cons", "production", 2);
    fake.seed("salesCustomField", { id: "f-signed", key: "signed-agreement", entity: "DEAL", fieldType: "SELECT", archivedAt: null });
    fake.seed("salesCustomField", { id: "f-paid", key: "payment-processed", entity: "DEAL", fieldType: "SELECT", archivedAt: null });
    // d1 is a delivery card in Consulting Delivery: moves inside the delivery family stay allowed and gated.
    dealRow("d1", "p-cons", "cons-1");
    // d-sales is a Sales deal, d-con a Consulting deal, d-cd a Client Delivery card.
    dealRow("d-sales", "p-dm", "dm-1");
    dealRow("d-con", "p-con", "con-1");
    dealRow("d-cd", "p-cd", "cd-agreement-signed");
  });

  const deal = (id = "d1") => fake.tables.salesDeal.find((row) => row.id === id)!;

  describe("between the Sales and delivery families (F4)", () => {
    it.each([
      ["a Sales deal into Client Delivery", "d-sales", "p-cd", "cd-agreement-signed", "p-dm"],
      ["a Consulting deal into Consulting Delivery", "d-con", "p-cons", "cons-1", "p-con"],
      ["a delivery card back into Sales", "d-cd", "p-dm", "dm-1", "p-cd"],
      ["a delivery card into Consulting", "d1", "p-con", "con-1", "p-cons"],
    ])("refuses %s, and moves nothing", async (_name, dealId, pipelineId, stageId, stays) => {
      const res = await post({ pipelineId, stageId }, dealId);

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: CROSS });
      expect(deal(dealId)).toMatchObject({ pipelineId: stays });
      expect(fake.tables.salesAuditLog).toHaveLength(0);
    });

    it("allows a Sales deal to move to another Sales pipeline", async () => {
      const res = await post({ pipelineId: "p-ref", stageId: "ref-1" }, "d-sales");
      expect(res.status).toBe(200);
      expect(deal("d-sales")).toMatchObject({ pipelineId: "p-ref", stageId: "ref-1" });
    });

    it("allows a Sales deal to move to Consulting", async () => {
      const res = await post({ pipelineId: "p-con", stageId: "con-1" }, "d-sales");
      expect(res.status).toBe(200);
      expect(deal("d-sales")).toMatchObject({ pipelineId: "p-con" });
    });

    it("allows a Client Delivery card to move to Consulting Delivery", async () => {
      const res = await post({ pipelineId: "p-cons", stageId: "cons-1" }, "d-cd");
      expect(res.status).toBe(200);
      expect(deal("d-cd")).toMatchObject({ pipelineId: "p-cons", stageId: "cons-1" });
    });

    it("lists only pipelines of the deal's own family in the dialog", async () => {
      const sales = (await (await get("d-sales")).json()) as { pipelines: { id: string }[] };
      expect(sales.pipelines.map((p) => p.id)).toEqual(["p-ref", "p-con"]);
      const card = (await (await get("d-cd")).json()) as { pipelines: { id: string }[] };
      expect(card.pipelines.map((p) => p.id)).toEqual(["p-cons"]);
    });
  });

  describe("into Client Delivery from Consulting Delivery: the Production gate", () => {
    it.each(["agreement-signed", "payment-confirmed", "onboarding", "creative-and-approvals"])(
      "accepts a delivery stage before Production (%s) without the flags",
      async (key) => {
        const res = await post({ pipelineId: "p-cd", stageId: `cd-${key}` });

        expect(res.status).toBe(200);
        expect(deal()).toMatchObject({ pipelineId: "p-cd", stageId: `cd-${key}` });
      },
    );

    it.each(["production", "first-mailing-live"])("refuses %s without both flags, and moves nothing", async (key) => {
      const res = await post({ pipelineId: "p-cd", stageId: `cd-${key}` });

      expect(res.status).toBe(422);
      expect(await res.json()).toEqual({ code: "DELIVERY_GATE", error: GATE });
      expect(deal()).toMatchObject({ pipelineId: "p-cons", stageId: "cons-1" });
      expect(fake.tables.salesAuditLog).toHaveLength(0);
    });

    it("refuses Production when only one flag is Yes", async () => {
      flag("f-signed", "Yes");
      const res = await post({ pipelineId: "p-cd", stageId: "cd-production" });

      expect(res.status).toBe(422);
      expect(deal()).toMatchObject({ pipelineId: "p-cons" });
    });

    it("accepts Production when both flags are Yes", async () => {
      flag("f-signed", "Yes");
      flag("f-paid", "Yes");
      const res = await post({ pipelineId: "p-cd", stageId: "cd-production" });

      expect(res.status).toBe(200);
      expect(deal()).toMatchObject({ pipelineId: "p-cd", stageId: "cd-production" });
    });

    it("does not gate a stage called production in another pipeline", async () => {
      const res = await post({ pipelineId: "p-cons", stageId: "cons-production" }, "d-cd");

      expect(res.status).toBe(200);
      expect(deal("d-cd")).toMatchObject({ pipelineId: "p-cons", stageId: "cons-production" });
    });
  });
});
