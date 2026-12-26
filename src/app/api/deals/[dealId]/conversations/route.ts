import { NextResponse } from "next/server";

import { prisma } from "@/lib/prisma";
import { auth } from "@/lib/auth";
import { requireSalesUser } from "@/lib/sales/access";
import { visibleDealWhere } from "@/lib/sales/deal-access";
import { phoneKey } from "@/lib/sales/contact-keys";
import {
  mergeConversations,
  latestOccurredAt,
  snippetFromBody,
  formatPhone,
  type ConversationHandler,
  type ConversationItem,
} from "@/lib/sales/conversations-merge";
import { listThreadsForEmail } from "@/lib/gmail/client";
import { allowGmailRead } from "@/lib/gmail/rate-limit";
import { logGmailView } from "@/lib/gmail/audit";

/**
 * Unified Conversations feed for one deal: email (from the signed-in user's
 * Gmail, same path the inline section already used) + SMS (from the local
 * ConversationMessage cache that mirrors HighLevel). Access gated by
 * `visibleDealWhere` so a person only sees deals they may see. Polling-aware
 * via `?since=<iso>`: when nothing is newer, we return `latestAt` only.
 *
 * Phase 1: email handler = the signed-in user (we only query their mailbox).
 * SMS handler = the deal's owner. Cross-mailbox Gmail aggregation is a
 * follow-up PR.
 */
const MAX_ITEMS = 50;
const SMS_LOOKBACK_DAYS = 90;

export async function GET(request: Request, { params }: { params: Promise<{ dealId: string }> }) {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const actor = await requireSalesUser().catch(() => null);
  if (!actor) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const { dealId } = await params;
  const { searchParams } = new URL(request.url);
  const since = searchParams.get("since")?.trim() || null;

  const deal = await prisma.salesDeal.findFirst({
    where: visibleDealWhere(actor, dealId),
    select: {
      id: true,
      ghlContactId: true,
      ownerId: true,
      owner: { select: { id: true, name: true } },
      person: {
        select: {
          id: true,
          name: true,
          email: true,
          phone: true,
          phoneKey: true,
          ghlContactId: true,
        },
      },
      convertedFromLead: { select: { ghlContactId: true } },
    },
  });
  if (!deal) {
    return NextResponse.json({ error: "Deal not found." }, { status: 404 });
  }

  const person = deal.person;
  const personEmail = person?.email?.trim() || null;
  const personName = person?.name || null;

  // Owner is always the SMS handler. Null when we can't name them.
  const smsHandler: ConversationHandler | null = deal.owner
    ? { id: deal.owner.id, name: deal.owner.name, firstName: firstName(deal.owner.name) }
    : null;

  const youHandler: ConversationHandler = {
    id: session.user.id,
    name: session.user.name ?? "You",
    firstName: firstName(session.user.name ?? "You"),
  };

  // --- Email: reuse Gmail for the signed-in user. If they aren't connected,
  //     return an empty list rather than failing the whole endpoint — SMS
  //     still works.
  const email: ConversationItem[] = [];
  let gmailWarning: string | null = null;
  let gmailNeedsConnect = false;

  if (personEmail) {
    const rate = allowGmailRead(session.user.id);
    if (!rate.allowed) {
      gmailWarning = "Gmail rate-limited; try again shortly.";
    } else {
      try {
        const threads = await listThreadsForEmail(session.user.id, personEmail, 25);
        await logGmailView(
          { userId: session.user.id, name: session.user.name },
          "gmail.threads.list",
          dealId,
          { email: personEmail, resultCount: threads.length },
        );
        for (const thread of threads) {
          const occurredAt = thread.lastMessageAt?.toISOString() ?? null;
          if (!occurredAt) continue;
          const direction = inferEmailDirection(thread.lastFrom, personEmail);
          const fromName = direction === "in" ? personName ?? thread.lastFrom : youHandler.name;
          const fromAddress = direction === "in" ? personEmail : (session.user.email ?? "");
          email.push({
            id: `gmail:${thread.id}`,
            channel: "email",
            direction,
            fromName,
            fromAddress,
            toName: direction === "in" ? youHandler.name : personName,
            toAddress: direction === "in" ? (session.user.email ?? null) : personEmail,
            subject: thread.subject || null,
            snippet: snippetFromBody(thread.snippet),
            occurredAt,
            handledBy: youHandler,
            msgCount: thread.messageCount,
            unread: thread.unread,
            threadRef: thread.id,
          });
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (
          message.includes("Not connected.") ||
          message.includes("Gmail read permission") ||
          message.includes("Gmail connection expired")
        ) {
          gmailNeedsConnect = true;
        } else {
          gmailWarning = message;
        }
      }
    }
  }

  // --- SMS: ConversationMessage joined to this deal via ghlContactId.
  //     Same fallback order as getGhlContactIdForDeal (src/lib/ghl/config.ts).
  const ghlContactId =
    deal.ghlContactId ?? person?.ghlContactId ?? deal.convertedFromLead?.ghlContactId ?? null;
  const smsPhoneKey = phoneKey(person?.phone ?? null);
  const since90 = new Date(Date.now() - SMS_LOOKBACK_DAYS * 24 * 60 * 60 * 1000);

  const sms: ConversationItem[] = [];
  if (ghlContactId || smsPhoneKey) {
    const where: Parameters<typeof prisma.conversationMessage.findMany>[0] = {
      where: {
        channel: { in: ["SMS", "Email"] }, // HL mirrors email too — show either
        ghlTimestamp: { gte: since90 },
        OR: [
          ...(ghlContactId ? [{ ghlContactId }] : []),
          // NOTE: ConversationMessage has no stored phoneKey; we filter in JS
          // below by matching against the person's normalized phone.
        ],
      },
      orderBy: { ghlTimestamp: "desc" },
      take: 100,
    };
    const rows = ghlContactId
      ? await prisma.conversationMessage.findMany(where)
      : // No ghlContactId: scan by contactName OR body phone-digits. Lean: cap
        // the scan to 200 recent rows and filter by phoneKey in JS.
        (await prisma.conversationMessage.findMany({
          where: { channel: { in: ["SMS", "Email"] }, ghlTimestamp: { gte: since90 } },
          orderBy: { ghlTimestamp: "desc" },
          take: 200,
        })).filter((row) => {
          // Match by the contactName if it's just digits, else skip.
          const name = row.contactName ?? "";
          return smsPhoneKey && phoneKey(name) === smsPhoneKey;
        });

    for (const row of rows) {
      const direction = row.direction === "outbound" ? "out" : "in";
      const channel: "sms" | "email" = row.channel === "SMS" ? "sms" : "email";
      // Collapse to one row per conversation (newest message wins).
      const conversationKey = row.ghlConversationId ?? row.ghlMessageId;
      if (sms.some((existing) => existing.threadRef === conversationKey)) continue;
      const otherName = row.contactName || personName || "Contact";
      const otherAddr = channel === "sms" ? formatPhone(person?.phone ?? null) : otherName;
      sms.push({
        id: `${channel}:${conversationKey}:${row.ghlMessageId}`,
        channel,
        direction,
        fromName: direction === "in" ? otherName : (smsHandler?.name ?? "Our team"),
        fromAddress: direction === "in" ? otherAddr : "",
        toName: direction === "in" ? (smsHandler?.name ?? null) : otherName,
        toAddress: direction === "in" ? null : otherAddr,
        subject: row.subject || null,
        snippet: snippetFromBody(row.body),
        occurredAt: row.ghlTimestamp.toISOString(),
        handledBy: smsHandler,
        msgCount: 1, // ConversationMessage is per-message, not per-thread
        unread: false, // HL doesn't expose unread; keep false in Phase 1
        threadRef: conversationKey,
      });
    }
  }

  const items = mergeConversations(email, sms, MAX_ITEMS);
  const latestAt = latestOccurredAt(items);

  // `since` short-circuit: client already has everything at or after latestAt.
  if (since && latestAt && Date.parse(latestAt) <= Date.parse(since)) {
    return NextResponse.json(
      { items: [], latestAt, unchanged: true, gmailWarning, gmailNeedsConnect },
      {
        headers: latestAt ? { "Last-Modified": new Date(latestAt).toUTCString() } : {},
      },
    );
  }

  return NextResponse.json(
    { items, latestAt, unchanged: false, gmailWarning, gmailNeedsConnect },
    {
      headers: latestAt ? { "Last-Modified": new Date(latestAt).toUTCString() } : {},
    },
  );
}

function firstName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return "";
  return trimmed.split(/\s+/)[0] ?? "";
}

/**
 * Decide if a Gmail thread's latest message is inbound (from the lead) or
 * outbound (from us). We look at the `From` header on the summary; if it
 * matches the lead's email, it's incoming.
 */
function inferEmailDirection(lastFrom: string, leadEmail: string): "in" | "out" {
  const from = lastFrom.toLowerCase();
  const email = leadEmail.toLowerCase();
  // `From: "Name" <email@domain>` — check substring match of the raw email.
  if (from.includes(email)) return "in";
  return "out";
}
