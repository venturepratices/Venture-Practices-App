import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { OrganizationRow, PersonRow } from "@/lib/sales/contacts-page";

// The Archived scope's pieces on the Contacts page: the note strip, the table
// (People and Organizations), the empty state and the Restore flow behind each
// row's button. A server render proves what is drawn (no row link, a touch-size
// Restore button, two lines per row under 640px); the Restore flow is a plain
// function, so it is called here with the archive route and the toast stubbed.

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn(), prefetch: vi.fn() }),
}));

const setContactArchivedRequest = vi.fn();
vi.mock("@/lib/sales/api-client", () => ({
  setContactArchivedRequest: (...args: unknown[]) => setContactArchivedRequest(...args),
}));

const toast = Object.assign(vi.fn(), { error: vi.fn() });
vi.mock("sonner", () => ({ toast }));

const { ArchivedEmpty, ArchivedNote, ArchivedTable, restoreArchivedContact } = await import(
  "@/components/sales/archived-contact-rows"
);

const clean = (html: string) => html.replaceAll("<!-- -->", "").replaceAll("&#x27;", "'");
const ok = { ok: true as const, data: { ok: true as const } };
const refused = { ok: false as const, status: 403, error: "Only the owner or an admin can do that." };

const BEN: PersonRow = {
  kind: "person",
  id: "p1",
  name: "Benjamin Shaver Test",
  organizationName: "Test Org",
  organizationArchived: false,
  openDeals: 0,
  ownerId: "u1",
  archivedAt: "2026-12-03T15:00:00.000Z",
  archivedById: "u2",
};
// Archived by an import (no person behind it) and with no organization.
const PAT: PersonRow = {
  kind: "person",
  id: "p2",
  name: "Pat Import",
  organizationName: null,
  organizationArchived: false,
  openDeals: 0,
  ownerId: "u1",
  archivedAt: "2026-12-02T15:00:00.000Z",
  archivedById: null,
};
// Archived by someone who is no longer in the members list.
const JANE: PersonRow = {
  kind: "person",
  id: "p3",
  name: "Jane Doe",
  organizationName: "Demo Dental",
  organizationArchived: false,
  openDeals: 0,
  ownerId: "u2",
  archivedAt: "2026-11-30T15:00:00.000Z",
  archivedById: "u9",
};
const TEST_ORG: OrganizationRow = {
  kind: "organization",
  id: "o1",
  name: "Test Org",
  contactName: null,
  openDeals: 0,
  ownerId: "u1",
  peopleCount: 2,
  archivedAt: "2026-12-03T15:00:00.000Z",
  archivedById: "u2",
};
const DEMO_ORG: OrganizationRow = {
  kind: "organization",
  id: "o2",
  name: "Demo Dental",
  contactName: null,
  openDeals: 0,
  ownerId: "u2",
  peopleCount: 1,
  archivedAt: "2026-11-30T15:00:00.000Z",
  archivedById: "u2",
};

const NAMES = new Map([
  ["u1", "Ben Example"],
  ["u2", "Robert Example"],
]);

beforeAll(() => {
  // "Dec 3" reads as a date, not "Today", only when now is some other day.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-09T15:00:00.000Z"));
});
afterAll(() => vi.useRealTimers());

const table = (rows: (PersonRow | OrganizationRow)[], people = true) =>
  clean(renderToString(createElement(ArchivedTable, { people, rows, ownerNames: NAMES })));

describe("ArchivedTable, People (server render)", () => {
  const html = table([BEN, PAT, JANE]);

  it("has the avatar, Name, Organization, Archived and Restore columns", () => {
    for (const head of ["Name", "Organization", "Archived"]) {
      expect(html, head).toMatch(new RegExp(`<th[^>]*>${head}</th>`));
    }
    expect(html).toMatch(/<th[^>]*>\s*<span class="sr-only">Owner<\/span>\s*<\/th>/);
    expect(html).toMatch(/<th[^>]*>\s*<span class="sr-only">Restore<\/span>\s*<\/th>/);
    expect(html).not.toContain("Open deals");
  });

  it("shows each name as plain muted text: no link, no pointer cursor, no panel to open", () => {
    expect(html).not.toMatch(/<a[\s>]/);
    expect(html).not.toContain("data-person-id");
    expect(html).not.toContain("cursor-pointer");
    expect(html).toMatch(/<td[^>]*text-slate-600[^>]*>Benjamin Shaver Test<\/td>/);
  });

  it("says when and by whom, as a short date and a short name", () => {
    expect(html).toContain(">Dec 3 by Robert E.</td>");
  });

  it("gives just the date when nobody is named, or the one named is not on the team list", () => {
    expect(html).toContain(">Dec 2</td>");
    expect(html).toContain(">Nov 30</td>");
    expect(html).not.toContain("undefined");
    expect(html).not.toContain(" by </");
  });

  it("makes each row two lines under 640px: the name, then the organization and the date, muted", () => {
    expect(html).toContain("max-sm:grid-cols-[minmax(0,1fr)_auto]");
    expect(html).toMatch(/<td[^>]*hidden max-sm:block[^>]*>Test Org · Dec 3 by Robert E\.<\/td>/);
    // No organization: the second line is the date alone.
    expect(html).toMatch(/<td[^>]*hidden max-sm:block[^>]*>Dec 2<\/td>/);
  });

  it("has an outline Restore button on every row, named for the contact and 40px tall on touch", () => {
    const buttons = html.match(/<button[^>]*>[\s\S]*?<\/button>/g) ?? [];
    expect(buttons).toHaveLength(3);
    const first = buttons[0] ?? "";
    expect(first).toContain('aria-label="Restore Benjamin Shaver Test"');
    expect(first).toContain("pointer-coarse:min-h-10");
    expect(first).toContain("border-border");
    expect(first).toMatch(/<svg[^>]*aria-hidden="true"[^>]*lucide-rotate-ccw|<svg[^>]*lucide-rotate-ccw[^>]*aria-hidden="true"/);
    expect(first.replace(/<[^>]*>/g, "").trim()).toBe("Restore");
    // Idle: not disabled (`disabled=` on the element itself; the class list's `disabled:` styles are not it).
    expect(first).not.toMatch(/\sdisabled[\s=>]/);
  });
});

/**
 * Under 640px the cells are items of the row's grid (`minmax(0,1fr) auto`). A
 * fixed width on one (`w-px`, there to shrink a table column to its content)
 * would make the auto track 1px wide and push the Restore button out of the
 * card, so every such cell must either be hidden there or reset to `w-auto`.
 */
function expectNoFixedWidthInGrid(html: string) {
  const fixed = (html.match(/<td[^>]*>/g) ?? []).filter((cell) => cell.includes("w-px"));
  expect(fixed.length).toBeGreaterThan(0);
  for (const cell of fixed) expect(cell).toMatch(/max-sm:w-auto|max-sm:hidden/);
}

/** The cell that holds the Restore button. */
const restoreCell = (html: string) => /<td[^>]*>\s*<button[^>]*aria-label="Restore /.exec(html)?.[0] ?? "";

describe("ArchivedTable, Restore cell under 640px (server render)", () => {
  it("resets the fixed column width to auto, so the grid track fits the button instead of 1px", () => {
    for (const html of [table([BEN, PAT]), table([TEST_ORG], false)]) {
      const cell = restoreCell(html);
      expect(cell).toContain("w-px");
      expect(cell).toContain("max-sm:w-auto");
    }
  });

  it("leaves no other cell with a fixed width where it is a grid item", () => {
    expectNoFixedWidthInGrid(table([BEN, PAT, JANE]));
    expectNoFixedWidthInGrid(table([TEST_ORG, DEMO_ORG], false));
  });
});

describe("ArchivedTable, Organizations (server render)", () => {
  const html = table([TEST_ORG, DEMO_ORG], false);

  it("has the avatar, Organization, People, Archived and Restore columns", () => {
    for (const head of ["Organization", "People", "Archived"]) {
      expect(html, head).toMatch(new RegExp(`<th[^>]*>${head}</th>`));
    }
    expect(html).not.toContain("Open deals");
    expect(html).not.toContain(">Contact<");
  });

  it("counts the live people, plain text with no link", () => {
    expect(html).toContain(">2 people<");
    expect(html).toContain(">1 person<");
    expect(html).not.toMatch(/<a[\s>]/);
    expect(html).not.toContain("data-organization-id");
    expect(html).toContain(">Dec 3 by Robert E.</td>");
  });

  it("puts the people count and the date on the second line under 640px", () => {
    expect(html).toMatch(/<td[^>]*hidden max-sm:block[^>]*>2 people · Dec 3 by Robert E\.<\/td>/);
  });
});

describe("ArchivedNote (server render)", () => {
  const note = (isAdmin: boolean) => clean(renderToString(createElement(ArchivedNote, { isAdmin })));

  it("tells an admin they see everyone's", () => {
    const html = note(true);
    expect(html).toContain(
      "Archived contacts are hidden from Contacts, deals and search. You are an admin, so you see everyone's. Restore puts one back.",
    );
  });

  it("tells everyone else they see the contacts they own", () => {
    const html = note(false);
    expect(html).toContain(
      "Archived contacts are hidden from Contacts, deals and search. You see the contacts you own. Restore puts one back.",
    );
    expect(html).not.toContain("admin");
  });
});

describe("ArchivedEmpty (server render)", () => {
  const html = clean(renderToString(createElement(ArchivedEmpty)));

  it("says nothing is archived and how contacts get here, with no action", () => {
    expect(html).toContain("Nothing archived.");
    expect(html).toContain("Contacts you archive from their panel show up here, and you can restore them.");
    expect(html).not.toMatch(/<a[\s>]/);
    expect(html).not.toContain("<button");
    expect(html).not.toContain("No people yet");
  });
});

describe("restoreArchivedContact", () => {
  beforeEach(() => {
    setContactArchivedRequest.mockReset();
    toast.mockReset();
    toast.error.mockReset();
  });

  it("restores the person with archived: false, says so and has the page refreshed", async () => {
    setContactArchivedRequest.mockResolvedValue(ok);
    const onRestored = vi.fn();
    const restored = await restoreArchivedContact("person", "p1", onRestored);
    expect(setContactArchivedRequest).toHaveBeenCalledExactlyOnceWith("person", "p1", false);
    expect(toast).toHaveBeenCalledExactlyOnceWith("Contact restored.");
    expect(onRestored).toHaveBeenCalledOnce();
    expect(toast.error).not.toHaveBeenCalled();
    expect(restored).toBe(true);
  });

  it("restores an organization through the same route with its own kind", async () => {
    setContactArchivedRequest.mockResolvedValue(ok);
    await restoreArchivedContact("organization", "o1", vi.fn());
    expect(setContactArchivedRequest).toHaveBeenCalledExactlyOnceWith("organization", "o1", false);
  });

  it("shows the refusal, does not claim the contact is back and does not refresh", async () => {
    setContactArchivedRequest.mockResolvedValue(refused);
    const onRestored = vi.fn();
    const restored = await restoreArchivedContact("person", "p1", onRestored);
    expect(toast.error).toHaveBeenCalledExactlyOnceWith(refused.error);
    expect(toast).not.toHaveBeenCalled();
    expect(onRestored).not.toHaveBeenCalled();
    expect(restored).toBe(false);
  });
});
