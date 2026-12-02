import { NextResponse } from "next/server";

import { requireAdmin, toErrorResponse } from "@/lib/permissions";
import { prisma } from "@/lib/prisma";
import { findGhlContactId, ghlConfigured, NOT_CONFIGURED } from "@/lib/sales/ghl-admin";
import { assertSameOrigin, failResponse } from "@/lib/sales/http";

export const maxDuration = 60;

const BATCH = 100;
// Stop looking people up with time to spare; the admin runs it again for the rest.
const TIME_BUDGET_MS = 45_000;

type Outcome = "matched" | "no_match" | "already_linked" | "error";

/**
 * Admin: for each person with no HighLevel contact id, look the contact up by
 * email, then by phone, and store the id when found. A person with no match is
 * reported, never created. Safe to run again: it only looks at people still
 * unlinked.
 */
export async function POST(request: Request) {
  try {
    await requireAdmin();
    const blocked = assertSameOrigin(request);
    if (blocked) return failResponse(blocked);
    if (!ghlConfigured()) return NextResponse.json({ error: NOT_CONFIGURED }, { status: 503 });

    const people = await prisma.salesPerson.findMany({
      where: { ghlContactId: null },
      orderBy: { createdAt: "asc" },
      take: BATCH,
      select: { id: true, name: true, email: true, phone: true },
    });

    const started = Date.now();
    const counts: Record<Outcome, number> = { matched: 0, no_match: 0, already_linked: 0, error: 0 };
    const results: { personId: string; name: string; outcome: Outcome }[] = [];
    let scanned = 0;

    for (const person of people) {
      if (Date.now() - started > TIME_BUDGET_MS) break;
      scanned++;
      let outcome: Outcome = "no_match";
      try {
        let contactId: string | null = null;
        if (person.email) contactId = await findGhlContactId(person.email);
        if (!contactId && person.phone) contactId = await findGhlContactId(person.phone);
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

    const remaining = await prisma.salesPerson.count({ where: { ghlContactId: null } });
    return NextResponse.json({ ok: true, scanned, ...counts, remaining, results });
  } catch (error) {
    return toErrorResponse(error);
  }
}
