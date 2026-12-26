import { NextResponse } from "next/server";
import { z } from "zod";

import { prisma } from "@/lib/prisma";
import {
  MAX_FAILED_PASSWORD_ATTEMPTS,
  PASSWORD_LOCKOUT_MS,
  guestCookieName,
  guestCookieOptions,
  resolveShareLinkAccess,
  signGuestCookie,
  verifySharePassword,
} from "@/lib/share-link";

const unlockSchema = z.object({ password: z.string().max(200).optional() });

/** The refusal while a lock is running, or null when there is none. */
function lockedResponse(lockedUntil: Date | null) {
  const remaining = lockedUntil ? lockedUntil.getTime() - Date.now() : 0;
  if (remaining <= 0) return null;
  const minutes = Math.ceil(remaining / 60000);
  return NextResponse.json({ error: `Too many attempts. Try again in ${minutes} minute${minutes === 1 ? "" : "s"}.` }, { status: 429 });
}

/**
 * Clears the password gate for a share link. Every failure is recorded on
 * the AssetShareLink row itself (not in-memory — this runs on serverless, so
 * an in-memory counter would reset per invocation and be useless) and the
 * link locks for PASSWORD_LOCKOUT_MS after MAX_FAILED_PASSWORD_ATTEMPTS wrong
 * guesses, closing off brute-forcing a human-chosen password. Each try is
 * counted before the password is checked (an atomic increment, as in
 * claimLoginAttempt), so guesses sent all at once are counted too. The token
 * itself is never guessable (256-bit) — this guard is specifically for the
 * much smaller password keyspace layered on top.
 */
export async function POST(request: Request, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;

  // The same token lookup, expiry check and cookie check as every other guest
  // route (resolveShareLinkAccess drops a cookie made for a different link).
  const resolved = await resolveShareLinkAccess(token);
  if (!resolved.ok) {
    return NextResponse.json(
      { error: resolved.error === "expired" ? "This review link has expired." : "This review link is no longer valid." },
      { status: resolved.error === "expired" ? 410 : 404 }
    );
  }
  const { link, cookiePayload } = resolved.access;
  const existingGuestReviewerId = cookiePayload ? cookiePayload.guestReviewerId : null;

  if (!link.passwordHash) {
    // Nothing to unlock — just establish the session cookie.
    const res = NextResponse.json({ ok: true });
    res.cookies.set(
      guestCookieName(token),
      signGuestCookie({ shareLinkId: link.id, passwordVerified: true, guestReviewerId: existingGuestReviewerId, iat: Date.now() }),
      guestCookieOptions()
    );
    return res;
  }

  const lockedNow = lockedResponse(link.lockedUntil);
  if (lockedNow) return lockedNow;

  const body = await request.json().catch(() => null);
  const parsed = unlockSchema.safeParse(body);
  const candidate = parsed.success ? parsed.data.password : undefined;

  const counted = await prisma.assetShareLink.update({
    where: { id: link.id },
    data: { failedPasswordAttempts: { increment: 1 } },
    select: { failedPasswordAttempts: true, lockedUntil: true },
  });
  // A simultaneous guess may have locked the link since it was read above.
  const lockedMeanwhile = lockedResponse(counted.lockedUntil);
  if (lockedMeanwhile) return lockedMeanwhile;

  // Over the limit means simultaneous guesses already used up every try:
  // refuse this one without looking at its password.
  const attempts = counted.failedPasswordAttempts;
  const passwordMatches =
    candidate && attempts <= MAX_FAILED_PASSWORD_ATTEMPTS ? await verifySharePassword(candidate, link.passwordHash) : false;

  if (!passwordMatches) {
    const lockingNow = attempts >= MAX_FAILED_PASSWORD_ATTEMPTS;
    if (lockingNow) {
      await prisma.assetShareLink.update({
        where: { id: link.id },
        data: { failedPasswordAttempts: 0, lockedUntil: new Date(Date.now() + PASSWORD_LOCKOUT_MS) },
      });
    }
    return NextResponse.json(
      { error: lockingNow ? "Too many attempts. This link is temporarily locked." : "Incorrect password." },
      { status: lockingNow ? 429 : 401 }
    );
  }

  await prisma.assetShareLink.update({ where: { id: link.id }, data: { failedPasswordAttempts: 0, lockedUntil: null } });

  const res = NextResponse.json({ ok: true });
  res.cookies.set(
    guestCookieName(token),
    signGuestCookie({ shareLinkId: link.id, passwordVerified: true, guestReviewerId: existingGuestReviewerId, iat: Date.now() }),
    guestCookieOptions()
  );
  return res;
}
