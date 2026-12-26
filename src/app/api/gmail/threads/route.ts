import { NextResponse } from "next/server";

import { auth } from "@/lib/auth";
import { listThreadsForEmail } from "@/lib/gmail/client";
import { allowGmailRead, humanizeRetry } from "@/lib/gmail/rate-limit";
import { logGmailView } from "@/lib/gmail/audit";
import { requireUser, toErrorResponse } from "@/lib/permissions";

export async function GET(request: Request) {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  try {
    await requireUser();
  } catch (error) {
    return toErrorResponse(error);
  }

  const { searchParams } = new URL(request.url);
  const email = searchParams.get("email")?.trim();
  if (!email) {
    return NextResponse.json({ error: "Missing email." }, { status: 400 });
  }
  const leadId = searchParams.get("leadId")?.trim() || null;
  const dealId = searchParams.get("dealId")?.trim() || null;
  const rawLimit = Number(searchParams.get("limit") ?? 20);
  const limit = Number.isFinite(rawLimit) ? Math.min(50, Math.max(1, Math.floor(rawLimit))) : 20;

  const actor = { userId: session.user.id, name: session.user.name };

  const rate = allowGmailRead(session.user.id);
  if (!rate.allowed) {
    return NextResponse.json(
      {
        error:
          "Taking a quick breath — we've asked Gmail a lot in the last minute. Try again in " +
          humanizeRetry(rate.retryAfterMs) +
          ".",
      },
      { status: 429 }
    );
  }

  try {
    const threads = await listThreadsForEmail(session.user.id, email, limit);
    await logGmailView(actor, "gmail.threads.list", leadId ?? dealId ?? email, {
      email,
      resultCount: threads.length,
    });
    return NextResponse.json({ threads });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes("Not connected.")) {
      return NextResponse.json(
        { error: "You haven't connected Gmail yet.", needsConnect: true },
        { status: 409 }
      );
    }
    if (
      message.includes("Gmail read permission was not granted") ||
      message.includes("Gmail connection expired")
    ) {
      return NextResponse.json({ error: message, needsConnect: true }, { status: 409 });
    }
    return NextResponse.json({ error: message }, { status: 502 });
  }
}
