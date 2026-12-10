import { Folder } from "lucide-react";

import { CopyButton } from "@/components/ops/backups/copy-button";
import { DriveLink } from "@/components/ops/backups/ui-bits";
import { Card } from "@/components/ui/card";
import type { BackupDashboardData } from "@/lib/drive/dashboard-types";
import { KEEP_DAILY, KEEP_MONTHLY } from "@/lib/drive/retention";

const NO_LINK = "The link could not be made because the folder ID in the setting looks wrong. It should be only the ID, the part after folders/ in the Drive address.";

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-1 gap-0.5 border-t py-2.5 first:border-t-0 @min-[600px]/where:grid-cols-[132px_minmax(0,1fr)] @min-[600px]/where:gap-3">
      <dt className="text-xs leading-4 font-medium text-muted-foreground @min-[600px]/where:pt-0.5">{label}</dt>
      <dd className="min-w-0 text-sm leading-5">{children}</dd>
    </div>
  );
}

const HELP = "mt-0.5 text-[0.78rem] leading-[18px] text-muted-foreground";

function Vault({ name, url, label }: { name: string; url: string | null; label: string }) {
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
      <span className="inline-flex min-w-0 items-center gap-2 font-semibold">
        <Folder className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        {name}
      </span>
      {url ? <DriveLink url={url} name={label} variant="text" label="Open in Google Drive" title="Opens this folder in Google Drive, in a new tab" /> : <span className="text-[0.78rem] text-muted-foreground">{NO_LINK}</span>}
    </div>
  );
}

/** "Where it lives": the Drive folder links, the backup account to share the Drive with, and how long copies are kept. */
export function WhereCard({ where }: { where: BackupDashboardData["where"] }) {
  return (
    <Card role="region" aria-labelledby="where-title" className="@container/where gap-0 py-0">
      <h2 id="where-title" className="px-4 pt-4 text-sm leading-5 font-semibold">
        Where it lives
      </h2>
      <dl className="px-4 pt-2 pb-1">
        <Row label="Drive folder">
          <Vault name="Backup vault" url={where.driveUrl} label="backup vault folder" />
        </Row>
        {where.mirrorFolderId !== null ? (
          <Row label="Second vault">
            <Vault name="Second copy, other Google account" url={where.mirrorDriveUrl} label="second vault folder" />
          </Row>
        ) : null}
        <Row label="Backup account">
          {where.serviceAccountEmail ? (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <code className="min-w-0 rounded-sm bg-muted px-2 py-0.5 font-mono text-xs leading-5 break-words">{where.serviceAccountEmail}</code>
                <CopyButton text={where.serviceAccountEmail} what="the backup account e-mail" />
              </div>
              <p className={HELP}>The app&apos;s own Google account (a service account). The Drive must be shared with this email, or the backup cannot save anything.</p>
            </>
          ) : (
            <p className={HELP}>The app could not read the backup account&apos;s e-mail from its sign-in key.</p>
          )}
        </Row>
        <Row label="How long it keeps copies">
          <p>
            Keeps the last {KEEP_DAILY} days plus {KEEP_MONTHLY} monthly copies
          </p>
          <p className={HELP}>Older copies go to the Drive trash first, so they can still be recovered for a while.</p>
        </Row>
        <Row label="When it runs">Every night, on its own</Row>
      </dl>
    </Card>
  );
}
