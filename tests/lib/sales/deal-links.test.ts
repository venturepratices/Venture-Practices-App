import { beforeEach, describe, expect, it, vi } from "vitest";

import type { SalesActor } from "@/lib/sales/access";
import { addDealLink, dealLinkSchema, removeDealLink } from "@/lib/sales/deal-links";

import { makeFakeSalesDb, type FakeSalesDb } from "./fake-sales-db";

// Pinned document links on a deal card: add and remove by the owner or an
// admin, https only, audited. Runs the real code against the small in-memory
// database; nothing here reaches a real one.

vi.mock("@/lib/prisma", () => ({ prisma: {} }));

const META = { ipAddress: "203.0.113.9", userAgent: "test" };
const owner: SalesActor = { userId: "m-rob", isAdmin: false, seesAllDeals: false, via: "user" };
const otherRep: SalesActor = { userId: "m-ben", isAdmin: false, seesAllDeals: true, via: "user" };
const stranger: SalesActor = { userId: "m-ben", isAdmin: false, seesAllDeals: false, via: "user" };
const admin: SalesActor = { userId: "m-admin", isAdmin: true, seesAllDeals: true, via: "user" };

const DRIVE = "https://drive.google.com/drive/folders/abc123";

let fake: FakeSalesDb;
let db: Parameters<typeof addDealLink>[4];

const links = () => fake.tables.salesDealLink;
const audits = () => fake.tables.salesAuditLog.filter((row) => row.entityType === "SalesDeal");
const add = (actor: SalesActor, label: string, url: string, dealId = "d1") => addDealLink(actor, dealId, { label, url }, META, db);

beforeEach(() => {
  fake = makeFakeSalesDb();
  db = { $transaction: (async (fn: (tx: unknown) => unknown) => fn({ ...fake.db, ghlSyncOutbox: { create: vi.fn() } })) as never };
  fake.seed("teamMember", { id: "m-rob", name: "Robert Rep", email: "rob@venture.test", isAdmin: false, canUseSales: true });
  fake.seed("salesPipeline", { id: "p-cd", key: "client-delivery", name: "Client Delivery", kind: "DELIVERY", position: 4, archivedAt: null });
  fake.seed("salesStage", { id: "cd-1", pipelineId: "p-cd", key: "agreement-signed", name: "Agreement Signed", position: 1, archivedAt: null });
  fake.seed("salesDeal", { id: "d1", title: "Lumos Dental Studio", pipelineId: "p-cd", stageId: "cd-1", ownerId: "m-rob" });
  fake.seed("salesDeal", { id: "d-archived", title: "Gone", pipelineId: "p-cd", stageId: "cd-1", ownerId: "m-rob", archivedAt: new Date("2026-12-01T00:00:00Z") });
});

describe("addDealLink", () => {
  it("lets the deal owner pin a link", async () => {
    const result = await add(owner, "Deck", DRIVE);

    expect(result.ok).toBe(true);
    expect(links()).toHaveLength(1);
    expect(links()[0]).toMatchObject({ dealId: "d1", label: "Deck", url: DRIVE, createdBy: "m-rob" });
    expect(result).toEqual({ ok: true, link: { id: links()[0].id, label: "Deck", url: DRIVE } });
  });

  it("lets an admin pin a link on someone else's deal", async () => {
    const result = await add(admin, "Buyer notes", DRIVE);

    expect(result.ok).toBe(true);
    expect(links()[0]).toMatchObject({ createdBy: "m-admin" });
  });

  it("refuses 403 to someone who can see the deal but does not own it", async () => {
    const result = await add(otherRep, "Deck", DRIVE);

    expect(result).toMatchObject({ ok: false, status: 403 });
    expect(links()).toHaveLength(0);
  });

  it("answers 404 for a deal this person cannot see, an archived deal and a missing deal", async () => {
    expect(await add(stranger, "Deck", DRIVE)).toMatchObject({ ok: false, status: 404 });
    expect(await add(owner, "Deck", DRIVE, "d-archived")).toMatchObject({ ok: false, status: 404 });
    expect(await add(owner, "Deck", DRIVE, "nope")).toMatchObject({ ok: false, status: 404 });
    expect(links()).toHaveLength(0);
  });

  it("trims the label and the url", async () => {
    await add(owner, "  Talk track  ", `  ${DRIVE}  `);

    expect(links()[0]).toMatchObject({ label: "Talk track", url: DRIVE });
  });

  it("caps links at 20 a deal, with a clear message, and takes more once one is removed", async () => {
    for (let i = 0; i < 20; i++) expect((await add(owner, `Doc ${i}`, `${DRIVE}${i}`)).ok).toBe(true);

    const twentyFirst = await add(owner, "One too many", DRIVE);
    expect(twentyFirst).toMatchObject({ ok: false, status: 400 });
    expect((twentyFirst as { error: string }).error).toMatch(/20 links/);
    expect(links()).toHaveLength(20);

    const first = links()[0];
    expect((await removeDealLink(owner, "d1", first.id as string, META, db)).ok).toBe(true);
    expect((await add(owner, "Fits now", DRIVE)).ok).toBe(true);
  });

  it("writes a link_added history row with the label and url", async () => {
    await add(owner, "Deck", DRIVE);

    expect(audits()).toHaveLength(1);
    expect(audits()[0]).toMatchObject({
      entityId: "d1",
      action: "link_added",
      actorType: "USER",
      actorId: "m-rob",
      after: { linkId: links()[0].id, label: "Deck", url: DRIVE },
    });
  });

  it("writes nothing when it refuses", async () => {
    await add(otherRep, "Deck", DRIVE);

    expect(audits()).toHaveLength(0);
  });
});

describe("dealLinkSchema (what a link may be)", () => {
  const parse = (url: string, label = "Deck") => dealLinkSchema.safeParse({ label, url });

  it("accepts an https url", () => {
    expect(parse(DRIVE).success).toBe(true);
  });

  it.each([
    ["javascript:", "javascript:alert(1)"],
    ["JavaScript: in capitals", "JaVaScRiPt:alert(1)"],
    ["data:", "data:text/html,<script>alert(1)</script>"],
    ["http:", "http://drive.google.com/x"],
    ["ftp:", "ftp://example.com/x"],
    ["file:", "file:///etc/passwd"],
    ["empty", ""],
    ["blank", "   "],
    ["relative path", "/sales/deals"],
    ["a bare host", "drive.google.com/x"],
    ["protocol-relative", "//drive.google.com/x"],
    ["credentials in the url", "https://user:pass@drive.google.com/x"],
    ["a username only", "https://user@drive.google.com/x"],
    ["not a url", "not a url"],
    ["a control-character scheme trick", "java\tscript:alert(1)"],
    // These parse as https but a browser reads them as relative links on our own site.
    ["https with no slashes", "https:evil.com"],
    ["https with one slash", "https:/evil.com"],
    ["https with a backslash", "https:\\evil.com"],
    ["a space inside the address", "https://drive.google.com/my folder"],
  ])("refuses %s", (_name, url) => {
    expect(parse(url).success).toBe(false);
  });

  it("refuses an empty or blank label and one past 80 characters", () => {
    expect(parse(DRIVE, "").success).toBe(false);
    expect(parse(DRIVE, "   ").success).toBe(false);
    expect(parse(DRIVE, "x".repeat(81)).success).toBe(false);
    expect(parse(DRIVE, "x".repeat(80)).success).toBe(true);
  });

  it("refuses a url past 2000 characters", () => {
    expect(parse(`https://example.com/${"a".repeat(2000)}`).success).toBe(false);
  });

  it("accepts an https scheme in capitals and keeps what was typed", () => {
    expect(dealLinkSchema.parse({ label: "Deck", url: "HTTPS://Drive.Google.com/x" }).url).toBe("HTTPS://Drive.Google.com/x");
  });

  it.each([
    ["too long", `https://example.com/${"a".repeat(2000)}`, "That link is too long (over 2000 characters)."],
    ["with a space", "https://drive.google.com/my folder", "A link can't have spaces in it."],
    ["with a line break", "https://drive.google.com/x\ny", "A link can't have spaces in it."],
    ["not https", "http://example.com", "Enter a link that starts with https://"],
    ["a relative look-alike", "https:/evil.com", "Enter a link that starts with https://"],
    ["empty", "", "Enter a link that starts with https://"],
  ])("says why in plain words when the link is %s", (_name, url, message) => {
    const result = parse(url);
    expect(result.success).toBe(false);
    expect(result.error?.issues.map((issue) => issue.message)).toEqual([message]);
  });

  it("refuses unknown keys", () => {
    expect(dealLinkSchema.safeParse({ label: "Deck", url: DRIVE, dealId: "other" }).success).toBe(false);
  });

  it("trims what it accepts", () => {
    expect(dealLinkSchema.parse({ label: "  Deck ", url: ` ${DRIVE} ` })).toEqual({ label: "Deck", url: DRIVE });
  });
});

describe("addDealLink with a refused url (Review Focus 5)", () => {
  it.each(["javascript:alert(1)", "data:text/html,hi", "http://example.com", "", "https:evil.com", "https:/evil.com"])("never stores %s", async (url) => {
    // The routes run the schema first; the lib refuses too, so no caller can skip it.
    const result = await add(owner, "Deck", url);

    expect(result).toMatchObject({ ok: false, status: 400 });
    expect(links()).toHaveLength(0);
    expect(audits()).toHaveLength(0);
  });

  it("answers with the plain reason when the link has a space in it", async () => {
    expect(await add(owner, "Deck", "https://drive.google.com/my folder")).toEqual({ ok: false, status: 400, error: "A link can't have spaces in it." });
  });
});

describe("removeDealLink", () => {
  const seedLink = (extra: Record<string, unknown> = {}) =>
    fake.seed("salesDealLink", { id: "l1", dealId: "d1", label: "Deck", url: DRIVE, createdBy: "m-rob", ...extra });

  it("lets the owner remove a link and records what was removed", async () => {
    seedLink();

    const result = await removeDealLink(owner, "d1", "l1", META, db);

    expect(result).toEqual({ ok: true });
    expect(links()).toHaveLength(0);
    expect(audits()[0]).toMatchObject({ action: "link_removed", entityId: "d1", before: { linkId: "l1", label: "Deck", url: DRIVE } });
  });

  it("lets an admin remove a link on someone else's deal", async () => {
    seedLink();

    expect((await removeDealLink(admin, "d1", "l1", META, db)).ok).toBe(true);
    expect(links()).toHaveLength(0);
  });

  it("refuses 403 to a non-owner and leaves the link", async () => {
    seedLink();

    expect(await removeDealLink(otherRep, "d1", "l1", META, db)).toMatchObject({ ok: false, status: 403 });
    expect(links()).toHaveLength(1);
    expect(audits()).toHaveLength(0);
  });

  it("answers 404 for a link that is not on this deal", async () => {
    fake.seed("salesDeal", { id: "d2", title: "Other", pipelineId: "p-cd", stageId: "cd-1", ownerId: "m-rob" });
    seedLink({ id: "l-other", dealId: "d2" });

    expect(await removeDealLink(owner, "d1", "l-other", META, db)).toMatchObject({ ok: false, status: 404 });
    expect(await removeDealLink(owner, "d1", "missing", META, db)).toMatchObject({ ok: false, status: 404 });
    expect(links()).toHaveLength(1);
  });

  it("answers 404 for a deal this person cannot see", async () => {
    seedLink();

    expect(await removeDealLink(stranger, "d1", "l1", META, db)).toMatchObject({ ok: false, status: 404 });
    expect(links()).toHaveLength(1);
  });
});
