import type { Prisma } from "@/generated/prisma/client";
import type { prisma } from "@/lib/prisma";
import { shortName } from "@/lib/sales/format";

// The deal panel's Notes section: every live note on the deal itself, on its
// person and on its organization (practice), merged newest first so nobody has
// to open three panels. Read-only here; a note is edited where it lives. A deal
// with no person or no organization simply skips that source.

type NotesDb = Pick<typeof prisma, "salesNote">;

export type RelatedNoteSource = "deal" | "organization" | "person";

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
  organization: "Note on practice",
  person: "Note on person",
};

export async function loadRelatedNotes(
  db: NotesDb,
  links: { dealId: string; personId: string | null; organizationId: string | null },
): Promise<RelatedNote[]> {
  const or: Prisma.SalesNoteWhereInput[] = [{ dealId: links.dealId }];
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
      personId: true,
      author: { select: { name: true } },
    },
  });
  return rows.map((row) => ({
    id: row.id,
    body: row.body,
    authorName: shortName(row.author.name),
    createdAt: row.createdAt.toISOString(),
    source: row.dealId === links.dealId ? "deal" : row.personId && row.personId === links.personId ? "person" : "organization",
  }));
}
