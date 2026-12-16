import { beforeEach, describe, expect, it, vi } from "vitest";

import type { SalesActor } from "@/lib/sales/access";
import { createDeliveryCard, deliveryCardSchema } from "@/lib/sales/delivery-handoff";

import { makeFakeSalesDb, type FakeSalesDb } from "./fake-sales-db";

// Handing a won Sales deal off to Client Delivery: one new card, in the stage
// the person picks, named for the practice and the mailing. Runs the real code
// against the small in-memory database; nothing here reaches a real one.

vi.mock("@/lib/prisma", () => ({ prisma: {} }));

const NOW = new Date("2026-12-16T15:00:00Z");
const META = { ipAddress: "203.0.113.9", userAgent: "test" };

const owner: SalesActor = { userId: "m-rob", isAdmin: false, seesAllDeals: false, via: "user" };
const otherRep: SalesActor = { userId: "m-ben", isAdmin: false, seesAllDeals: true, via: "user" };
const admin: SalesActor = { userId: "m-admin", isAdmin: true, seesAllDeals: true, via: "user" };

let fake: FakeSalesDb;
let db: Parameters<typeof createDeliveryCard>[5];

const seedWorld = () => {
  for (const [id, name, extra] of [
    ["m-rob", "Robert Rep", {}],
    ["m-ben", "Ben Rep", {}],
    ["m-admin", "Ada Admin", { isAdmin: true }],
    ["m-gone", "Gone Person", { canUseSales: false }],
  ] as const) {
    fake.seed("teamMember", { id, name, email: `${id}@venture.test`, isAdmin: false, canUseSales: true, ...extra });
  }

  fake.seed("salesPipeline", { id: "p-dm", key: "direct-mail", name: "Direct Mail", kind: "SALES", position: 1, archivedAt: null });
  fake.seed("salesPipeline", { id: "p-cons", key: "consulting", name: "Consulting", kind: "CONSULTING", position: 3, archivedAt: null });
  fake.seed("salesPipeline", { id: "p-cd", key: "client-delivery", name: "Client Delivery", kind: "DELIVERY", position: 4, archivedAt: null });
  const stage = (id: string, pipelineId: string, key: string, name: string, position: number) =>
    fake.seed("salesStage", { id, pipelineId, key, name, position, isWon: false, isLost: false, requiresValue: false, isNoShow: false, archivedAt: null });
  stage("dm-won", "p-dm", "deal-won", "Deal Won", 5);
  stage("cd-agreement", "p-cd", "agreement-signed", "Agreement Signed", 1);
  stage("cd-payment", "p-cd", "payment-confirmed", "Payment Confirmed", 2);
  stage("cd-creative", "p-cd", "creative-and-approvals", "Creative and Approvals", 4);

  fake.seed("salesOrganization", { id: "o-lumos", name: "Lumos Dental Studio", ownerId: "m-rob" });
  fake.seed("salesPerson", { id: "pe-dana", name: "Dana Whitfield", ownerId: "m-rob", organizationId: "o-lumos" });

  fake.seed("salesDeal", {
    id: "d-src",
    title: "Lumos Dental Studio",
    pipelineId: "p-dm",
    stageId: "dm-won",
    ownerId: "m-rob",
    organizationId: "o-lumos",
    personId: "pe-dana",
    valueCents: 1_440_000,
    mrrCents: 120_000,
  });
  fake.seed("salesDeal", {
    id: "d-delivery",
    title: "Lumos Dental Studio — Mailing 02",
    pipelineId: "p-cd",
    stageId: "cd-agreement",
    ownerId: "m-rob",
    organizationId: "o-lumos",
    personId: "pe-dana",
  });

  const field = (id: string, key: string, label: string, pipelineKeys: string[] = []) =>
    fake.seed("salesCustomField", { id, key, label, entity: "DEAL", fieldType: "SELECT", options: [], pipelineKeys, position: 1, archivedAt: null });
  field("f-start", "how-would-you-like-to-start", "How would you like to start?");
  field("f-product", "product", "Product");
  field("f-other", "territory-hold-expiry", "Territory Hold Expiry", ["direct-mail"]);
  fake.seed("salesCustomFieldValue", { id: "v1", fieldId: "f-start", dealId: "d-src", value: "90-day trial" });
  fake.seed("salesCustomFieldValue", { id: "v2", fieldId: "f-product", dealId: "d-src", value: "Direct Mail" });
  fake.seed("salesCustomFieldValue", { id: "v3", fieldId: "f-other", dealId: "d-src", value: "2026-12-31" });
};

const input = { stage: "agreement-signed", mailingNumber: 1 } as const;
const run = (actor: SalesActor, sourceId = "d-src", body: Parameters<typeof createDeliveryCard>[2] = input) =>
  createDeliveryCard(actor, sourceId, body, META, NOW, db);
const rows = (table: keyof FakeSalesDb["tables"]) => fake.tables[table];
const newCards = () => rows("salesDeal").filter((row) => row.id !== "d-src" && row.id !== "d-delivery");

beforeEach(() => {
  fake = makeFakeSalesDb();
  db = {
    $transaction: (async (fn: (tx: unknown) => unknown) => fn({ ...fake.db, ghlSyncOutbox: { create: vi.fn() } })) as never,
  };
  seedWorld();
});

describe("createDeliveryCard", () => {
  it("creates a card at Agreement Signed named for the practice and the mailing", async () => {
    const result = await run(owner);

    expect(result.ok).toBe(true);
    const [card] = newCards();
    expect(result).toEqual({ ok: true, deal: { id: card.id } });
    expect(card).toMatchObject({
      title: "Lumos Dental Studio — Mailing 01",
      pipelineId: "p-cd",
      stageId: "cd-agreement",
      ownerId: "m-rob",
      organizationId: "o-lumos",
      personId: "pe-dana",
      // The Sales deal's value is the card's default (F2); never its monthly value.
      valueCents: 1_440_000,
      mrrCents: 0,
      status: "OPEN",
      stageEnteredAt: NOW,
    });
  });

  it("creates a card at Creative and Approvals for a later mailing, numbered with two digits", async () => {
    const result = await run(owner, "d-src", { stage: "creative-and-approvals", mailingNumber: 4 });

    expect(result.ok).toBe(true);
    expect(newCards()[0]).toMatchObject({ title: "Lumos Dental Studio — Mailing 04", stageId: "cd-creative" });
  });

  it("copies Product and How would you like to start, and nothing else", async () => {
    await run(owner);

    const [card] = newCards();
    const copied = rows("salesCustomFieldValue").filter((row) => row.dealId === card.id);
    expect(copied.map((row) => [row.fieldId, row.value]).sort()).toEqual([
      ["f-product", "Direct Mail"],
      ["f-start", "90-day trial"],
    ]);
  });

  it("skips a field that does not exist yet, without failing", async () => {
    rows("salesCustomField").splice(rows("salesCustomField").findIndex((f) => f.key === "product"), 1);

    const result = await run(owner);

    expect(result.ok).toBe(true);
    const [card] = newCards();
    expect(rows("salesCustomFieldValue").filter((row) => row.dealId === card.id).map((row) => row.fieldId)).toEqual(["f-start"]);
  });

  it("names the card for the person when the deal has no organization", async () => {
    Object.assign(rows("salesDeal").find((row) => row.id === "d-src")!, { organizationId: null });

    await run(owner);

    expect(newCards()[0]).toMatchObject({ title: "Dana Whitfield — Mailing 01", organizationId: null });
  });

  it("writes a created history row that names the source deal, and one per copied field", async () => {
    await run(owner);

    const [card] = newCards();
    const audits = rows("salesAuditLog").filter((row) => row.entityId === card.id);
    expect(audits.map((row) => row.action)).toEqual(["created", "field_changed", "field_changed"]);
    expect(audits[0]).toMatchObject({
      entityType: "SalesDeal",
      actorType: "USER",
      actorId: "m-rob",
      ipAddress: "203.0.113.9",
      after: { title: "Lumos Dental Studio — Mailing 01", stageName: "Agreement Signed", ownerId: "m-rob", fromDealId: "d-src" },
    });
  });

  it("lets an admin hand off someone else's deal; the card keeps the deal owner", async () => {
    const result = await run(admin);

    expect(result.ok).toBe(true);
    expect(newCards()[0]).toMatchObject({ ownerId: "m-rob" });
  });

  it("refuses someone who is neither the owner nor an admin (403) and writes nothing", async () => {
    const result = await run(otherRep);

    expect(result).toMatchObject({ ok: false, status: 403 });
    expect(newCards()).toEqual([]);
    expect(rows("salesAuditLog")).toEqual([]);
  });

  it("answers 404 for a deal the person cannot see", async () => {
    const result = await run(owner, "d-missing");

    expect(result).toMatchObject({ ok: false, status: 404 });
    expect(newCards()).toEqual([]);
  });

  it("refuses a deal that is already a delivery card (400)", async () => {
    const result = await run(owner, "d-delivery");

    expect(result).toMatchObject({ ok: false, status: 400 });
    expect(newCards()).toEqual([]);
    expect(rows("salesAuditLog")).toEqual([]);
  });

  it("refuses a lost deal (400) with a plain message, and writes nothing", async () => {
    Object.assign(rows("salesDeal").find((row) => row.id === "d-src")!, { status: "LOST" });

    const result = await run(owner);

    expect(result).toEqual({ ok: false, status: 400, error: "A lost deal can't be handed off to Client Delivery." });
    expect(newCards()).toEqual([]);
    expect(rows("salesAuditLog")).toEqual([]);
  });

  it("allows a won deal: a later mailing may come from a deal that is already won", async () => {
    Object.assign(rows("salesDeal").find((row) => row.id === "d-src")!, { status: "WON" });

    const result = await run(owner);

    expect(result.ok).toBe(true);
    expect(newCards()).toHaveLength(1);
  });

  it("refuses a deal from the Consulting pipeline (400) with a plain message", async () => {
    Object.assign(rows("salesDeal").find((row) => row.id === "d-src")!, { pipelineId: "p-cons" });

    const result = await run(owner);

    expect(result).toEqual({ ok: false, status: 400, error: "Only a Sales deal can be handed off to Client Delivery." });
    expect(newCards()).toEqual([]);
    expect(rows("salesAuditLog")).toEqual([]);
  });

  it("refuses a second card for the same practice and mailing (409) and writes nothing", async () => {
    expect((await run(owner)).ok).toBe(true);
    const cardsBefore = newCards().length;
    const auditsBefore = rows("salesAuditLog").length;

    const result = await run(owner);

    expect(result).toEqual({ ok: false, status: 409, error: "Lumos Dental Studio — Mailing 01 already exists on the Client Delivery board." });
    expect(newCards()).toHaveLength(cardsBefore);
    expect(rows("salesAuditLog")).toHaveLength(auditsBefore);
  });

  it("does not count an archived card, and lets a different mailing number through", async () => {
    expect((await run(owner)).ok).toBe(true);
    Object.assign(newCards()[0], { archivedAt: new Date("2026-12-01T00:00:00Z") });

    expect((await run(owner)).ok).toBe(true);
    expect((await run(owner, "d-src", { stage: "agreement-signed", mailingNumber: 3 })).ok).toBe(true);
    expect(newCards().map((row) => row.title)).toEqual([
      "Lumos Dental Studio — Mailing 01",
      "Lumos Dental Studio — Mailing 01",
      "Lumos Dental Studio — Mailing 03",
    ]);
  });

  it("takes a lock on the practice and mailing, so two handoffs at once take turns", async () => {
    await run(owner);

    expect(fake.locks).toEqual(["delivery-card:o-lumos:Lumos Dental Studio — Mailing 01"]);
  });

  it("refuses when the deal owner no longer has Sales access (400)", async () => {
    Object.assign(rows("salesDeal").find((row) => row.id === "d-src")!, { ownerId: "m-gone" });

    const result = await run(admin);

    expect(result).toMatchObject({ ok: false, status: 400 });
    expect(newCards()).toEqual([]);
  });

  it("refuses when Client Delivery is not set up (400)", async () => {
    Object.assign(rows("salesPipeline").find((row) => row.id === "p-cd")!, { archivedAt: new Date() });

    const result = await run(owner);

    expect(result).toMatchObject({ ok: false, status: 400 });
    expect(newCards()).toEqual([]);
  });
});

describe("deliveryCardSchema", () => {
  it.each([
    [{ stage: "agreement-signed", mailingNumber: 1 }, true],
    [{ stage: "creative-and-approvals", mailingNumber: 6 }, true],
    [{ stage: "production", mailingNumber: 1 }, false],
    [{ stage: "agreement-signed", mailingNumber: 0 }, false],
    [{ stage: "agreement-signed", mailingNumber: 7 }, false],
    [{ stage: "agreement-signed", mailingNumber: 1.5 }, false],
    [{ stage: "agreement-signed", mailingNumber: 1, extra: true }, false],
  ])("%j parses: %s", (body, ok) => {
    expect(deliveryCardSchema.safeParse(body).success).toBe(ok);
  });
});
