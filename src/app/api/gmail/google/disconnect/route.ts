import { NextResponse } from "next/server";

import { auth } from "@/lib/auth";
import { revokeAndDeleteConnection } from "@/lib/gmail/client";
import { logGmailAction } from "@/lib/gmail/audit";

export async function POST() {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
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
