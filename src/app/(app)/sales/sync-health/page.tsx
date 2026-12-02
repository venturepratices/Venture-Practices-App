import { notFound } from "next/navigation";

import { MUTED_TONE } from "@/components/sales/sales-pills";
import { SyncHealthControls } from "@/components/sales/sync-health-controls";
import { requireSalesPage } from "@/lib/sales/page-gate";
import { loadSyncHealth } from "@/lib/sales/sync-health";
import { cn } from "@/lib/utils";

export const dynamic = "force-dynamic";

const CARD = "rounded-[12px] border bg-card shadow-sm";

const STATUS_STYLE: Record<string, string> = {
  pending: MUTED_TONE,
  in_flight: MUTED_TONE,
  succeeded: "bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-200",
  failed: "bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-200",
  skipped: "bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-200",
};

function Stat({ label, value }: { label: string; value: number }) {
  return (
    <div className={cn(CARD, "p-3")}>
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className="text-2xl font-semibold tabular-nums">{value}</p>
    </div>
  );
}

function when(iso: string): string {
  return new Date(iso).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

// Admin-only. Reads the sync outbox and its settings; sends nothing to HighLevel.
export default async function SyncHealthPage() {
  const actor = await requireSalesPage();
  if (!actor.isAdmin) notFound();

  const { counters, rows, config } = await loadSyncHealth();
  const mapped = config.counts;

  return (
    <div className="mx-auto w-full max-w-5xl space-y-4 p-4">
      <div>
        <h1 className="text-xl font-semibold">HighLevel sync</h1>
        <p className="text-sm text-muted-foreground">Changes made in Sales and where they are on the way to HighLevel.</p>
      </div>

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Stat label="Waiting" value={counters.pending} />
        <Stat label="Sent today" value={counters.succeededToday} />
        <Stat label="Failed" value={counters.failed} />
        <Stat label="Skipped" value={counters.skipped} />
      </div>

      <div className={cn(CARD, "space-y-2 p-4 text-sm")}>
        <h2 className="text-sm font-semibold">Settings</h2>
        <dl className="grid grid-cols-1 gap-x-6 gap-y-1 sm:grid-cols-2">
          <div className="flex justify-between gap-3">
            <dt className="text-muted-foreground">Sync switch</dt>
            <dd>{config.enabled ? "On" : "Off"}</dd>
          </div>
          <div className="flex justify-between gap-3">
            <dt className="text-muted-foreground">Paused</dt>
            <dd>{config.pausedAt ? `Since ${when(config.pausedAt)}` : "No"}</dd>
          </div>
          <div className="flex justify-between gap-3">
            <dt className="text-muted-foreground">Token set</dt>
            <dd>{config.tokenPresent ? "Yes" : "No"}</dd>
          </div>
          <div className="flex justify-between gap-3">
            <dt className="text-muted-foreground">Location</dt>
            <dd className="truncate">{config.locationId ?? "Not set"}</dd>
          </div>
          <div className="flex justify-between gap-3">
            <dt className="text-muted-foreground">Pipelines mapped</dt>
            <dd>{mapped.pipelines}</dd>
          </div>
          <div className="flex justify-between gap-3">
            <dt className="text-muted-foreground">Stages mapped</dt>
            <dd>{mapped.stages}</dd>
          </div>
          <div className="flex justify-between gap-3">
            <dt className="text-muted-foreground">Lost reasons mapped</dt>
            <dd>{mapped.lostReasons}</dd>
          </div>
          <div className="flex justify-between gap-3">
            <dt className="text-muted-foreground">Custom fields mapped</dt>
            <dd>{mapped.customFields}</dd>
          </div>
          <div className="flex justify-between gap-3">
            <dt className="text-muted-foreground">Archived tag</dt>
            <dd>{config.tagForArchived}</dd>
          </div>
        </dl>
      </div>

      <SyncHealthControls paused={config.paused} failed={counters.failed} />

      <div className={cn(CARD, "overflow-hidden")}>
        <h2 className="border-b p-4 text-sm font-semibold">Last 50 changes</h2>
        {rows.length === 0 ? (
          <p className="p-4 text-sm text-muted-foreground">Nothing queued yet.</p>
        ) : (
          <ul className="divide-y">
            {rows.map((row) => (
              <li key={row.id} className="space-y-1 p-3 text-sm">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                  <span className="font-medium">{row.kind}</span>
                  <span
                    className={cn(
                      "rounded-full px-2 py-0.5 text-xs",
                      STATUS_STYLE[row.status] ?? STATUS_STYLE.pending,
                    )}
                  >
                    {row.status.replace("_", " ")}
                  </span>
                  <span className="text-xs text-muted-foreground">
                    {row.attempts} {row.attempts === 1 ? "try" : "tries"}
                  </span>
                  <span className="ml-auto text-xs text-muted-foreground">{when(row.createdAt)}</span>
                </div>
                <p className="truncate text-xs text-muted-foreground">
                  {row.entityType} {row.entityId}
                </p>
                {row.lastError ? <p className="break-words text-xs text-destructive">{row.lastError}</p> : null}
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
