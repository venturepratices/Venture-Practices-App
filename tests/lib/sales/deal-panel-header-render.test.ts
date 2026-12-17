import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import type { BoardStage } from "@/lib/sales/board";
import type { DealPanelData } from "@/lib/sales/deal-panel";

import { contrast, shown, utilityColour } from "./theme-colours";

// A server render of the deal panel's header (deal-panel-header.tsx) with
// canned data. Node has no browser, so this cannot tap a stage; it proves the
// caption under the stage bar and the stage bar's markup on every screen size.

// The header's Hot 100 button reads the router; Node has no app router mounted.
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => "/sales/deals",
  useSearchParams: () => new URLSearchParams(),
}));

const { DealPanelHeader } = await import("@/components/sales/deal-panel-header");
const { Sheet } = await import("@/components/ui/sheet");

const NOW = new Date("2026-11-05T15:00:00.000Z");

function stage(id: string, name: string, position: number, probability: number, extra: Partial<BoardStage> = {}): BoardStage {
  return {
    id,
    key: id,
    name,
    position,
    probability,
    isWon: false,
    isLost: false,
    requiresValue: false,
    isNoShow: false,
    rottingDays: 14,
    ...extra,
  };
}

const STAGES = [
  stage("s1", "New Opt-In", 0, 10),
  stage("s2", "Appointment Scheduled", 1, 20),
  stage("s3", "Demo Complete", 2, 30),
  stage("s4", "Proposal Sent", 3, 60, { requiresValue: true }),
  stage("s5", "Contract Signed", 4, 100, { isWon: true, rottingDays: null }),
];

const MEMBERS = [
  { id: "u1", name: "Ben S." },
  { id: "u2", name: "Dana Q." },
];

function panel(deal: Partial<DealPanelData["deal"]> = {}): DealPanelData {
  return {
    deal: {
      id: "d1",
      title: "Bright Smile Dental",
      status: "OPEN",
      valueCents: 1_440_000,
      mrrCents: 120_000,
      stageId: "s3",
      stageEnteredAt: "2026-11-04T15:00:00.000Z",
      lostReason: null,
      lostComment: null,
      source: null,
      owner: MEMBERS[0],
      organization: { id: "o1", name: "Bright Smile Dental", phone: null, address: null, zip: null },
      person: { id: "pe1", name: "Sarah K.", email: null, phone: null, canEdit: true },
      expectedCloseDate: null,
      ...deal,
    },
    pipeline: { id: "p1", key: "direct-mail", name: "Direct Mail", kind: "SALES" },
    stages: STAGES,
    openActivities: [],
    fields: [],
    members: MEMBERS,
    canEdit: true,
    territoryHold: null,
    files: [],
    links: [],
    notes: [],
  };
}

/** The header's close button belongs to the panel's Sheet, so it renders inside one. */
function render(data: DealPanelData): string {
  const moves = { move: vi.fn(), setStatus: vi.fn(), editValue: vi.fn() };
  return renderToString(
    createElement(Sheet, null, createElement(DealPanelHeader, { data, now: NOW, moves, titleId: "t", onChanged: vi.fn() })),
  ).replaceAll("<!-- -->", "");
}

describe("deal panel header: the caption under the stage bar", () => {
  it("gives an open deal its stage, days in it and win chance", () => {
    expect(render(panel())).toContain(">Demo Complete · 1 day in this stage · 30% win chance</p>");
  });

  it("gives a lost deal its status, never the stage's win chance (C3)", () => {
    const html = render(panel({ status: "LOST", stageId: "s5", lostReason: "Price" }));
    expect(html).toContain(">Lost · Contract Signed</p>");
    expect(html).not.toContain("win chance");
    expect(html).not.toContain("in this stage");
  });

  it("gives a won deal its status", () => {
    expect(render(panel({ status: "WON", stageId: "s5" }))).toContain(">Won · Contract Signed</p>");
  });
});

/** The stage bar's own classes, and each chevron's classes with its visible name's classes. */
function stageBar(html: string) {
  const bar = /<div role="group" aria-label="Stage"[^>]*class="([^"]*)"[^>]*>([\s\S]*?)<\/div>/.exec(html);
  expect(bar).not.toBeNull();
  const chevrons = [...bar![2].matchAll(/<button[^>]*class="([^"]*)"[^>]*><span class="([^"]*)">([^<]*)<\/span><\/button>/g)].map(
    (match) => ({ button: match[1].split(/\s+/), label: match[2].split(/\s+/), name: match[3] }),
  );
  return { classes: bar![1].split(/\s+/), chevrons };
}

describe("deal panel header: the stage bar on phones (C4)", () => {
  it("shows every stage's name at every screen size, never as screen-reader-only text", () => {
    // At 375px the chevrons used to be bare colours: tapping a stage to move the deal was blind.
    const { chevrons } = stageBar(render(panel()));
    expect(chevrons.map((chevron) => chevron.name)).toEqual(STAGES.map((s) => s.name));
    for (const { label, name } of chevrons) {
      expect(label.filter((className) => className.includes("sr-only")), name).toEqual([]);
    }
  });

  // Since #39 the bar is the readable one on every screen (C4, M11): whole names
  // at 12px, scrolling sideways inside itself. The panel is narrower than the
  // viewport everywhere, so no breakpoint or pointer variant switches it off.

  it("scrolls sideways inside itself on every screen", () => {
    const { classes } = stageBar(render(panel()));
    // Its own scroller (and a positioned one): the page itself never scrolls sideways.
    expect(classes).toEqual(expect.arrayContaining(["relative", "overflow-x-auto", "overscroll-x-contain"]));
  });

  it("gives each chevron its whole name at 12px on every screen", () => {
    for (const { button, name } of stageBar(render(panel())).chevrons) {
      // A chevron that grows but never shrinks keeps its whole name, and a short pipeline still fills the bar.
      expect(button, name).toEqual(expect.arrayContaining(["flex-[1_0_auto]", "min-w-20", "px-3.5", "text-xs"]));
    }
  });

  it("never switches back to the squeezed bar by screen size or pointer", () => {
    const { classes, chevrons } = stageBar(render(panel()));
    const sized = /^(?:max-md|md|pointer-coarse|pointer-fine):(?:overflow|overscroll|flex|min-w|px|text)/;
    expect(classes.filter((className) => sized.test(className))).toEqual([]);
    for (const { button, name } of chevrons) {
      expect(button.filter((className) => sized.test(className)), name).toEqual([]);
      expect(button, name).not.toEqual(expect.arrayContaining(["text-[10.5px]"]));
    }
  });
});

// --- Colours (spec 7.11: every stage name needs 4.5:1, in light and in dark) ---
//
// Each chevron's text and background are resolved from its rendered classes
// (theme-colours.ts: the app's tokens, `dark:` classes winning in dark).
// 10.5px and 12px semibold are not large text, so 4.5:1 applies.

describe("deal panel header: stage names pass AA in light and dark (spec 7.11)", () => {
  // The deal sits in Demo Complete: New Opt-In and Appointment Scheduled are passed, Proposal Sent not reached yet.
  const { chevrons } = stageBar(render(panel()));
  const CHEVRONS = { passed: chevrons[0], current: chevrons[2], "not reached": chevrons[3] };

  it.each(
    (["passed", "current", "not reached"] as const).flatMap((state) => (["light", "dark"] as const).map((theme) => [state, theme] as const)),
  )("a %s stage's name in %s mode", (state, theme) => {
    const { button } = CHEVRONS[state];
    expect(contrast(shown(button, "text", theme), shown(button, "bg", theme))).toBeGreaterThanOrEqual(4.5);
  });

  it("gives a stage not reached yet the shared grey tone (K3)", async () => {
    const { MUTED_TONE } = await import("@/components/sales/sales-pills");
    expect(CHEVRONS["not reached"].button).toEqual(expect.arrayContaining(String(MUTED_TONE ?? "").split(/\s+/)));
  });

  it("measures the colours that fail (the muted grey on the muted fill in light mode is 4.32:1)", () => {
    const muted = utilityColour("bg-muted", "light")!;
    expect(contrast(utilityColour("text-muted-foreground", "light")!, muted)).toBeCloseTo(4.32, 2);
    expect(contrast([1, 1, 1], utilityColour("bg-green-600", "light")!)).toBeLessThan(4.5);
    expect(contrast(utilityColour("text-muted-foreground", "dark")!, utilityColour("bg-muted", "dark")!)).toBeCloseTo(5.49, 2);
  });
});

/** The value button's classes and those of the monthly value in it (" · $1,200/mo"). */
function valueButton(html: string) {
  const button = /<button[^>]*title="Edit value"[^>]*class="([^"]*)"[^>]*>[\s\S]*?<span class="([^"]*)"> · [^<]*\/mo<\/span><\/button>/.exec(html);
  expect(button).not.toBeNull();
  return { button: button![1].split(/\s+/), monthly: button![2].split(/\s+/) };
}

describe("deal panel header: the monthly value on the value's hover fill (K3, spec 7.11)", () => {
  // Pointing at the value fills it with the muted grey, where the muted grey
  // text is 4.32:1 in light. The monthly value is 13px: 4.5:1 applies.
  const POINTED_AT = ["hover", "enabled", "group-hover/value", "group-enabled/value"];

  it.each(["light", "dark"] as const)("passes AA while the value is pointed at in %s mode", (theme) => {
    const { button, monthly } = valueButton(render(panel()));
    expect(contrast(shown(monthly, "text", theme, POINTED_AT), shown(button, "bg", theme, POINTED_AT))).toBeGreaterThanOrEqual(4.5);
  });

  it("keeps the muted grey while the value is not pointed at", () => {
    expect(valueButton(render(panel())).monthly).toContain("text-muted-foreground");
  });
});

// --- Delivery cards (Task 7): breadcrumb, no money, practice address and ZIP ---

const DELIVERY_STAGES = [
  stage("c1", "Agreement Signed", 0, 0, { key: "agreement-signed", rottingDays: null }),
  stage("c2", "Payment Confirmed", 1, 0, { key: "payment-confirmed", rottingDays: null }),
  stage("c5", "Production", 4, 0, { key: "production", rottingDays: null }),
];

function deliveryPanel(deal: Partial<DealPanelData["deal"]> = {}): DealPanelData {
  const data = panel({
    title: "Lumos Dental Studio Mailing 01",
    stageId: "c1",
    valueCents: 264_702,
    mrrCents: 50_000,
    expectedCloseDate: "2027-01-15",
    person: null,
    organization: { id: "o9", name: "Lumos Dental Studio", phone: null, address: "100 Test Lane, Charlotte NC", zip: "28270" },
    ...deal,
  });
  return {
    ...data,
    pipeline: { id: "p9", key: "client-delivery", name: "Client Delivery", kind: "DELIVERY" },
    stages: DELIVERY_STAGES,
    fields: [{ key: "in-home-week", label: "In-Home Week", fieldType: "DATE", options: [], value: "2027-02-07" }],
  };
}

describe("deal panel header: a delivery card (Task 7)", () => {
  it("opens with a Pipeline › Stage breadcrumb", () => {
    expect(render(deliveryPanel())).toContain("Client Delivery › Agreement Signed");
  });

  it("shows the editable value, never a monthly value (F2)", () => {
    const html = render(deliveryPanel());
    expect(html).toMatch(/<button[^>]*title="Edit value"[^>]*aria-label="\$2,647\.02, edit value"[^>]*><span class="[^"]*">\$2,647\.02<\/span><\/button>/);
    expect(html).not.toContain("/mo");
    expect(html).not.toContain("$500");
  });

  it("keeps the value button read-only for someone who cannot edit the card", () => {
    expect(render({ ...deliveryPanel(), canEdit: false })).toMatch(/<button[^>]*title="Edit value"[^>]*disabled=""/);
  });

  it("keeps Won and Lost, and the stage bar", () => {
    const html = render(deliveryPanel());
    expect(html).toMatch(/>Won<\/button>/);
    expect(html).toMatch(/>Lost<\/button>/);
    expect(stageBar(html).chevrons.map((chevron) => chevron.name)).toEqual(DELIVERY_STAGES.map((s) => s.name));
  });

  it("keeps Reopen on a closed delivery card", () => {
    expect(render(deliveryPanel({ status: "WON" }))).toMatch(/>Reopen<\/button>/);
  });

  it("leaves a Sales deal's header as it was: value button, arrow, no breadcrumb text", () => {
    const html = render(panel());
    expect(html).toContain('title="Edit value"');
    expect(html).toContain("$1,200/mo");
    expect(html).not.toContain("Direct Mail › ");
  });
});

describe("deal details: a delivery card (Task 7)", () => {
  async function details(data: DealPanelData) {
    const { DealDetails } = await import("@/components/sales/deal-details");
    return renderToString(createElement(DealDetails, { data, onSaved: vi.fn(), onEditValue: vi.fn() })).replaceAll("<!-- -->", "");
  }

  it("shows the practice's address and ZIP read-only, above the delivery fields", async () => {
    const html = await details(deliveryPanel());
    expect(html).toContain(">Address</dt>");
    expect(html).toContain("100 Test Lane, Charlotte NC");
    expect(html).toContain(">ZIP</dt>");
    expect(html).toContain("28270");
    expect(html.indexOf("28270")).toBeLessThan(html.indexOf("In-Home Week"));
  });

  it("says Not set when the practice has no address or ZIP", async () => {
    const html = await details(deliveryPanel({ organization: { id: "o9", name: "Lumos Dental Studio", phone: null, address: null, zip: null } }));
    expect(html).toContain(">Address</dt>");
    expect(html).toContain("Not set");
  });

  it("hides Monthly value and Expected close", async () => {
    const html = await details(deliveryPanel());
    expect(html).not.toContain("Monthly value");
    expect(html).not.toContain("Expected close");
    expect(html).not.toContain("$");
  });

  it("leaves a Sales deal's details as they were", async () => {
    const html = await details(panel());
    expect(html).toContain("Monthly value");
    expect(html).toContain("Expected close");
    expect(html).not.toContain(">Address</dt>");
  });
});

// --- Final fix wave: F1 (handoff button on won deals) and F4 (no cross-family moves from a delivery card) ---

describe("deal panel header: Create delivery card (F1)", () => {
  it.each(["OPEN", "WON"] as const)("shows it on a %s Sales deal", (status) => {
    expect(render(panel({ status, stageId: status === "WON" ? "s5" : "s3" }))).toMatch(/>Create delivery card<\/button>/);
  });

  it("hides it on a lost Sales deal", () => {
    expect(render(panel({ status: "LOST", stageId: "s3", lostReason: "Price" }))).not.toContain("Create delivery card");
  });

  it("keeps it disabled for someone who cannot edit the deal", () => {
    const html = render({ ...panel({ status: "WON", stageId: "s5" }), canEdit: false });
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Create delivery card<\/button>/);
  });

  it("hides it on a Consulting deal and on a delivery card", () => {
    const consulting = { ...panel(), pipeline: { id: "p2", key: "consulting", name: "Consulting", kind: "CONSULTING" as const } };
    expect(render(consulting)).not.toContain("Create delivery card");
    expect(render(deliveryPanel())).not.toContain("Create delivery card");
  });
});

describe("deal panel header: Move pipeline and Hot 100 (F4)", () => {
  it("shows both on an open Sales deal", () => {
    const html = render(panel());
    expect(html).toMatch(/>Move pipeline<\/button>/);
    expect(html).toContain("Hot 100");
  });

  it("hides both on an open delivery card", () => {
    const html = render(deliveryPanel());
    expect(html).not.toContain("Move pipeline");
    expect(html).not.toContain("Hot 100");
  });
});
