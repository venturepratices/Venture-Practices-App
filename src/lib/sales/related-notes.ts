import type { Prisma } from "@/generated/prisma/client";
import type { prisma } from "@/lib/prisma";
import { shortName } from "@/lib/sales/format";

// The deal and lead panels' Notes section: every live note on the deal (or
// lead) itself, on its person and on its organization (practice), merged newest
// first so nobody has to open three panels. Read-only here; a note is edited
// where it lives. A deal or lead with no person or no organization simply
// skips that source.

type NotesDb = Pick<typeof prisma, "salesNote">;

export type RelatedNoteSource = "deal" | "lead" | "organization" | "person";

export type RelatedNote = {
  id: string;
  body: string;
  /** First name and last initial. */
  authorName: string;
  createdAt: string;
  source: RelatedNoteSource;
};

/** The newest notes shown; older ones past this many are cut off. */
export const RELATED_NOTES_TAKE = 50;

export const RELATED_NOTE_LABELS: Record<RelatedNoteSource, string> = {
  deal: "Note on deal",
  lead: "Note on lead",
  organization: "Note on practice",
  person: "Note on person",
};

export async function loadRelatedNotes(
  db: NotesDb,
  /** The deal or the lead the panel is for (one of the two), and the contacts linked to it. */
  links: { dealId?: string; leadId?: string; personId: string | null; organizationId: string | null },
): Promise<RelatedNote[]> {
  const or: Prisma.SalesNoteWhereInput[] = [];
  if (links.dealId) or.push({ dealId: links.dealId });
  if (links.leadId) or.push({ leadId: links.leadId });
  if (links.personId) or.push({ personId: links.personId });
  if (links.organizationId) or.push({ organizationId: links.organizationId });

  const rows = await db.salesNote.findMany({
    where: { archivedAt: null, OR: or },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: RELATED_NOTES_TAKE,
    select: {
      id: true,
      body: true,
      createdAt: true,
      dealId: true,
      leadId: true,
      personId: true,
      author: { select: { name: true } },
    },
  });
  return rows.map((row) => ({
    id: row.id,
    body: row.body,
    authorName: shortName(row.author.name),
    createdAt: row.createdAt.toISOString(),
    source:
      links.dealId && row.dealId === links.dealId
        ? "deal"
        : links.leadId && row.leadId === links.leadId
          ? "lead"
          : row.personId && row.personId === links.personId
            ? "person"
            : "organization",
  }));
}
