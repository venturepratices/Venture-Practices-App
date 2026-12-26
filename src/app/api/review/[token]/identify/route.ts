import { NextResponse } from "next/server";
import { z } from "zod";

import { prisma } from "@/lib/prisma";
import { guestCookieName, guestCookieOptions, resolveShareLinkAccess, signGuestCookie } from "@/lib/share-link";

const identifySchema = z.object({
  name: z.string().trim().min(1, "Name required").max(100),
  email: z.string().trim().toLowerCase().email("Enter a valid email"),
});

/**
 * How many guests one asset can have. Every new email adds a reviewer, and an
 * asset is only Approved once all of them approve, so a forwarded link must
 * not be able to add them without end. Far above any real review.
 */
const MAX_GUEST_REVIEWERS_PER_ASSET = 25;

/**
 * The single "who are you" step a guest completes once per share link,
 * before they can comment or decide — no password, no account. Finds or
 * creates the AssetReviewer row for this email (scoped to the ONE asset the
 * token points at) and stamps the guest cookie with it so every later action
 * is attributed without asking again.
 */
export async function POST(request: Request, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;

  const resolved = await resolveShareLinkAccess(token);
  if (!resolved.ok) {
    return NextResponse.json(
      { error: resolved.error === "expired" ? "This review link has expired." : "This review link is no longer valid." },
      { status: resolved.error === "expired" ? 410 : 404 }
    );
  }
  if (!resolved.access.passwordOk) {
    return NextResponse.json({ error: "This link is password protected." }, { status: 403 });
  }

  const body = await request.json().catch(() => null);
  const parsed = identifySchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.issues[0]?.message ?? "Invalid input" }, { status: 400 });
  }

  const { assetId, id: shareLinkId } = resolved.access.link;
  let reviewer = await prisma.assetReviewer.findFirst({ where: { assetId, guestEmail: parsed.data.email } });
  if (!reviewer) {
    const guestCount = await prisma.assetReviewer.count({ where: { assetId, guestEmail: { not: null } } });
    if (guestCount >= MAX_GUEST_REVIEWERS_PER_ASSET) {
      return NextResponse.json(
        { error: "This review already has as many guests as it can take. Please ask your Venture Practices contact for help." },
        { status: 429 }
      );
    }
    reviewer = await prisma.assetReviewer.create({
      data: { assetId, guestEmail: parsed.data.email, guestName: parsed.data.name },
    });
  }

  const res = NextResponse.json({ ok: true, name: reviewer.guestName });
  res.cookies.set(
    guestCookieName(token),
    signGuestCookie({ shareLinkId, passwordVerified: true, guestReviewerId: reviewer.id, iat: Date.now() }),
    guestCookieOptions()
  );
  return res;
}
