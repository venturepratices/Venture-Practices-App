import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));

const { loadRelatedNotes } = await import("@/lib/sales/related-notes");
const { DealNotes } = await import("@/components/sales/deal-notes");

type Row = {
  id: string;
  body: string;
  createdAt: Date;
  dealId: string | null;
  personId: string | null;
  organizationId: string | null;
  author: { name: string };
};
type Where = { archivedAt: null; OR: Array<Record<string, string>> };

const note = (id: string, day: number, link: Partial<Row>, body = `note ${id}`): Row => ({
  id,
  body,
  createdAt: new Date(`2026-11-${String(day).padStart(2, "0")}T15:00:00Z`),
  dealId: null,
  personId: null,
  organizationId: null,
  author: { name: "Rachel Prince" },
  ...link,
});

const ALL: Row[] = [
  note("n-deal", 2, { dealId: "d1" }),
  note("n-person", 4, { personId: "pe1" }),
  note("n-org", 3, { organizationId: "o1" }),
  note("n-other", 5, { organizationId: "other" }),
];

/** Honours the OR it is given and the newest-first order, like the database would. */
function fakeDb() {
  const findMany = vi.fn(async (args: { where: Where }) =>
    ALL.filter((row) => args.where.OR.some((clause) => Object.entries(clause).every(([key, value]) => row[key as keyof Row] === value))).sort(
      (a, b) => b.createdAt.getTime() - a.createdAt.getTime(),
    ),
  );
  return { salesNote: { findMany } };
}

describe("loadRelatedNotes", () => {
  it("merges deal, person and organization notes, newest first, each labelled by source", async () => {
    const notes = await loadRelatedNotes(fakeDb() as never, { dealId: "d1", personId: "pe1", organizationId: "o1" });

    expect(notes.map((n) => [n.id, n.source])).toEqual([
      ["n-person", "person"],
      ["n-org", "organization"],
      ["n-deal", "deal"],
    ]);
    expect(notes[0].authorName).toBe("Rachel P.");
  });

  it("works for a deal with no person", async () => {
    const db = fakeDb();
    const notes = await loadRelatedNotes(db as never, { dealId: "d1", personId: null, organizationId: "o1" });

    expect(notes.map((n) => n.id)).toEqual(["n-org", "n-deal"]);
    expect(db.salesNote.findMany.mock.calls[0][0].where.OR).toEqual([{ dealId: "d1" }, { organizationId: "o1" }]);
  });

  it("works for a deal with no organization", async () => {
    const db = fakeDb();
    const notes = await loadRelatedNotes(db as never, { dealId: "d1", personId: "pe1", organizationId: null });

    expect(notes.map((n) => n.id)).toEqual(["n-person", "n-deal"]);
    expect(db.salesNote.findMany.mock.calls[0][0].where.OR).toEqual([{ dealId: "d1" }, { personId: "pe1" }]);
  });
});

describe("DealNotes", () => {
  const now = new Date("2026-11-10T15:00:00Z");
  const base = { authorName: "Rachel P.", createdAt: "2026-11-04T15:00:00.000Z" };

  it("keeps a URL in a note clickable and shows the source label", () => {
    const html = renderToString(
      createElement(DealNotes, {
        now,
        notes: [{ ...base, id: "n1", source: "organization", body: "Menu is at https://example.com/menu." }],
      }),
    );

    expect(html).toContain('href="https://example.com/menu"');
    expect(html).toContain("Note on practice");
  });

  it("renders nothing when there are no notes", () => {
    expect(renderToString(createElement(DealNotes, { now, notes: [] }))).toBe("");
  });
});
