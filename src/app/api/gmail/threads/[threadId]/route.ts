import { NextResponse } from "next/server";

import { auth } from "@/lib/auth";
import { getThread } from "@/lib/gmail/client";
import { allowGmailRead, humanizeRetry } from "@/lib/gmail/rate-limit";
import { logGmailView } from "@/lib/gmail/audit";
import { requireUser, toErrorResponse } from "@/lib/permissions";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ threadId: string }> }
) {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  try {
    await requireUser();
  } catch (error) {
    return toErrorResponse(error);
  }

  const { threadId } = await params;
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
    const thread = await getThread(session.user.id, threadId);
    // Identifier + count only. Never subjects or bodies.
    await logGmailView(actor, "gmail.thread.open", threadId, {
      messageCount: thread.messages.length,
    });
    return NextResponse.json({ thread });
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
