import { bannerCopy } from "@/components/ops/backups/banner-copy";
import { HealthBanner } from "@/components/ops/backups/banner";
import { BackupNowHeader } from "@/components/ops/backups/backup-now";
import { Callout } from "@/components/ops/backups/callout";
import { LayersCard } from "@/components/ops/backups/layers-card";
import { MonthsCard } from "@/components/ops/backups/months-card";
import { RefreshButton } from "@/components/ops/backups/refresh-button";
import { RestoreProvider } from "@/components/ops/backups/restore-provider";
import { RunsList } from "@/components/ops/backups/runs-list";
import { SetupCard } from "@/components/ops/backups/setup-card";
import { Tiles } from "@/components/ops/backups/tiles";
import { WhereCard } from "@/components/ops/backups/where-card";
import { NOT_SET_UP_LAYERS } from "@/lib/drive/dashboard-layers";
import type { BackupDashboard } from "@/lib/drive/dashboard-types";

/**
 * The whole Backups page for one BackupDashboard (see src/lib/drive/dashboard-types.ts). A server component: it
 * draws what it is given and nothing else, so no key, setting value or error text can reach it. Only the pieces that
 * need a click (Back up now, the restore dialog, Show all, Copy, Refresh) are client components.
 * Order, as in the approved mockup: title and Back up now, the health banner, the four numbers, how your data is
 * protected, the list of backups, then where it lives beside the monthly copies.
 */
export function BackupsView({ dashboard }: { dashboard: BackupDashboard }) {
  const copy = bannerCopy(dashboard);

  const header = (
    <BackupNowHeader disabled={!dashboard.configured}>
      <div>
        <h1 className="text-xl leading-7 font-semibold">Backups</h1>
        <p className="text-sm leading-5 text-muted-foreground">A daily copy of everything in the app, kept in Google Drive.</p>
      </div>
    </BackupNowHeader>
  );

  return (
    <div className="@container/page mx-auto grid w-full max-w-5xl grid-cols-[minmax(0,1fr)] gap-4">
      {header}
      <HealthBanner copy={copy} action={dashboard.configured && dashboard.loadError !== null ? <RefreshButton label="Refresh" /> : undefined} />

      {!dashboard.configured ? (
        <>
          <SetupCard missing={dashboard.missing} email={dashboard.serviceAccountEmail} />
          <LayersCard layers={NOT_SET_UP_LAYERS} notSetUp />
          <RunsList rows={[]} keptUnreadable={[]} setupPending />
        </>
      ) : dashboard.loadError !== null ? null : (
        <RestoreProvider scratchReady={dashboard.scratchRestoreReady}>
          {dashboard.encryptionKeyMissing ? (
            <Callout title="Your backups are not locked.">
              The lock key is not set, so anyone who can open the Drive can read them. Add the key as the setting BACKUP_ENCRYPTION_KEY in Vercel, then redeploy. The next backup will be locked.
            </Callout>
          ) : null}
          <Tiles data={dashboard} />
          <LayersCard layers={dashboard.layers} notSetUp={false} />
          <RunsList rows={dashboard.rows} keptUnreadable={dashboard.keptUnreadable} folderUrl={dashboard.where.driveUrl} />
          <div className="grid items-start gap-4 @min-[760px]/page:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)]">
            <WhereCard where={dashboard.where} />
            <MonthsCard months={dashboard.monthly} />
          </div>
        </RestoreProvider>
      )}
    </div>
  );
}
