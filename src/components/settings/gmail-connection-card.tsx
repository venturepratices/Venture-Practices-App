"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { CheckCircle2, Loader2, XCircle } from "lucide-react";

import { formatDateTime } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";

type Connection = {
  googleEmail: string | null;
  connectedAt: Date;
  lastReadAt: Date | null;
  lastReadError: string | null;
  scopes: string;
} | null;

export function GmailConnectionCard({
  connection,
  configured,
  justConnected,
  error,
}: {
  connection: Connection;
  configured: boolean;
  justConnected: boolean;
  error?: string;
}) {
  const router = useRouter();
  const [disconnecting, setDisconnecting] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  async function handleDisconnect() {
    setDisconnecting(true);
    setLocalError(null);
    try {
      const res = await fetch("/api/gmail/google/disconnect", { method: "POST" });
      if (!res.ok) {
        setLocalError("Failed to disconnect. Try again.");
        return;
      }
      router.refresh();
    } finally {
      setDisconnecting(false);
    }
  }

  if (!configured) {
    return (
      <Card>
        <CardContent className="text-sm text-muted-foreground">
          Gmail isn&apos;t configured for this app yet — an admin needs to add GOOGLE_GMAIL_CLIENT_ID and
          GOOGLE_GMAIL_CLIENT_SECRET to the app&apos;s env.
        </CardContent>
      </Card>
    );
  }

  const canReply = connection ? connection.scopes.includes("https://www.googleapis.com/auth/gmail.send") : true;

  return (
    <div className="space-y-3">
      {justConnected ? (
        <p className="flex items-center gap-2 rounded-md bg-status-success/20 px-3 py-2 text-sm text-status-success-foreground">
          <CheckCircle2 className="size-4 shrink-0" />
          Connected — you can now read and reply to your leads&apos; threads.
        </p>
      ) : null}
      {(error || localError) && (
        <p className="flex items-center gap-2 rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive">
          <XCircle className="size-4 shrink-0" />
          {error ?? localError}
        </p>
      )}

      <Card>
        <CardContent className="flex items-center justify-between gap-4">
          <div className="min-w-0">
            {connection ? (
              <>
                <p className="flex items-center gap-1.5 font-medium text-status-success-foreground">
                  <CheckCircle2 className="size-4" />
                  Connected{connection.googleEmail ? ` as ${connection.googleEmail}` : ""}
                </p>
                <p className="mt-1 text-xs text-muted-foreground">
                  Connected {formatDateTime(connection.connectedAt)}
                </p>
                <p className="mt-1 text-xs text-muted-foreground">
                  {connection.lastReadAt ? `Last read ${formatDateTime(connection.lastReadAt)}` : "Not read yet"}
                </p>
                {connection.lastReadError ? (
                  <p className="mt-1 text-xs text-destructive">Last read failed: {connection.lastReadError}</p>
                ) : null}
              </>
            ) : (
              <p className="text-muted-foreground">Not connected.</p>
            )}
          </div>

          {connection ? (
            <div className="flex shrink-0 gap-2">
              <Button variant="destructive" size="sm" onClick={handleDisconnect} disabled={disconnecting}>
                {disconnecting ? <Loader2 className="size-4 animate-spin" /> : null}
                Disconnect
              </Button>
            </div>
          ) : (
            <Button size="sm" render={<a href="/api/gmail/google/connect" />}>
              Connect Gmail
            </Button>
          )}
        </CardContent>
      </Card>

      {connection && !canReply ? (
        <p className="text-xs text-muted-foreground">
          Reply isn&apos;t enabled for this connection — disconnect and reconnect to grant it.
        </p>
      ) : null}

      {connection ? (
        <p className="text-xs text-muted-foreground">
          You can also revoke access any time from your{" "}
          <a
            href="https://myaccount.google.com/permissions"
            target="_blank"
            rel="noopener noreferrer"
            className="underline"
          >
            Google account permissions
          </a>
          .
        </p>
      ) : null}
    </div>
  );
}
