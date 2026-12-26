import { NextResponse } from "next/server";

import { auth } from "@/lib/auth";
import { requireUser, toErrorResponse } from "@/lib/permissions";
import { prisma } from "@/lib/prisma";

/**
 * The signed-in user's Gmail identity for the UI to show as "sending from":
 * their connected googleEmail + their TeamMember name. Returns `connected:
 * false` (and no email) when the user hasn't set up Gmail yet.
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

  const [connection, member] = await Promise.all([
    prisma.teamMemberGmailConnection.findUnique({
      where: { teamMemberId: session.user.id },
      select: { googleEmail: true },
    }),
    prisma.teamMember.findUnique({
      where: { id: session.user.id },
      select: { name: true },
    }),
  ]);

  return NextResponse.json({
    connected: Boolean(connection?.googleEmail),
    googleEmail: connection?.googleEmail ?? null,
    name: member?.name ?? session.user.name ?? null,
  });
}
