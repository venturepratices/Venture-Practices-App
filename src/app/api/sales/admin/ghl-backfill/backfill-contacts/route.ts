import { NextResponse } from "next/server";
import { z } from "zod";

import { requireAdmin, toErrorResponse } from "@/lib/permissions";
import { prisma } from "@/lib/prisma";
import { findGhlContactId, ghlConfigured, NOT_CONFIGURED } from "@/lib/sales/ghl-admin";
import { failResponse, readJson } from "@/lib/sales/http";

export const maxDuration = 60;

const BATCH = 100;
// Stop looking people up with time to spare; the next call goes on from `lastId`.
const TIME_BUDGET_MS = 45_000;

const bodySchema = z.strictObject({
  /** The `lastId` of the call before: this one starts after it. */
  afterId: z.string().min(1).max(64).optional(),
});

/** People still to link. A deleted person, or one merged into another, must not take the contact id of the one who stays. */
const UNLINKED = { ghlContactId: null, archivedAt: null, mergedIntoId: null };

type Outcome = "matched" | "no_match" | "already_linked" | "error";

/**
 * Admin: for each person with no HighLevel contact id, look the contact up by
 * email, then by phone, and store the id when it is certain (findGhlContactId).
 * A person with no match is reported, never created. One call looks at up to
 * 100 people; the caller passes the answer's `lastId` back as `afterId` until a
 * call scans nobody, so people with no match never hold up the ones after them.
 * Safe to run again: it only looks at people still unlinked.
 */
export async function POST(request: Request) {
  try {
    await requireAdmin();
    const body = await readJson(request, bodySchema);
    if (!body.ok) return failResponse(body);
    if (!ghlConfigured()) return NextResponse.json({ error: NOT_CONFIGURED }, { status: 503 });

    const people = await prisma.salesPerson.findMany({
      where: { ...UNLINKED, ...(body.data.afterId ? { id: { gt: body.data.afterId } } : {}) },
      orderBy: { id: "asc" },
      take: BATCH,
      select: { id: true, name: true, email: true, phone: true },
    });

    const started = Date.now();
    const counts: Record<Outcome, number> = { matched: 0, no_match: 0, already_linked: 0, error: 0 };
    const results: { personId: string; name: string; outcome: Outcome }[] = [];
    let scanned = 0;
    let lastId: string | null = null;

    for (const person of people) {
      if (Date.now() - started > TIME_BUDGET_MS) break;
      scanned++;
      lastId = person.id;
      let outcome: Outcome = "no_match";
      try {
        const contactId = await findGhlContactId(person);
        if (contactId) {
          const taken = await prisma.salesPerson.findUnique({ where: { ghlContactId: contactId }, select: { id: true } });
          if (taken) {
            outcome = "already_linked";
          } else {
            await prisma.salesPerson.update({ where: { id: person.id }, data: { ghlContactId: contactId } });
            outcome = "matched";
          }
        }
      } catch (error) {
        console.warn("HighLevel contact backfill lookup failed:", error);
        outcome = "error";
      }
      counts[outcome]++;
      results.push({ personId: person.id, name: person.name, outcome });
    }

    const remaining = await prisma.salesPerson.count({ where: UNLINKED });
    return NextResponse.json({ ok: true, scanned, lastId, ...counts, remaining, results });
  } catch (error) {
    return toErrorResponse(error);
  }
}
