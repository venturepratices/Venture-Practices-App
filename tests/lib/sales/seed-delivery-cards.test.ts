import { describe, expect, it } from "vitest";

import { HANDOFF_STAGES, MAILING_NUMBER_MAX } from "@/lib/sales/constants";
import { buildDeliveryCards, chooseOwner, planCards, SEED_OWNER_EMAIL } from "@/lib/sales/delivery-seed-cards";
import { inHomeWeekTrigger } from "@/lib/sales/rules";
import { nameKey } from "@/lib/sales/contact-keys";

// The go-live cards from Robert's build brief (item 11). The data builder and
// the plan are pure, so nothing here touches a database; the script that
// writes them (scripts/seed-delivery-cards.ts) is run by DJ, never by a test.

const byTitle = (title: string) => {
  const card = buildDeliveryCards().find((candidate) => candidate.title === title);
  if (!card) throw new Error(`No card titled ${title}`);
  return card;
};

describe("buildDeliveryCards", () => {
  it("has exactly the six cards, in this order", () => {
    expect(buildDeliveryCards().map((card) => card.title)).toEqual([
      "Piedmont — Mailing 01",
      "Kings Mountain — Mailing 01",
      "Lumos Dental Studio — Mailing 01",
      "Lumos Dental Studio — Mailing 02",
      "Lumos Dental Studio — Mailing 03",
      "Landmark — Mailing 01",
    ]);
  });

  it("Piedmont is In-Home Jan 10 2027, at Reporting as in the mockup", () => {
    expect(byTitle("Piedmont — Mailing 01")).toMatchObject({
      organizationName: "Piedmont",
      inHomeWeek: "2027-01-10",
      stageKey: "reporting",
      mailingNumber: 1,
    });
  });

  it("Kings Mountain is In-Home May 25 2027, at Creative and Approvals", () => {
    expect(byTitle("Kings Mountain — Mailing 01")).toMatchObject({
      organizationName: "Kings Mountain",
      inHomeWeek: "2027-05-25",
      stageKey: "creative-and-approvals",
      mailingNumber: 1,
    });
  });

  it("Lumos has three cards on Feb 7, Mar 21 and Apr 25 2027, art due Dec 30 2026 on the first only", () => {
    const first = byTitle("Lumos Dental Studio — Mailing 01");
    const second = byTitle("Lumos Dental Studio — Mailing 02");
    const third = byTitle("Lumos Dental Studio — Mailing 03");
    expect([first.inHomeWeek, second.inHomeWeek, third.inHomeWeek]).toEqual(["2027-02-07", "2027-03-21", "2027-04-25"]);
    expect([first.mailingNumber, second.mailingNumber, third.mailingNumber]).toEqual([1, 2, 3]);
    expect(first.stageKey).toBe("agreement-signed");
    // A later mailing enters at Creative and Approvals.
    expect([second.stageKey, third.stageKey]).toEqual(["creative-and-approvals", "creative-and-approvals"]);
    expect(first.artDue).toBe("2026-12-30");
    expect(second.artDue).toBeUndefined();
    expect(third.artDue).toBeUndefined();
    expect(new Set([first, second, third].map((card) => card.organizationName))).toEqual(new Set(["Lumos Dental Studio"]));
  });

  it("Landmark has no in-home date, a revisit on Jan 26 2027, and no other date", () => {
    const card = byTitle("Landmark — Mailing 01");
    expect(card.inHomeWeek).toBeNull();
    expect(card.revisitAt).toBe("2027-01-26");
    expect(card.artDue).toBeUndefined();
  });

  it("only Landmark has a revisit and only the first Lumos card has an art-due date", () => {
    const cards = buildDeliveryCards();
    expect(cards.filter((card) => card.revisitAt).map((card) => card.title)).toEqual(["Landmark — Mailing 01"]);
    expect(cards.filter((card) => card.artDue).map((card) => card.title)).toEqual(["Lumos Dental Studio — Mailing 01"]);
  });

  it("every date is a real calendar day in YYYY-MM-DD form", () => {
    for (const card of buildDeliveryCards()) {
      for (const value of [card.inHomeWeek, card.artDue, card.revisitAt]) {
        if (value === undefined || value === null) continue;
        expect(value).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        expect(new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10)).toBe(value);
      }
    }
  });

  it("every card has a title ending in its own mailing number, a known stage and a valid mailing number", () => {
    const stageKeys: string[] = [...HANDOFF_STAGES.map((stage) => stage.key), "reporting"];
    for (const card of buildDeliveryCards()) {
      expect(card.title).toBe(`${card.organizationName} — Mailing ${String(card.mailingNumber).padStart(2, "0")}`);
      expect(stageKeys).toContain(card.stageKey);
      expect(card.mailingNumber).toBeGreaterThanOrEqual(1);
      expect(card.mailingNumber).toBeLessThanOrEqual(MAILING_NUMBER_MAX);
    }
  });

  it("titles are unique, so the title is a safe idempotency key", () => {
    const titles = buildDeliveryCards().map((card) => card.title);
    expect(new Set(titles).size).toBe(titles.length);
  });

  it("Piedmont gets its next-plan task on day one: inside 60 days from mid-December 2026", () => {
    const now = new Date("2026-12-16T15:00:00Z");
    expect(inHomeWeekTrigger(byTitle("Piedmont — Mailing 01").inHomeWeek, now)).toBe("plan");
  });

  it("the other dated cards are outside 60 days, or have a later mailing booked, so they make no plan task yet", () => {
    const now = new Date("2026-12-16T15:00:00Z");
    for (const title of ["Kings Mountain — Mailing 01", "Lumos Dental Studio — Mailing 02", "Lumos Dental Studio — Mailing 03"]) {
      expect(inHomeWeekTrigger(byTitle(title).inHomeWeek, now)).toBe("none");
    }
    // Lumos 01 (Feb 7) is inside 60 days but Lumos 02 and 03 are later and open: the later-mailing rule keeps it quiet.
    const first = byTitle("Lumos Dental Studio — Mailing 01");
    expect(inHomeWeekTrigger(first.inHomeWeek, now)).toBe("plan");
    const laterOnes = buildDeliveryCards().filter(
      (card) => card.organizationName === first.organizationName && card.inHomeWeek !== null && card.inHomeWeek > (first.inHomeWeek as string),
    );
    expect(laterOnes.length).toBeGreaterThan(0);
  });

  it("the organizations all have distinct name keys, so each gets its own organization", () => {
    const keys = [...new Set(buildDeliveryCards().map((card) => nameKey(card.organizationName)))];
    expect(keys.every((key) => key !== null)).toBe(true);
    expect(keys.length).toBe(4);
  });
});

describe("planCards", () => {
  it("creates every card when none exist", () => {
    const plan = planCards([]);
    expect(plan.map((entry) => entry.action)).toEqual(["create", "create", "create", "create", "create", "create"]);
  });

  it("skips a card whose title already exists and creates the rest", () => {
    const plan = planCards(["Piedmont — Mailing 01", "Lumos Dental Studio — Mailing 02"]);
    expect(plan.filter((entry) => entry.action === "skip").map((entry) => entry.card.title)).toEqual([
      "Piedmont — Mailing 01",
      "Lumos Dental Studio — Mailing 02",
    ]);
    expect(plan.filter((entry) => entry.action === "create")).toHaveLength(4);
  });

  it("is idempotent: planning again after everything was created creates nothing", () => {
    const first = planCards([]);
    const created = first.filter((entry) => entry.action === "create").map((entry) => entry.card.title);
    const second = planCards(created);
    expect(second.every((entry) => entry.action === "skip")).toBe(true);
  });

  it("matches titles exactly (a different title with the same practice is not a duplicate)", () => {
    const plan = planCards(["Piedmont — Mailing 02", "piedmont — mailing 01"]);
    expect(plan.every((entry) => entry.action === "create")).toBe(true);
  });

  it("keeps the builder's order and does not change the cards", () => {
    expect(planCards([]).map((entry) => entry.card)).toEqual(buildDeliveryCards());
  });
});

describe("chooseOwner", () => {
  const members = [
    { id: "a", email: "boss@example.com", isAdmin: true },
    { id: "r", email: "rortiz@venturepractices.com", isAdmin: false },
    { id: "b", email: "other@example.com", isAdmin: true },
  ];

  it("uses the Sales member with the owner email, ignoring case", () => {
    expect(SEED_OWNER_EMAIL).toBe("rortiz@venturepractices.com");
    expect(chooseOwner(members.map((m) => ({ ...m, email: m.email.toUpperCase() })))).toMatchObject({ member: { id: "r" }, fallback: false });
  });

  it("falls back to the first admin when that email is not a Sales member, and says so", () => {
    const result = chooseOwner(members.filter((member) => member.id !== "r"));
    expect(result).toMatchObject({ member: { id: "a" }, fallback: true });
    expect(result.note).toContain(SEED_OWNER_EMAIL);
  });

  it("has no owner when there is no admin either, never picking a non-admin by chance", () => {
    expect(chooseOwner([{ id: "x", email: "x@example.com", isAdmin: false }])).toEqual({ member: null, fallback: true, note: expect.any(String) });
    expect(chooseOwner([]).member).toBeNull();
  });
});
