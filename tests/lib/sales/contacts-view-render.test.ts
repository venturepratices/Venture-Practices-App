import { createElement, type ReactNode } from "react";
import { renderToString } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import type { ContactsPageData, OrganizationRow, PersonRow } from "@/lib/sales/contacts-page";

// A server render of the Contacts page with canned data (Mockup v2 `viewContacts`,
// `#s=contacts`, `#s=contacts-orgs`, `#s=contacts-search-empty`,
// `#s=contacts-empty`). Node has no browser, so this cannot click anything;
// it proves the header, tabs, table and empty states render without throwing
// and carry the words, labels, links and classes the plan asks for. Dialogs
// are portals, which a server render leaves out, so they render in place here.

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => "/sales/contacts",
  useSearchParams: () => new URLSearchParams(""),
}));

type Slot = { className?: string; children?: ReactNode; role?: string };

vi.mock("@/components/ui/dialog", async () => {
  const { createElement: h, Fragment: F } = await import("react");
  const part =
    (slot: string) =>
    ({ className, children, role }: Slot) =>
      h("div", { "data-slot": slot, className, role }, children);
  return {
    Dialog: ({ open, children }: { open: boolean; children?: ReactNode }) => (open ? h(F, null, children) : null),
    DialogContent: part("dialog-content"),
    DialogHeader: part("dialog-header"),
    DialogTitle: part("dialog-title"),
    DialogDescription: part("dialog-description"),
    DialogFooter: part("dialog-footer"),
  };
});

const { ContactsView } = await import("@/components/sales/contacts-view");

const clean = (html: string) => html.replaceAll("<!-- -->", "");

const SARAH: PersonRow = {
  kind: "person",
  id: "p1",
  name: "Sarah K.",
  organizationName: "Oak Creek Dental",
  organizationArchived: false,
  openDeals: 2,
  ownerId: "u1",
};

const LAURA: PersonRow = {
  kind: "person",
  id: "p2",
  name: "Laura B.",
  organizationName: null,
  organizationArchived: false,
  openDeals: 0,
  ownerId: "u1",
};

const OAK: OrganizationRow = {
  kind: "organization",
  id: "o1",
  name: "Oak Creek Dental",
  contactName: "Sarah K.",
  openDeals: 2,
  ownerId: "u1",
};

const CREST: OrganizationRow = {
  kind: "organization",
  id: "o2",
  name: "Crestview Dental",
  contactName: null,
  openDeals: 0,
  ownerId: "u2",
};

const MEMBERS = [
  { id: "u1", name: "Ben Example" },
  { id: "u2", name: "Robert Example" },
];

function peopleData(extra: Partial<ContactsPageData> = {}): ContactsPageData {
  return {
    query: { tab: "people", scope: "everyone", q: "", cursor: null },
    rows: [SARAH, LAURA],
    nextCursor: null,
    members: MEMBERS,
    canSeeEveryone: true,
    ...extra,
  };
}

function orgData(extra: Partial<ContactsPageData> = {}): ContactsPageData {
  return {
    query: { tab: "organizations", scope: "everyone", q: "", cursor: null },
    rows: [OAK, CREST],
    nextCursor: null,
    members: MEMBERS,
    canSeeEveryone: true,
    ...extra,
  };
}

const ADMIN = { userId: "u1", isAdmin: true };
const REP_OWN = { userId: "u1", isAdmin: false };

function render(data: ContactsPageData, viewer = ADMIN, openNew: "person" | "organization" | null = null): string {
  return clean(renderToString(createElement(ContactsView, { data, viewer, openNew })));
}

describe("Contacts People tab (server render)", () => {
  it("shows the header, tabs with ARIA roles, the search and the People head cells", () => {
    const html = render(peopleData());
    expect(html).toContain(">Contacts</h1>");
    expect(html).toContain("People and the practices they work at.");
    expect(html).toMatch(/<button[^>]*aria-label="Add person"[^>]*>[\s\S]*?Person<\/button>/);

    // Tablist with two tabs, correct roving tabindex and aria-selected.
    expect(html).toMatch(/role="tablist"[^>]*aria-label="Contacts"/);
    const people = /<button[^>]*role="tab"[^>]*>[\s\S]*?People<\/button>/.exec(html);
    const orgs = /<button[^>]*role="tab"[^>]*>[\s\S]*?Organizations<\/button>/.exec(html);
    expect(people).not.toBeNull();
    expect(orgs).not.toBeNull();
    expect(people![0]).toContain('aria-selected="true"');
    expect(people![0]).toMatch(/tabindex="0"|tabIndex="0"/);
    expect(orgs![0]).toContain('aria-selected="false"');
    expect(orgs![0]).toMatch(/tabindex="-1"|tabIndex="-1"/);

    // Each tab's aria-controls matches the tabpanel's id.
    const peopleControls = /aria-controls="([^"]+)"[^>]*>[\s\S]*?People/.exec(html);
    expect(peopleControls).not.toBeNull();
    const panelId = peopleControls![1];
    expect(html).toContain(`id="${panelId}"`);
    expect(html).toMatch(new RegExp(`<[^>]*id="${panelId}"[^>]*role="tabpanel"[^>]*aria-labelledby="[^"]+"`));

    expect(html).toContain('aria-label="Search people by name"');
    expect(html).toContain('placeholder="Search people"');
    for (const head of ["Name", "Organization", "Open deals", "Owner"]) {
      expect(html, head).toMatch(new RegExp(`<th[^>]*>${head}</th>`));
    }
    // sr-only Owner avatar head cell.
    expect(html).toMatch(/<th[^>]*>\s*<span class="sr-only">Owner<\/span>\s*<\/th>/);
    expect(html).toContain(">Everyone</button>");
    expect(html).toContain(">Just me</button>");
  });

  it("draws each person's row with its organization or None, open deals, owner, and the panel link", () => {
    const html = render(peopleData());
    // Sarah has an organization name.
    expect(html).toContain(">Sarah K.</a>");
    expect(html).toContain(">Oak Creek Dental<");
    // Laura has no organization: "None".
    expect(html).toContain(">None<");
    // Link opens the person panel.
    expect(html).toMatch(/<a[^>]*href="\/sales\/contacts\?person=p1"[^>]*data-person-id="p1"|<a[^>]*data-person-id="p1"[^>]*href="\/sales\/contacts\?person=p1"/);
    // Owner initials.
    expect(html).toContain(">Ben E.</span>");
    for (const label of ["Organization:", "Open deals:", "Owner:"]) expect(html, label).toContain(`${label} </span>`);
  });

  it("tags the organization name with Archived when that organization is archived, and only then", () => {
    const html = render(peopleData({ rows: [{ ...SARAH, organizationArchived: true }, LAURA] }));
    // The tag (a neutral pill; the page's own "Archived" scope button is not one) sits right after
    // the name, inside the same cell, as plain words a screen reader reads too, set off by a space.
    const tag = /<span[^>]*bg-status-neutral[^>]*>Archived<\/span>/g;
    expect(html).toMatch(new RegExp(`<span>Oak Creek Dental ${tag.source}</span>`));
    expect(html.match(tag)).toHaveLength(1);
    // Read or copied as text, the name and the tag are two words, never "Oak Creek DentalArchived".
    expect(html.replace(/<[^>]*>/g, "")).toContain("Oak Creek Dental Archived");
    // The name stays readable text, not a link.
    expect(html).not.toMatch(/<a[^>]*>Oak Creek Dental/);

    const live = render(peopleData());
    expect(live).toContain(">Oak Creek Dental<");
    expect(live.match(tag)).toBeNull();
  });

  it("offers Show more when there are more people", () => {
    expect(render(peopleData({ nextCursor: "p2" }))).toContain(">Show more</button>");
    expect(render(peopleData())).not.toContain("Show more");
  });
});

describe("Contacts Organizations tab (server render)", () => {
  it("shows the Organizations head cells and the + Organization button", () => {
    const html = render(orgData());
    expect(html).toMatch(/<button[^>]*aria-label="Add organization"[^>]*>[\s\S]*?Organization<\/button>/);
    expect(html).toContain('aria-label="Search organizations by name"');
    expect(html).toContain('placeholder="Search organizations"');
    for (const head of ["Organization", "Contact", "Open deals", "Owner"]) {
      expect(html, head).toMatch(new RegExp(`<th[^>]*>${head}</th>`));
    }
    expect(html).toContain(">Oak Creek Dental</a>");
    // Crestview has no visible person: "None".
    expect(html).toContain(">None<");
    // The row link opens its organization panel and carries the data-organization-id.
    expect(html).toMatch(/<a[^>]*href="\/sales\/contacts\?tab=organizations&amp;organization=o1"[^>]*data-organization-id="o1"|<a[^>]*data-organization-id="o1"[^>]*href="\/sales\/contacts\?tab=organizations&amp;organization=o1"/);
    for (const label of ["Contact:", "Open deals:", "Owner:"]) expect(html, label).toContain(`${label} </span>`);
  });
});

describe("Contacts, see-own rep (server render)", () => {
  it("has no Everyone / Just me switch", () => {
    const html = render(peopleData({ canSeeEveryone: false, rows: [SARAH] }), REP_OWN);
    expect(html).not.toContain(">Everyone</button>");
    expect(html).not.toContain(">Just me</button>");
  });

  it("shows the empty block when there are no rows and no search, with no search box", () => {
    const html = render(peopleData({ canSeeEveryone: false, rows: [] }), REP_OWN);
    expect(html).toContain("No people yet.");
    expect(html).toContain("People are added with each deal and lead, or here by hand.");
    expect(html).toMatch(/<a[^>]*href="\/sales\/contacts\?new=person"[^>]*>[\s\S]*?Person<\/a>/);
    expect(html).not.toContain('placeholder="Search people"');
  });

  it("shows the one-line search strip when a search found nothing", () => {
    const html = render(
      peopleData({ canSeeEveryone: false, rows: [], query: { tab: "people", scope: "everyone", q: "oak", cursor: null } }),
      REP_OWN,
    );
    expect(html).toMatch(/role="status"[^>]*>[\s\S]*?No people match &quot;oak&quot;\.[\s\S]*?Clear search/);
    expect(html).toMatch(/<a[^>]*href="\/sales\/contacts"[^>]*>Clear search<\/a>/);
    expect(html).toContain('aria-label="Search people by name"');
  });

  it("never shows an email or phone number anywhere on the page", () => {
    // The fixture rows carry no email or phone; the page must not read or fabricate one.
    const html = render(peopleData({ canSeeEveryone: false, rows: [SARAH, LAURA] }), REP_OWN);
    expect(html).not.toContain("mailto:");
    expect(html).not.toContain("tel:");
  });
});

// The Archived scope (`?scope=archived`): the scope switch's third choice, the
// note, the archived table and its own empty state, for every kind of viewer.

const ARCHIVED_SARAH: PersonRow = {
  ...SARAH,
  archivedAt: "2026-12-03T15:00:00.000Z",
  archivedById: "u2",
};

const ARCHIVED_OAK: OrganizationRow = {
  ...OAK,
  peopleCount: 2,
  archivedAt: "2026-12-03T15:00:00.000Z",
  archivedById: "u2",
};

function archivedData(extra: Partial<ContactsPageData> = {}, tab: "people" | "organizations" = "people"): ContactsPageData {
  return {
    ...peopleData(),
    query: { tab, scope: "archived", q: "", cursor: null },
    rows: tab === "people" ? [ARCHIVED_SARAH] : [ARCHIVED_OAK],
    ...extra,
  };
}

/** The scope switch as label -> aria-pressed, read from the group's own buttons. */
function scopeChoices(html: string): Record<string, string> {
  const group = /aria-label="Contacts shown"[\s\S]*?<\/div>/.exec(html)?.[0] ?? "";
  return Object.fromEntries(
    [...group.matchAll(/<button[^>]*aria-pressed="(true|false)"[^>]*>([\s\S]*?)<\/button>/g)].map((match) => [
      match[2].replace(/<[^>]*>/g, ""),
      match[1],
    ]),
  );
}

describe("Contacts scope switch with Archived (server render)", () => {
  it("gives someone who can see everyone Everyone, Just me and Archived (with the Archive icon)", () => {
    const html = render(peopleData());
    expect(scopeChoices(html)).toEqual({ Everyone: "true", "Just me": "false", Archived: "false" });
    expect(/<button[^>]*>(?:(?!<\/button>)[\s\S])*lucide-archive(?:(?!<\/button>)[\s\S])*Archived<\/button>/.exec(html)).not.toBeNull();
  });

  it("presses the choice the URL names, including Archived", () => {
    expect(scopeChoices(render(archivedData()))).toEqual({ Everyone: "false", "Just me": "false", Archived: "true" });
    const mine = peopleData({ query: { tab: "people", scope: "mine", q: "", cursor: null } });
    expect(scopeChoices(render(mine))).toEqual({ Everyone: "false", "Just me": "true", Archived: "false" });
  });

  it("gives someone who cannot see everyone a two-choice Active and Archived switch", () => {
    const html = render(peopleData({ canSeeEveryone: false, rows: [SARAH] }), REP_OWN);
    expect(scopeChoices(html)).toEqual({ Active: "true", Archived: "false" });
    expect(html).not.toContain(">Everyone</button>");
    expect(html).not.toContain(">Just me</button>");
  });

  it("presses Archived for them when the URL asks for it, and Active for any other scope", () => {
    expect(scopeChoices(render(archivedData({ canSeeEveryone: false }), REP_OWN))).toEqual({ Active: "false", Archived: "true" });
    const mine = peopleData({ canSeeEveryone: false, query: { tab: "people", scope: "mine", q: "", cursor: null } });
    expect(scopeChoices(render(mine, REP_OWN))).toEqual({ Active: "true", Archived: "false" });
  });

  it("still offers Active and Archived to someone whose active list is empty, so Archived stays reachable", () => {
    const html = render(peopleData({ canSeeEveryone: false, rows: [] }), REP_OWN);
    expect(scopeChoices(html)).toEqual({ Active: "true", Archived: "false" });
    expect(html).not.toContain('placeholder="Search people"');
    expect(html).toContain("No people yet.");
  });
});

describe("Contacts Archived scope (server render)", () => {
  beforeAll(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-09T15:00:00.000Z"));
  });
  afterAll(() => vi.useRealTimers());

  it("shows the note and the archived People table instead of the live one", () => {
    const html = render(archivedData());
    expect(html).toContain("Archived contacts are hidden from Contacts, deals and search.");
    expect(html).toContain("You are an admin, so you see everyone&#x27;s.");
    expect(html).toMatch(/<th[^>]*>Archived<\/th>/);
    expect(html).not.toContain("Open deals");
    expect(html).toContain(">Dec 3 by Robert E.</td>");
    expect(html).toContain('aria-label="Restore Sarah K."');
    // Names are plain text: no row link, no panel.
    expect(html).not.toContain("data-person-id");
    expect(html).not.toContain("?person=p1");
  });

  it("tells a rep they see the contacts they own", () => {
    const html = render(archivedData({ canSeeEveryone: false }), REP_OWN);
    expect(html).toContain("You see the contacts you own.");
    expect(html).not.toContain("You are an admin");
  });

  it("shows the archived Organizations table with the people count", () => {
    const html = render(archivedData({}, "organizations"));
    expect(html).toMatch(/<th[^>]*>People<\/th>/);
    expect(html).toContain(">2 people<");
    expect(html).toContain('aria-label="Restore Oak Creek Dental"');
    expect(html).not.toContain("data-organization-id");
  });

  it("keeps the search box and Show more working", () => {
    const html = render(archivedData({ nextCursor: "p1" }));
    expect(html).toContain('placeholder="Search people"');
    expect(html).toContain(">Show more</button>");
  });

  it("says nothing is archived, with no Add button, and keeps the switch to go back", () => {
    const html = render(archivedData({ rows: [] }));
    expect(html).toContain("Nothing archived.");
    expect(html).toContain("Contacts you archive from their panel show up here, and you can restore them.");
    expect(html).toContain("Archived contacts are hidden from Contacts, deals and search.");
    expect(html).not.toContain("No people yet.");
    expect(html).not.toContain("new=person");
    expect(scopeChoices(html)).toEqual({ Everyone: "false", "Just me": "false", Archived: "true" });
    expect(html).toContain('placeholder="Search people"');
  });

  it("says nothing is archived on the Organizations tab too, in the same words", () => {
    const html = render(archivedData({ rows: [] }, "organizations"));
    expect(html).toContain("Nothing archived.");
    expect(html).not.toContain("No organizations yet.");
  });

  it("answers a search that found nothing with the one-line strip, staying on Archived", () => {
    const html = render(archivedData({ rows: [], query: { tab: "people", scope: "archived", q: "oak", cursor: null } }));
    expect(html).toMatch(/role="status"[^>]*>[\s\S]*?No people match &quot;oak&quot;\.[\s\S]*?Clear search/);
    expect(html).toMatch(/<a[^>]*href="\/sales\/contacts\?scope=archived"[^>]*>Clear search<\/a>/);
    expect(html).not.toContain("Nothing archived.");
  });
});
