import { NextResponse } from "next/server";

import { auth } from "@/lib/auth";
import { revokeAndDeleteConnection } from "@/lib/gmail/client";
import { logGmailAction } from "@/lib/gmail/audit";
import { requireUser, toErrorResponse } from "@/lib/permissions";

export async function POST() {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  try {
    await requireUser();
  } catch (error) {
    return toErrorResponse(error);
  }

  const { googleRevoked } = await revokeAndDeleteConnection(session.user.id);

  const name = session.user.name ?? "Someone";
  await logGmailAction(
    { userId: session.user.id, name: session.user.name ?? null },
    "gmail.disconnect",
    `${name} disconnected their Gmail`,
    { googleRevoked }
  );

  return NextResponse.json({ ok: true, googleRevoked });
}
