import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import type { BoardCard, BoardPageData, BoardStage } from "@/lib/sales/board";

import { contrast, over, shownPaint, token, utilityColour } from "./theme-colours";

// A server render of the Deals screen with canned data. Node has no browser, so
// this cannot click anything; it proves the board, list and toolbar render
// without throwing and carry the labels, words and sizes the plan asks for.

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => "/sales/deals",
  useSearchParams: () => new URLSearchParams("pipeline=direct-mail"),
}));

const { DealsView } = await import("@/components/sales/deals-view");

const NOW = "2026-11-05T15:00:00.000Z";

function stage(id: string, name: string, extra: Partial<BoardStage> = {}): BoardStage {
  return {
    id,
    key: id,
    name,
    position: 0,
    probability: 30,
    isWon: false,
    isLost: false,
    requiresValue: false,
    isNoShow: false,
    rottingDays: 14,
    ...extra,
  };
}

const DEMO = stage("s3", "Demo Complete");
const PROPOSAL = stage("s4", "Proposal Sent", { requiresValue: true, probability: 60 });

const CARD: BoardCard = {
  id: "d1",
  title: "Bright Smile Dental",
  valueCents: 1440000,
  mrrCents: 120000,
  stageId: "s3",
  status: "OPEN",
  stageEnteredAt: "2026-10-20T15:00:00.000Z",
  ownerId: "u1",
  inHomeWeek: null,
  gateCleared: false,
  personName: "Sarah K.",
  organizationName: "Bright Smile Dental",
  next: { type: "CALL", subject: "Follow-up call", dueAt: "2026-11-03T15:00:00.000Z", hasTime: true },
};

// A demo booked for tomorrow at 2 PM Eastern (19:00 UTC in November).
const BOOKED: BoardCard = {
  ...CARD,
  id: "d3",
  title: "Oak Family Dentistry",
  next: { type: "MEETING", subject: "Demo", dueAt: "2026-11-06T19:00:00.000Z", hasTime: true },
};

function pageData(extra: Partial<BoardPageData> = {}): BoardPageData {
  const pipeline = { id: "p1", key: "direct-mail", name: "Direct Mail", kind: "SALES" as const };
  return {
    query: { pipeline: "direct-mail", view: "board", scope: "everyone", status: "open", next: "any", stage: null, q: "", cursor: null },
    pipelines: [pipeline, { id: "p2", key: "new-mover-mail", name: "New Mover Mail", kind: "SALES" }],
    pipeline,
    stages: [DEMO, PROPOSAL],
    columns: [
      { stage: DEMO, count: 51, totalCents: 1440000, cards: [CARD] },
      { stage: PROPOSAL, count: 0, totalCents: 0, cards: [] },
    ],
    list: null,
    totals: { count: 51, valueCents: 1440000 },
    members: [
      { id: "u1", name: "Ben Example" },
      { id: "u2", name: "Robert O." },
    ],
    canSeeEveryone: true,
    ...extra,
  };
}

/** The server HTML, without the comment markers React puts between adjacent text pieces. */
function render(
  data: BoardPageData,
  viewer = { userId: "u1", isAdmin: false },
  savedViews: { view: import("@/lib/sales/board-query").SavedBoardView; summary: string }[] = [],
) {
  return renderToString(createElement(DealsView, { data, viewer, openNew: false, now: NOW, savedViews })).replaceAll(
    "<!-- -->",
    "",
  );
}

/** One stage's column (its <section>) in the board HTML. */
function column(html: string, stageName: string) {
  const start = html.indexOf(`aria-label="${stageName},`);
  expect(start, stageName).toBeGreaterThan(-1);
  return html.slice(start, html.indexOf("</section>", start));
}

describe("Deals screen (server render)", () => {
  it("renders the toolbar, the columns and a card", () => {
    const html = render(pageData());
    expect(html).toContain('aria-label="Pipeline"');
    expect(html).toContain('aria-label="Board view"');
    expect(html).toContain('aria-label="List view"');
    expect(html).toContain("Everyone");
    expect(html).toContain("Just me");
    expect(html).toContain('placeholder="Filter this board"');
    expect(html).toContain('aria-label="Add deal"');
    expect(html).toContain("$14,400 · 51 deals");
    expect(html).toContain('aria-label="Demo Complete, 51 deals"');
    expect(html).toContain('title="Win chance 30%"');
    expect(html).toContain("Showing 1 of 51.");
    expect(html).toContain("Open list view");
    expect(html).toContain("Swipe sideways for more stages. Press and hold a deal to move it.");
  });

  it("carries a Views button on the toolbar (Task 26)", () => {
    const html = render(pageData());
    expect(html).toMatch(/<button[^>]*aria-haspopup="menu"[^>]*>(?:<svg[^>]*>.*?<\/svg>)?Views</);
  });

  it("marks the Stage filter on the Filter button and shows the strip under the toolbar (Task 26)", () => {
    const html = render(
      pageData({
        query: {
          pipeline: "direct-mail",
          view: "board",
          scope: "everyone",
          status: "open",
          next: "any",
          stage: "s4",
          q: "",
          cursor: null,
        },
        columns: [{ stage: PROPOSAL, count: 0, totalCents: 0, cards: [] }],
      }),
    );
    expect(html).toContain('aria-label="Filter, 1 active"');
    expect(html).toContain("Showing");
    expect(html).toContain("Proposal Sent");
    expect(html).toContain("only.");
    expect(html).toContain("Show all stages");
  });

  it("hides the Stage strip when the stage key is not among the shown stages (Task 26)", () => {
    const html = render(
      pageData({
        query: {
          pipeline: "direct-mail",
          view: "board",
          scope: "everyone",
          status: "open",
          next: "any",
          stage: "nope",
          q: "",
          cursor: null,
        },
      }),
    );
    // The strip's own "only." never shows, and the link button to clear a Stage filter is absent.
    expect(html).not.toContain("Show all stages");
  });

  it("never lets a toolbar control that fills its line on a phone shrink to nothing", () => {
    // At 375px the pipeline picker (flex-1 from a zero basis, min-w-0) was left
    // about 21px: an empty box with the pipeline name invisible (C2). A control
    // that grows into the space left on its line needs a minimum on phones of
    // at least 8rem, or a line of its own.
    const html = render(pageData());
    const growers = [...html.matchAll(/class="([^"]*)"/g)]
      .map((match) => match[1].split(/\s+/))
      .filter((classes) => classes.some((name) => /^max-sm:(?:flex-1|flex-auto|grow)$/.test(name)));
    expect(growers.length).toBeGreaterThanOrEqual(2); // the pipeline picker and the search box
    for (const classes of growers) {
      const rem = classes.reduce((best, name) => {
        if (name === "max-sm:basis-full") return Infinity;
        const scale = /^max-sm:min-w-(\d+(?:\.\d+)?)$/.exec(name);
        if (scale) return Math.max(best, Number(scale[1]) / 4);
        const exact = /^max-sm:min-w-\[(\d+(?:\.\d+)?)rem\]$/.exec(name);
        return exact ? Math.max(best, Number(exact[1])) : best;
      }, 0);
      expect(rem, classes.join(" ")).toBeGreaterThanOrEqual(8);
    }
    expect(html).toMatch(/aria-label="Pipeline"[^>]*class="[^"]*max-sm:min-w-/);
  });

  it("explains an empty later column and says where new deals start (Decision 20, spec 7.12)", () => {
    const html = render(pageData());
    const proposal = column(html, "Proposal Sent");
    expect(proposal).toContain("No deals in Proposal Sent yet.");
    expect(proposal).toContain("New deals start in Demo Complete. Move them here when they reach this stage.");
    // Add deal always starts a deal in the first stage (spec rule 1): a "+ Deal" in
    // this column read as "add one here", and the new deal then landed off screen (M1).
    expect(proposal).not.toContain('aria-label="Add deal"');
    expect(proposal).not.toContain("<button");
  });

  it("offers + Deal in an empty first column, where new deals start", () => {
    const first = column(
      render(
        pageData({
          columns: [
            { stage: DEMO, count: 0, totalCents: 0, cards: [] },
            { stage: PROPOSAL, count: 1, totalCents: 1440000, cards: [{ ...CARD, stageId: "s4" }] },
          ],
        }),
      ),
      "Demo Complete",
    );
    expect(first).toContain("No deals in Demo Complete yet.");
    expect(first).toContain("New deals start here.");
    expect(first).toMatch(/<button[^>]*aria-label="Add deal"[^>]*>(?:<svg[^>]*>.*?<\/svg>)?Deal<\/button>/);
  });

  it("says an empty column has no matching deals while filters are on (M5)", () => {
    // Proposal Sent may hold deals the filter hides: "No deals in Proposal Sent yet." said it was empty.
    const html = render(
      pageData({
        query: { pipeline: "direct-mail", view: "board", scope: "everyone", status: "open", next: "overdue", stage: null, q: "", cursor: null },
      }),
    );
    const proposal = column(html, "Proposal Sent");
    expect(proposal).toContain("No matching deals in Proposal Sent.");
    expect(proposal).not.toContain("yet.");
    expect(proposal).not.toContain("New deals start");
    // Clearing the filters is the action then, not Add deal.
    expect(proposal).not.toContain("Add deal");
  });

  describe("with Just me on (K2)", () => {
    // Teammates may have deals in a stage that is empty for you: "No deals in
    // Proposal Sent yet." said the stage was empty for everyone.
    const MINE = { pipeline: "direct-mail", view: "board", scope: "mine", status: "open", next: "any", stage: null, q: "", cursor: null } as const;

    it("says an empty later column has no deals of yours, with the same note", () => {
      const proposal = column(render(pageData({ query: MINE })), "Proposal Sent");
      expect(proposal).toContain("No deals of yours in Proposal Sent yet.");
      expect(proposal).not.toContain("No deals in Proposal Sent yet.");
      expect(proposal).toContain("New deals start in Demo Complete. Move them here when they reach this stage.");
      expect(proposal).not.toContain("<button");
    });

    it("says an empty first column has no deals of yours and still offers + Deal", () => {
      const first = column(
        render(
          pageData({
            query: MINE,
            columns: [
              { stage: DEMO, count: 0, totalCents: 0, cards: [] },
              { stage: PROPOSAL, count: 1, totalCents: 1440000, cards: [{ ...CARD, stageId: "s4" }] },
            ],
          }),
        ),
        "Demo Complete",
      );
      expect(first).toContain("No deals of yours in Demo Complete yet.");
      expect(first).toContain("New deals start here.");
      expect(first).toMatch(/<button[^>]*aria-label="Add deal"[^>]*>(?:<svg[^>]*>.*?<\/svg>)?Deal<\/button>/);
    });

    it("matches the empty pipeline's line in the other columns", () => {
      const html = render(
        pageData({
          query: MINE,
          columns: [
            { stage: DEMO, count: 0, totalCents: 0, cards: [] },
            { stage: PROPOSAL, count: 0, totalCents: 0, cards: [] },
          ],
          totals: { count: 0, valueCents: 0 },
        }),
      );
      expect(html).toContain("No deals of yours in Direct Mail yet.");
      expect(column(html, "Proposal Sent")).toContain("No deals of yours in Proposal Sent yet.");
    });

    it("still says no matching deals while filters are on", () => {
      const proposal = column(render(pageData({ query: { ...MINE, next: "overdue" } })), "Proposal Sent");
      expect(proposal).toContain("No matching deals in Proposal Sent.");
      expect(proposal).not.toContain("of yours");
    });

    it("keeps the plain line for someone who only ever sees their own deals", () => {
      // No Everyone to switch to: "of yours" would hint at deals they cannot see.
      const proposal = column(render(pageData({ query: MINE, canSeeEveryone: false })), "Proposal Sent");
      expect(proposal).toContain("No deals in Proposal Sent yet.");
      expect(proposal).not.toContain("of yours");
    });
  });

  it("draws the card like the mockup: value, monthly value, overdue pill, rotting days, owner", () => {
    const html = render(pageData());
    expect(html).toContain("Bright Smile Dental");
    expect(html).toContain("$1,200/mo");
    expect(html).toContain("Overdue 2d");
    expect(html).toContain('aria-label="16 days in this stage, idle too long"');
    expect(html).toContain('aria-label="Owner: Ben Example"');
    expect(html).toContain(">BE<");
    // Only the owner or an admin may drag it: the owner's card is draggable.
    expect(html).toContain('aria-roledescription="deal"');
  });

  it("says the chosen time on the card's next-step pill and in its label", () => {
    const html = render(
      pageData({
        columns: [
          { stage: DEMO, count: 1, totalCents: 1440000, cards: [BOOKED] },
          { stage: PROPOSAL, count: 0, totalCents: 0, cards: [] },
        ],
      }),
    );
    expect(html).toContain("Tomorrow, 2:00 PM");
    expect(html).toContain("Meeting Tomorrow, 2:00 PM");
    // A 240px column leaves about 200px inside a card: with a time and an idle-days
    // pill the row can be wider, so it wraps (the avatar drops a line) instead of spilling out.
    expect(html).toMatch(/<div class="mt-1 flex flex-wrap items-center gap-1\.5"><span[^>]*bg-status-success/);
  });

  it("shows the chosen time in the list view's Next activity too", () => {
    const html = render(
      pageData({
        query: { pipeline: "direct-mail", view: "list", scope: "everyone", status: "open", next: "any", stage: null, q: "", cursor: null },
        columns: null,
        list: { rows: [{ ...BOOKED, stageName: "Demo Complete" }], nextCursor: null },
      }),
    );
    expect(html).toContain("Tomorrow, 2:00 PM");
  });

  it("labels the Won drop zone in a green dark enough to read on white (spec 7.11)", () => {
    const html = render(pageData());
    // green-600 text on white is 3.2:1; green-700 is 4.9:1.
    expect(html).toMatch(/class="[^"]*border-green-700 text-green-700[^"]*"[^>]*>(?:<svg[^>]*>.*?<\/svg>)?Won</);
    expect(html).not.toContain("border-green-600 text-green-600");
  });

  it("does not make someone else's card draggable", () => {
    const html = render(pageData(), { userId: "u2", isAdmin: false });
    expect(html).not.toContain('aria-roledescription="deal"');
    expect(html).toContain('role="button"');
  });

  it("hides Everyone / Just me for someone who sees only their own deals", () => {
    const html = render(pageData({ canSeeEveryone: false }));
    expect(html).not.toContain("Just me");
  });

  it("marks active filters on the Filter button and says when nothing matches", () => {
    const html = render(
      pageData({
        query: { pipeline: "direct-mail", view: "board", scope: "everyone", status: "won", next: "overdue", stage: null, q: "", cursor: null },
        columns: [
          { stage: DEMO, count: 0, totalCents: 0, cards: [] },
          { stage: PROPOSAL, count: 0, totalCents: 0, cards: [] },
        ],
        totals: { count: 0, valueCents: 0 },
      }),
    );
    expect(html).toContain('aria-label="Filter, 2 active"');
    expect(html).toContain("No deals match these filters.");
    expect(html).toContain("Clear filters");
    for (const stageName of ["Demo Complete", "Proposal Sent"]) {
      expect(column(html, stageName)).toContain(`No matching deals in ${stageName}.`);
    }
  });

  it("shows the empty pipeline once, in the first column, with a way to add a deal", () => {
    const html = render(
      pageData({
        columns: [
          { stage: DEMO, count: 0, totalCents: 0, cards: [] },
          { stage: PROPOSAL, count: 0, totalCents: 0, cards: [] },
        ],
        totals: { count: 0, valueCents: 0 },
      }),
    );
    expect(html).toContain("No deals in Direct Mail yet.");
    expect(html).toContain("Add a deal by hand to get started.");
    expect(html).not.toContain("No deals in Demo Complete yet.");
    // The other columns keep just the mockup line: one way to add a deal is enough.
    const proposal = column(html, "Proposal Sent");
    expect(proposal).toContain("No deals in Proposal Sent yet.");
    expect(proposal).not.toContain("Add deal");
  });

  describe("the Payment Confirmed hard gate tag", () => {
    const AGREEMENT = stage("c1", "Agreement Signed", { key: "agreement-signed", probability: 0, rottingDays: null });
    const PAYMENT = stage("c2", "Payment Confirmed", { key: "payment-confirmed", probability: 0, rottingDays: null });
    const delivery = () => {
      const pipeline = { id: "p9", key: "client-delivery", name: "Client Delivery", kind: "DELIVERY" as const };
      return pageData({
        query: { pipeline: "client-delivery", view: "board", scope: "everyone", status: "open", next: "any", stage: null, q: "", cursor: null },
        pipeline,
        pipelines: [pipeline],
        stages: [AGREEMENT, PAYMENT],
        columns: [
          { stage: AGREEMENT, count: 0, totalCents: 0, cards: [] },
          { stage: PAYMENT, count: 0, totalCents: 0, cards: [] },
        ],
      });
    };

    it("tags the Payment Confirmed column on the Client Delivery board, and only that one", () => {
      const html = render(delivery());
      expect(column(html, "Payment Confirmed")).toContain("Hard gate");
      expect(column(html, "Agreement Signed")).not.toContain("Hard gate");
    });

    it("says in words what the gate is for, and uses the coral token", () => {
      const payment = column(render(delivery()), "Payment Confirmed");
      expect(payment).toContain("Production needs a signed agreement and a processed payment");
      expect(payment).toMatch(/class="[^"]*border-secondary-accent[^"]*"[^>]*>(?:<svg[^>]*>.*?<\/svg>)?Hard gate</);
    });

    it("gives touch and screen-reader users the rule too: an aria-label that states it in words, besides the title", () => {
      const payment = column(render(delivery()), "Payment Confirmed");
      expect(payment).toContain('aria-label="Hard gate: needs a signed agreement and a processed payment before Production"');
      expect(payment).toContain('title="Production needs a signed agreement and a processed payment. Set both to Yes first."');
    });

    it("never puts white text on the coral fill (it is 3:1 on white)", () => {
      const tag = [...render(delivery()).matchAll(/class="([^"]*)"[^>]*>(?:<svg[^>]*>.*?<\/svg>)?Hard gate</g)][0][1];
      expect(tag).not.toMatch(/text-white|text-secondary-accent-foreground/);
    });

    it("does not tag a stage of the same name on a Sales pipeline", () => {
      const html = render(pageData({ stages: [PAYMENT], columns: [{ stage: PAYMENT, count: 0, totalCents: 0, cards: [] }] }));
      expect(html).not.toContain("Hard gate");
    });

    it("does not tag Consulting Delivery", () => {
      const data = delivery();
      const pipeline = { id: "p8", key: "consulting-delivery", name: "Consulting Delivery", kind: "DELIVERY" as const };
      expect(render({ ...data, pipeline, pipelines: [pipeline] })).not.toContain("Hard gate");
    });
  });

  describe("the delivery board (Task 7)", () => {
    const AGREEMENT = stage("c1", "Agreement Signed", { key: "agreement-signed", position: 0, probability: 0, rottingDays: null });
    const PAYMENT = stage("c2", "Payment Confirmed", { key: "payment-confirmed", position: 1, probability: 0, rottingDays: null });
    const CREATIVE = stage("c4", "Creative and Approvals", { key: "creative-and-approvals", position: 3, probability: 0, rottingDays: null });
    const PRODUCTION = stage("c5", "Production", { key: "production", position: 4, probability: 0, rottingDays: null });
    const STAGES = [AGREEMENT, PAYMENT, CREATIVE, PRODUCTION];

    // Values and monthly values are set on purpose: a delivery card must never show them.
    const LUMOS: BoardCard = {
      ...CARD,
      id: "lumos-1",
      title: "Lumos Dental Studio Mailing 01",
      valueCents: 264_702,
      mrrCents: 50_000,
      stageId: "c1",
      stageEnteredAt: "2026-09-01T15:00:00.000Z",
      inHomeWeek: "2027-02-07",
      gateCleared: false,
      personName: null,
      organizationName: "Lumos Dental Studio",
    };
    const KINGS: BoardCard = {
      ...LUMOS,
      id: "kings-1",
      title: "Kings Mountain Jan 26 mailing",
      stageId: "c4",
      inHomeWeek: "2027-05-25",
      gateCleared: true,
      organizationName: "Kings Mountain Family Dental",
    };

    function delivery(cards: { agreement?: BoardCard[]; creative?: BoardCard[]; production?: BoardCard[] } = {}, key = "client-delivery") {
      const agreement = cards.agreement ?? [LUMOS];
      const creative = cards.creative ?? [KINGS];
      const production = cards.production ?? [];
      const pipeline = { id: "p9", key, name: key === "client-delivery" ? "Client Delivery" : "Consulting Delivery", kind: "DELIVERY" as const };
      return pageData({
        query: { pipeline: key, view: "board", scope: "everyone", status: "open", next: "any", stage: null, q: "", cursor: null },
        pipeline,
        pipelines: [pipeline],
        stages: STAGES,
        columns: [
          { stage: AGREEMENT, count: agreement.length, totalCents: 264_702, cards: agreement },
          { stage: PAYMENT, count: 0, totalCents: 0, cards: [] },
          { stage: CREATIVE, count: creative.length, totalCents: 264_702, cards: creative },
          { stage: PRODUCTION, count: production.length, totalCents: 0, cards: production },
        ],
        totals: { count: agreement.length + creative.length + production.length, valueCents: 529_404 },
      });
    }

    it("shows the practice, the deal and the In-Home Week date on the card", () => {
      const agreement = column(render(delivery()), "Agreement Signed");
      expect(agreement).toContain("Lumos Dental Studio");
      expect(agreement).toContain("Lumos Dental Studio Mailing 01");
      expect(agreement).toContain("In-home Feb 7, 2027");
      expect(column(render(delivery()), "Creative and Approvals")).toContain("In-home May 25, 2027");
    });

    it("says when a card has no In-Home Week, in muted words", () => {
      const html = render(delivery({ agreement: [{ ...LUMOS, inHomeWeek: null }] }));
      expect(column(html, "Agreement Signed")).toMatch(
        /class="[^"]*text-muted-foreground[^"]*"[^>]*>(?:<svg[^>]*>.*?<\/svg>)?<span[^>]*>No in-home date</,
      );
      // A set date reads in the normal text colour.
      expect(column(render(delivery()), "Agreement Signed")).not.toMatch(/text-muted-foreground[^"]*"[^>]*>(?:<svg[^>]*>.*?<\/svg>)?<span[^>]*>In-home/);
    });

    it("falls back to the deal's name when the card has no practice", () => {
      const html = render(delivery({ agreement: [{ ...LUMOS, organizationName: null }] }));
      expect(column(html, "Agreement Signed")).toContain("Lumos Dental Studio Mailing 01");
    });

    it("carries a status pill in words, and the owner's avatar", () => {
      const agreement = column(render(delivery()), "Agreement Signed");
      expect(agreement).toMatch(/>Open<\/span>/);
      expect(agreement).toContain('aria-label="Owner: Ben Example"');
      const won = column(render(delivery({ agreement: [{ ...LUMOS, status: "WON" }] })), "Agreement Signed");
      expect(won).toMatch(/>Won<\/span>/);
      const lost = column(render(delivery({ agreement: [{ ...LUMOS, status: "LOST" }] })), "Agreement Signed");
      expect(lost).toMatch(/>Lost<\/span>/);
    });

    it("flags the gate on a card before Production until both flags say Yes", () => {
      const html = render(delivery());
      expect(column(html, "Agreement Signed")).toContain("Gate: needs agreement + payment");
      // Kings Mountain has both flags set.
      expect(column(html, "Creative and Approvals")).not.toContain("Gate: needs agreement + payment");
      // Both Yes: no gate pill on Lumos either.
      const cleared = render(delivery({ agreement: [{ ...LUMOS, gateCleared: true }] }));
      expect(column(cleared, "Agreement Signed")).not.toContain("Gate: needs");
      // Not yet cleared before Production, in a later pre-Production stage: still flagged.
      const notCleared = render(delivery({ creative: [{ ...KINGS, gateCleared: false }] }));
      expect(column(notCleared, "Creative and Approvals")).toContain("Gate: needs agreement + payment");
    });

    it("never flags the gate at or past Production, or on Consulting Delivery", () => {
      const html = render(delivery({ production: [{ ...LUMOS, id: "late", stageId: "c5" }] }));
      expect(column(html, "Production")).not.toContain("Gate: needs");
      expect(render(delivery({}, "consulting-delivery"))).not.toContain("Gate: needs");
    });

    it("gives the gate pill an icon and amber words, never white on a green fill", () => {
      const html = render(delivery());
      const at = html.indexOf("Gate: needs agreement + payment</span>");
      expect(at).toBeGreaterThan(-1);
      const opening = html.slice(html.lastIndexOf("<span", html.lastIndexOf("<svg", at)), at);
      expect(opening).toMatch(/^<span[^>]*class="[^"]*bg-status-warning[^"]*text-status-warning-foreground/);
      expect(opening).toContain("<svg");
      expect(opening).not.toMatch(/text-white/);
    });

    it("shows the card's value top-right on the card, never a monthly value (F2: the mockup's $2,647.02)", () => {
      const agreement = column(render(delivery()), "Agreement Signed");
      expect(agreement).toMatch(/<span class="[^"]*">Lumos Dental Studio<\/span><span class="[^"]*shrink-0[^"]*tabular-nums[^"]*">\$2,647\.02<\/span>/);
      expect(agreement).toContain('aria-label="Lumos Dental Studio, Lumos Dental Studio Mailing 01, $2,647.02, In-home Feb 7, 2027,');
      expect(agreement).not.toContain("/mo");
    });

    it("shows no value on a card worth $0", () => {
      const agreement = column(render(delivery({ agreement: [{ ...LUMOS, valueCents: 0 }] })), "Agreement Signed");
      expect(agreement).not.toContain("$");
    });

    it("keeps column headers and the toolbar summary count-only: money only on the cards", () => {
      const html = render(delivery());
      const toolbar = html.slice(0, html.indexOf('aria-label="Agreement Signed,'));
      expect(toolbar).not.toContain("$");
      for (const name of ["Agreement Signed", "Payment Confirmed", "Creative and Approvals", "Production"]) {
        const header = /<header[\s\S]*?<\/header>/.exec(column(html, name))![0];
        expect(header, name).not.toContain("$");
      }
      expect(html).not.toContain("/mo");
    });

    it("shows each column's card count only", () => {
      const html = render(delivery());
      expect(column(html, "Agreement Signed")).toMatch(/<p class="[^"]*">1 card<\/p>/);
      expect(column(html, "Payment Confirmed")).toMatch(/<p class="[^"]*">0 cards<\/p>/);
    });

    it("drops the win-chance tooltip and underline from delivery column headers (all stages are 0%)", () => {
      const html = render(delivery());
      expect(html).not.toContain("Win chance");
      expect(column(html, "Agreement Signed")).not.toMatch(/<span aria-hidden="true"[^>]*bg-primary[^>]*style="width:/);
      // Sales keeps both.
      const sales = render(pageData());
      expect(sales).toContain('title="Win chance 30%"');
      expect(column(sales, "Demo Complete")).toMatch(/<span aria-hidden="true"[^>]*bg-primary[^>]*style="width:30%"/);
    });

    it("shows no days-in-stage or idle pill on a delivery card", () => {
      const html = render(delivery());
      expect(html).not.toContain("in this stage");
      expect(html).not.toContain("idle too long");
    });

    it("keeps the phone column snap and coarse-pointer sizes", () => {
      const html = render(delivery());
      expect(column(html, "Agreement Signed")).toBeTruthy();
      expect(html).toContain("max-sm:snap-center");
      expect(html).toContain("pointer-coarse:");
    });

    describe("calls them cards, not deals (matching the column summaries)", () => {
      const query = (extra: Record<string, unknown> = {}) => ({
        pipeline: "client-delivery",
        view: "board" as const,
        scope: "everyone" as const,
        status: "open" as const,
        next: "any" as const,
        stage: null,
        q: "",
        cursor: null,
        ...extra,
      });

      it("says cards in an empty later column, and where new cards start", () => {
        const html = render(delivery({ agreement: [LUMOS] }));
        const payment = column(html, "Payment Confirmed");
        expect(payment).toContain("No cards in Payment Confirmed yet.");
        expect(payment).toContain("New cards start in Agreement Signed. Move them here when they reach this stage.");
        expect(payment).not.toMatch(/deal/i);
      });

      it("says cards in an empty first column", () => {
        const first = column(render(delivery({ agreement: [], creative: [KINGS] })), "Agreement Signed");
        expect(first).toContain("No cards in Agreement Signed yet.");
        expect(first).toContain("New cards start here.");
        expect(first).not.toMatch(/No deals|New deals/);
      });

      it("says cards when the board is just mine or filtered", () => {
        const mine = render({ ...delivery(), query: query({ scope: "mine" }) });
        expect(column(mine, "Payment Confirmed")).toContain("No cards of yours in Payment Confirmed yet.");
        const filteredHtml = render({ ...delivery(), query: query({ q: "zzz" }) });
        expect(column(filteredHtml, "Payment Confirmed")).toContain("No matching cards in Payment Confirmed.");
      });

      it("says cards on the empty pipeline, the filter bar, the column labels and the phone hint", () => {
        const emptyBoard = {
          ...delivery({ agreement: [], creative: [], production: [] }),
          totals: { count: 0, valueCents: 0 },
        };
        const html = render(emptyBoard);
        expect(html).toContain("No cards in Client Delivery yet.");
        expect(html).toContain("Add a card by hand to get started.");
        expect(html).toContain("Press and hold a card to move it.");
        expect(html).not.toMatch(/No deals|Add a deal|hold a deal/);
        expect(render({ ...emptyBoard, query: query({ q: "zzz" }) })).toContain("No cards match these filters.");
        const full = render(delivery());
        expect(full).toContain('aria-label="Agreement Signed, 1 card"');
        expect(full).toContain('aria-label="Payment Confirmed, 0 cards"');
      });

      it("heads the list's first column Card", () => {
        const html = render({
          ...delivery(),
          query: query({ view: "list" }),
          columns: null,
          list: { rows: [{ ...LUMOS, stageName: "Agreement Signed" }], nextCursor: null },
        });
        expect(html).toContain(">Card</th>");
        expect(html).not.toContain(">Deal</th>");
      });

      it("leaves Sales and Consulting wording as it was", () => {
        const html = render(pageData());
        expect(html).toContain("No deals in Proposal Sent yet.");
        expect(html).toContain('aria-label="Demo Complete, 51 deals"');
        expect(html).toContain("Press and hold a deal to move it.");
        const consulting = { id: "p7", key: "consulting", name: "Consulting", kind: "CONSULTING" as const };
        const consultingHtml = render(pageData({ pipeline: consulting, pipelines: [consulting] }));
        expect(consultingHtml).toContain("No deals in Proposal Sent yet.");
        expect(consultingHtml).not.toMatch(/No cards/);
      });
    });

    it("lists delivery cards with an In-home column instead of Value", () => {
      const html = render({
        ...delivery(),
        query: { pipeline: "client-delivery", view: "list", scope: "everyone", status: "open", next: "any", stage: null, q: "", cursor: null },
        columns: null,
        list: { rows: [{ ...LUMOS, stageName: "Agreement Signed" }], nextCursor: null },
      });
      expect(html).not.toContain(">Value</th>");
      expect(html).toContain(">In-home</th>");
      expect(html).toContain("Feb 7, 2027");
      expect(html).not.toContain("$");
      expect(html).not.toContain("/mo");
    });
  });

  it("renders the list view with its columns, stacked-card labels and Show more", () => {
    const html = render(
      pageData({
        query: { pipeline: "direct-mail", view: "list", scope: "everyone", status: "open", next: "any", stage: null, q: "", cursor: null },
        columns: null,
        list: { rows: [{ ...CARD, stageName: "Demo Complete" }], nextCursor: "d1" },
      }),
    );
    for (const heading of ["Deal", "Person", "Stage", "Value", "Next activity", "Owner"]) {
      expect(html).toContain(`>${heading}</th>`);
    }
    for (const label of ["Person:", "Stage:", "Value:", "Next:", "Owner:"]) expect(html).toContain(label);
    expect(html).toContain("Ben E.");
    expect(html).toContain('href="/sales/deals?pipeline=direct-mail&amp;deal=d1"');
    expect(html).toContain("Show more");
  });
});

describe("the list's rows on their hover fill (K3, spec 7.11)", () => {
  // Pointing at a row tints it with the muted grey over the card. At 60% the
  // row's grey text (the stage, "None") was 4.49:1 in light, under 4.5:1.
  it.each(["light", "dark"] as const)("keep a row's grey text at AA while it is pointed at in %s mode", (theme) => {
    const html = render(
      pageData({
        query: { pipeline: "direct-mail", view: "list", scope: "everyone", status: "open", next: "any", stage: null, q: "", cursor: null },
        columns: null,
        list: { rows: [{ ...CARD, stageName: "Demo Complete" }], nextCursor: null },
      }),
    );
    const rows = [...html.matchAll(/<tr[^>]*class="([^"]*)"[^>]*>([\s\S]*?)<\/tr>/g)].filter((match) => match[1].includes("hover:"));
    expect(rows).toHaveLength(1);
    for (const [, classes, cells] of rows) {
      expect(cells).toContain("text-muted-foreground");
      const fill = shownPaint(classes.split(/\s+/), "bg", theme, ["hover"]);
      const pointedAt = over(fill.colour, fill.alpha, token("card", theme));
      expect(contrast(utilityColour("text-muted-foreground", theme)!, pointedAt)).toBeGreaterThanOrEqual(4.5);
    }
  });
});
