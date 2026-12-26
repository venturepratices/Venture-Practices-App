import { randomBytes } from "node:crypto";

import { NextResponse } from "next/server";

import { auth } from "@/lib/auth";
import { getAuthUrl, isGmailConfigured } from "@/lib/gmail/client";
import { requireUser, toErrorResponse } from "@/lib/permissions";

export const GMAIL_OAUTH_STATE_COOKIE = "gmail_oauth_state";

/**
 * Starts the Gmail OAuth handshake. Sets a short-lived, HTTP-only state
 * cookie and redirects the user to Google's consent screen. The state cookie
 * value is checked against the `state` query parameter on the callback —
 * that match is the CSRF guard.
 *
 * Tokens never enter this function; the callback owns the exchange.
 */
export async function GET() {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  try {
    await requireUser();
  } catch (error) {
    return toErrorResponse(error);
  }
  if (!isGmailConfigured()) {
    return NextResponse.json(
      {
        error:
          "Gmail integration isn't configured yet. Set GOOGLE_GMAIL_CLIENT_ID and GOOGLE_GMAIL_CLIENT_SECRET in Vercel env.",
      },
      { status: 503 }
    );
  }

  const state = randomBytes(24).toString("hex");
  const res = NextResponse.redirect(getAuthUrl(state));
  res.cookies.set(GMAIL_OAUTH_STATE_COOKIE, state, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    maxAge: 600,
    path: "/",
  });
  return res;
}
