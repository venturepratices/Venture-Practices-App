import { notFound } from "next/navigation";
import { Mail } from "lucide-react";

import { auth } from "@/lib/auth";
import { isGmailConfigured } from "@/lib/gmail/client";
import { loadPermissions } from "@/lib/permissions";
import { prisma } from "@/lib/prisma";
import { InfoTip } from "@/components/info-tip";
import { GmailConnectionCard } from "@/components/settings/gmail-connection-card";

export default async function GmailSettingsPage({
  searchParams,
}: {
  searchParams: Promise<{ connected?: string; error?: string }>;
}) {
  // A login that no longer counts (see the app layout) reads nothing.
  if (!(await loadPermissions())) notFound();
  const session = await auth();
  const params = await searchParams;
  const connection = session?.user?.id
    ? await prisma.teamMemberGmailConnection.findUnique({
        where: { teamMemberId: session.user.id },
        select: { googleEmail: true, connectedAt: true, lastReadAt: true, lastReadError: true, scopes: true },
      })
    : null;

  return (
    <div className="max-w-xl">
      <h1 className="flex items-center gap-2 text-2xl font-semibold">
        <Mail className="size-6" />
        Gmail
        <InfoTip>
          Connect your own Gmail so you can read and reply to your leads&apos; threads from inside the app. Nobody
          sees your inbox except you — we only look up threads tied to your leads&apos; email addresses.
        </InfoTip>
      </h1>
      <p className="mt-1 text-muted-foreground">
        Each person connects their own Gmail. Self-service — nobody else can connect it for you.
      </p>

      <div className="mt-6">
        <GmailConnectionCard
          connection={connection}
          configured={isGmailConfigured()}
          justConnected={params.connected === "1"}
          error={params.error}
        />
      </div>
    </div>
  );
}
