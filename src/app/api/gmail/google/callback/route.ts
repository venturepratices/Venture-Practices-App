import { NextResponse } from "next/server";

import { auth } from "@/lib/auth";
import { GMAIL_OAUTH_STATE_COOKIE } from "@/app/api/gmail/google/connect/route";
import { exchangeCodeForTokens, saveConnection } from "@/lib/gmail/client";
import { logGmailAction } from "@/lib/gmail/audit";
import { loadPermissions } from "@/lib/permissions";

function redirectToSettings(request: Request, params: Record<string, string>) {
  const url = new URL("/settings/gmail", request.url);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  return NextResponse.redirect(url);
}

/**
 * Handles Google's redirect after the user accepts or declines Gmail
 * consent. The round-trip is CSRF-guarded by the `state` cookie set in the
 * connect route — mismatch = reject. On success the tokens are exchanged,
 * encrypted and stored via src/lib/gmail/client.ts.
 *
 * Never logs or echoes raw token values; the ActivityLog entry records the
 * granted scopes and the user's Google email only.
 */
export async function GET(request: Request) {
  const session = await auth();
  if (!session?.user?.id || !(await loadPermissions())) {
    return NextResponse.redirect(new URL("/login", request.url));
  }

  const url = new URL(request.url);
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  const errorParam = url.searchParams.get("error");

  const cookieState = request.headers
    .get("cookie")
    ?.split("; ")
    .find((c) => c.startsWith(`${GMAIL_OAUTH_STATE_COOKIE}=`))
    ?.split("=")[1];

  if (errorParam) {
    return redirectToSettings(request, {
      error: "Google sign-in was cancelled or denied.",
    });
  }
  if (!code || !state || !cookieState || state !== cookieState) {
    return redirectToSettings(request, {
      error: "This connection attempt could not be verified. Try again.",
    });
  }

  try {
    const tokens = await exchangeCodeForTokens(code);
    await saveConnection(session.user.id, tokens);

    await logGmailAction(
      { userId: session.user.id, name: session.user.name ?? null },
      "gmail.connect",
      `${session.user.name ?? "Someone"} connected their Gmail`,
      {
        googleEmail: tokens.googleEmail,
        scopes: tokens.scopes,
      }
    );

    const res = redirectToSettings(request, { connected: "1" });
    res.cookies.delete(GMAIL_OAUTH_STATE_COOKIE);
    return res;
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to connect Gmail.";
    return redirectToSettings(request, { error: message });
  }
}
