import { NextResponse } from "next/server";
import { z } from "zod";

import { auth } from "@/lib/auth";
import { sendReply } from "@/lib/gmail/client";
import { allowGmailSend, humanizeRetry } from "@/lib/gmail/rate-limit";
import { logGmailAction } from "@/lib/gmail/audit";
import { requireUser, toErrorResponse } from "@/lib/permissions";

const replySchema = z.object({
  to: z
    .string()
    .trim()
    .min(3)
    .max(254)
    .regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/),
  subject: z.string().trim().max(500),
  bodyText: z.string().trim().min(1).max(50_000),
  inReplyTo: z.string().trim().max(1000).nullish(),
  references: z.string().trim().max(10_000).nullish(),
});

export async function POST(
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

  let json: unknown;
  try {
    json = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid request body." }, { status: 400 });
  }
  const parsed = replySchema.safeParse(json);
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid reply." }, { status: 400 });
  }
  const { to, subject, bodyText, inReplyTo, references } = parsed.data;

  const rate = allowGmailSend(session.user.id);
  if (!rate.allowed) {
    await logGmailAction(actor, "gmail.reply.denied", "Reply blocked by rate limit", {
      reason: "rate_limit",
    });
    return NextResponse.json(
      {
        error: "You're sending quickly — please wait " + humanizeRetry(rate.retryAfterMs) + ".",
      },
      { status: 429 }
    );
  }

  try {
    const result = await sendReply({
      teamMemberId: session.user.id,
      threadId,
      to,
      subject,
      bodyText,
      inReplyTo: inReplyTo || null,
      references: references || null,
    });
    // Identifiers only. Never subject or bodyText.
    await logGmailAction(actor, "gmail.reply.send", "Replied in Gmail", { threadId, to });
    return NextResponse.json({
      ok: true,
      messageId: result.messageId,
      threadId: result.threadId,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (
      message.includes("Not connected") ||
      message.includes("scope") ||
      message.includes("Gmail connection expired")
    ) {
      await logGmailAction(
        actor,
        "gmail.reply.denied",
        "Reply denied: not connected or missing scope",
        { reason: "not_connected_or_scope" }
      );
      return NextResponse.json({ error: message, needsConnect: true }, { status: 409 });
    }
    return NextResponse.json({ error: message }, { status: 502 });
  }
}
