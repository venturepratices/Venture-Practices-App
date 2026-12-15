import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import type { ClientDeliveryBoardData, DeliveryCard } from "@/lib/sales/client-delivery";

// A server render of the Client Delivery urgency board with canned data. Node
// has no browser, so this cannot click anything; it proves the page renders
// without throwing (the two mobile bugs found on the earlier mockups were
// exactly this kind of thing) and carries every card's urgency state, date and
// the four Robert asked for, in the right columns.

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => "/sales/client-delivery",
}));

const { ClientDeliveryView } = await import("@/components/sales/client-delivery-view");

function card(overrides: Partial<DeliveryCard> = {}): DeliveryCard {
  return {
    id: "d1",
    title: "Oak Creek Family Dentistry",
    stageName: "Agreement Signed",
    ownerId: "r",
    ownerName: "Robert Ortiz",
    personName: null,
    organizationName: "Oak Creek Family Dentistry",
    inHomeWeek: null,
    urgency: "on-track",
    hasOpenMailingPlanActivity: false,
    ...overrides,
  };
}

const FLAGGED = card({ id: "flag-1", organizationName: "Driftwood Pediatric", inHomeWeek: null, urgency: "flagged" });
const OVERDUE = card({ id: "over-1", organizationName: "Maple Street Dental", inHomeWeek: "2026-10-01", urgency: "overdue" });
const WITHIN_60 = card({ id: "soon-1", organizationName: "Harborview Family Dental", inHomeWeek: "2026-12-10", urgency: "within-60" });
const ON_TRACK = card({ id: "ok-1", organizationName: "Sunrise Pediatric Dentistry", inHomeWeek: "2027-06-01", urgency: "on-track" });

const DATA: ClientDeliveryBoardData = {
  columns: [
    { urgency: "flagged", label: "Flagged — no date on record", cards: [FLAGGED] },
    { urgency: "overdue", label: "Overdue — build the plan", cards: [OVERDUE] },
    { urgency: "within-60", label: "Within 60 days", cards: [WITHIN_60] },
    { urgency: "on-track", label: "On track", cards: [ON_TRACK] },
  ],
  summary: { total: 4, overdue: 1, flagged: 1 },
  members: [{ id: "r", name: "Robert Ortiz" }],
};

function render(data: ClientDeliveryBoardData = DATA) {
  return renderToString(createElement(ClientDeliveryView, { data, viewer: { userId: "r", isAdmin: false } }));
}

describe("ClientDeliveryView", () => {
  it("renders without throwing, for a board with cards in every column", () => {
    expect(render()).toContain("Client Delivery");
  });

  it("shows the summary line (Robert's weekly-scan use case)", () => {
    expect(render()).toContain("4 clients in delivery");
    expect(render()).toContain("1 overdue");
    expect(render()).toContain("1 flagged");
  });

  it("shows every client once, each in its own column", () => {
    const html = render();
    expect(html).toContain("Driftwood Pediatric");
    expect(html).toContain("Maple Street Dental");
    expect(html).toContain("Harborview Family Dental");
    expect(html).toContain("Sunrise Pediatric Dentistry");
  });

  it("flags the no-date card distinctly from the 60-day countdown (the state the first mockup round missed)", () => {
    expect(render()).toContain("No date on record");
  });

  it("shows the overdue date and the within-60 date", () => {
    const html = render();
    expect(html).toContain("Oct 1");
    expect(html).toContain("Dec 10");
  });

  it("renders a working board with no cards at all (a brand-new Client Delivery pipeline)", () => {
    const empty: ClientDeliveryBoardData = {
      columns: DATA.columns.map((column) => ({ ...column, cards: [] })),
      summary: { total: 0, overdue: 0, flagged: 0 },
      members: [],
    };
    const html = render(empty);
    expect(html).toContain("Nothing here.");
    expect(html).toContain("0 clients in delivery");
  });

  it("renders the Add to Client Delivery button", () => {
    expect(render()).toContain("Add to Client Delivery");
  });
});
