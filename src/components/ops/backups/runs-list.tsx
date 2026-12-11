"use client";

import { ChevronDown, ChevronUp, DatabaseBackup, TriangleAlert } from "lucide-react";
import { useState } from "react";

import { formatBytes, formatNumber, plural } from "@/components/ops/backups/format";
import { RestoreButton } from "@/components/ops/backups/restore-provider";
import { CheckMark, Chip, LockMark, RunDate, SecondCopyMark, StatusPill, canRestore, nothingToRestoreNote, statusNote } from "@/components/ops/backups/run-bits";
import { DriveLink, LINK_COLOR } from "@/components/ops/backups/ui-bits";
import type { BackupRunRow } from "@/lib/drive/dashboard-types";
import { cn } from "@/lib/utils";

/**
 * "Last 30 backups": a table where there is room, a stack of cards where there is not (decided by the width of
 * this block, not the screen, so it also works beside the sidebar). Shows the newest 8, with a button for all.
 * Every row, whatever its status, links to its own folder in Google Drive.
 */

const FIRST = 8;

const TH = "bg-muted/45 px-3 py-2 text-left text-xs leading-4 font-medium whitespace-nowrap text-muted-foreground first:pl-4 last:pr-4";
const TD = "border-b px-3 py-2.5 align-middle first:pl-4 last:pr-4";

function CountCell({ value, run }: { value: number; run: BackupRunRow }) {
  return <td className={cn(TD, "text-right whitespace-nowrap tabular-nums")}>{run.status === "unfinished" || run.status === "unreadable" ? <span className="text-muted-foreground">-</span> : formatNumber(value)}</td>;
}

function TableRow({ run }: { run: BackupRunRow }) {
  const note = statusNote(run);
  const empty = !canRestore(run);
  return (
    <tr className="pointer-fine:hover:[&>td]:bg-muted/35 last:[&>td]:border-b-0">
      <td className={TD}>
        <RunDate run={run} />
      </td>
      <td className={TD}>
        <StatusPill run={run} />
        {note ? <span className="mt-0.5 block text-xs leading-4 text-muted-foreground">{note}</span> : null}
      </td>
      <td className={cn(TD, "text-right whitespace-nowrap tabular-nums")}>{empty ? <span className="text-muted-foreground">-</span> : formatBytes(run.totalBytes)}</td>
      <CountCell value={run.records} run={run} />
      <CountCell value={run.files} run={run} />
      <td className={cn(TD, "px-1.5 text-center")}>
        <CheckMark checkOk={run.checkOk} />
      </td>
      <td className={cn(TD, "px-1.5 text-center")}>
        <LockMark run={run} />
      </td>
      <td className={cn(TD, "px-1.5 text-center")}>
        <SecondCopyMark run={run} />
      </td>
      <td className={cn(TD, "text-right whitespace-nowrap")}>
        <DriveLink url={run.driveUrl} name={`${run.runId} backup folder`} className="mr-1" />
        {empty ? <span className="text-[0.8rem] text-muted-foreground">Nothing to restore</span> : <RestoreButton run={run} layout="table" />}
      </td>
    </tr>
  );
}

function RunCard({ run }: { run: BackupRunRow }) {
  const restorable = canRestore(run);
  return (
    <li className={cn("border-b px-4 py-3 last:border-b-0", "@max-[819px]/runs:rounded-xl @max-[819px]/runs:border @max-[819px]/runs:bg-card @max-[819px]/runs:shadow-sm")}>
      <div className="flex items-center justify-between gap-2">
        <RunDate run={run} stacked />
        <StatusPill run={run} />
      </div>
      {restorable ? (
        <>
          <dl className="mt-2.5 grid grid-cols-3 gap-2">
            {[
              ["Size", formatBytes(run.totalBytes)],
              ["Records", formatNumber(run.records)],
              ["Files", formatNumber(run.files)],
            ].map(([label, value]) => (
              <div key={label}>
                <dt className="text-xs leading-4 text-muted-foreground">{label}</dt>
                <dd className="font-medium tabular-nums">{value}</dd>
              </div>
            ))}
          </dl>
          {run.skippedFiles > 0 ? <p className="mt-2 text-xs leading-4 text-muted-foreground">{plural(run.skippedFiles, "file")} left out</p> : null}
          <div className="mt-2.5 flex flex-wrap gap-1.5">
            {run.checkOk === false ? (
              <Chip on={false} mark="check-problem" yes="" no="" warnLabel="The last check found a problem" />
            ) : (
              <Chip on={run.checkOk === true} mark="checked" yes="Checked" no="Not checked" />
            )}
            <Chip on={run.locked} mark="locked" yes="Locked" no="Not locked" />
            <Chip on={run.onSecondCopy} mark="second" yes="Second copy" no="No second copy" />
          </div>
          <div className="mt-2.5">
            <RestoreButton run={run} layout="card" />
          </div>
        </>
      ) : (
        <p className="mt-2 text-xs leading-4 text-muted-foreground">{nothingToRestoreNote(run)}</p>
      )}
      <DriveLink url={run.driveUrl} name={`${run.runId} backup folder`} variant="block" className="mt-1.5" />
    </li>
  );
}

export function RunsList({
  rows,
  keptUnreadable,
  folderUrl = null,
  setupPending = false,
}: {
  rows: BackupRunRow[];
  keptUnreadable: string[];
  /** The main backup folder in Google Drive (where.driveUrl). Null: there is no link, so nothing says "open" it. */
  folderUrl?: string | null;
  setupPending?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const shown = expanded ? rows : rows.slice(0, FIRST);
  const empty = rows.length === 0;

  return (
    <section aria-labelledby="runs-title" className="@container/runs">
      <div className={cn("overflow-hidden rounded-xl bg-card shadow-sm ring-1 ring-foreground/10", !empty && "@max-[819px]/runs:overflow-visible @max-[819px]/runs:bg-transparent @max-[819px]/runs:shadow-none @max-[819px]/runs:ring-0")}>
        <div className={cn("flex items-baseline justify-between gap-3 border-b p-4", !empty && "@max-[819px]/runs:border-b-0 @max-[819px]/runs:px-0.5 @max-[819px]/runs:pt-0 @max-[819px]/runs:pb-2.5")}>
          <h2 id="runs-title" className="text-sm leading-5 font-semibold">
            Last 30 backups
          </h2>
          {empty ? null : <p className="text-xs leading-4 text-muted-foreground tabular-nums">Showing {shown.length} of {rows.length}</p>}
        </div>

        {empty ? (
          <div className="flex flex-col items-center gap-1.5 px-4 py-10 text-center">
            <DatabaseBackup className="mb-1 size-8 text-muted-foreground/55" aria-hidden="true" />
            <b className="font-medium">No backups yet</b>
            <p className="max-w-sm text-muted-foreground">{setupPending ? "Your first backup will show up here once the 3 steps above are done." : "Your first backup will show up here once it has run. Press Back up now to start one."}</p>
          </div>
        ) : (
          <div id="runs-body">
            <table className={cn("hidden w-full border-collapse text-sm", "@min-[820px]/runs:table")}>
              <thead>
                <tr className="border-b">
                  <th scope="col" className={TH}>Date</th>
                  <th scope="col" className={TH}>Status</th>
                  <th scope="col" className={cn(TH, "text-right")}>Size</th>
                  <th scope="col" className={cn(TH, "text-right")}>Records</th>
                  <th scope="col" className={cn(TH, "text-right")}>Files</th>
                  <th scope="col" className={cn(TH, "px-1.5 text-center")}>Checked</th>
                  <th scope="col" className={cn(TH, "px-1.5 text-center")}>Locked</th>
                  <th scope="col" className={cn(TH, "px-1.5 text-center")}>Second copy</th>
                  <th scope="col" className={TH}>
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {shown.map((run) => (
                  <TableRow key={run.runId} run={run} />
                ))}
              </tbody>
            </table>
            <ul className={cn("grid", "@min-[820px]/runs:hidden", "@max-[819px]/runs:gap-2")}>
              {shown.map((run) => (
                <RunCard key={run.runId} run={run} />
              ))}
            </ul>
          </div>
        )}

        {rows.length > FIRST ? (
          <button
            type="button"
            aria-expanded={expanded}
            aria-controls="runs-body"
            onClick={() => setExpanded((open) => !open)}
            className={cn(
              "flex min-h-11 w-full items-center justify-center gap-1.5 border-t bg-muted/30 text-[0.8125rem] font-semibold transition-colors duration-100 ease-out outline-none focus-visible:ring-3 focus-visible:ring-inset focus-visible:ring-ring/50 pointer-fine:hover:bg-accent",
              LINK_COLOR,
              "@max-[819px]/runs:mt-2 @max-[819px]/runs:rounded-xl @max-[819px]/runs:border @max-[819px]/runs:bg-card @max-[819px]/runs:shadow-sm"
            )}
          >
            {expanded ? "Show fewer" : `Show all ${rows.length}`}
            {expanded ? <ChevronUp className="size-4" aria-hidden="true" /> : <ChevronDown className="size-4" aria-hidden="true" />}
          </button>
        ) : null}
      </div>

      {keptUnreadable.length > 0 ? (
        <p className="mt-3 flex gap-2 text-[0.8125rem] leading-5 text-muted-foreground">
          <TriangleAlert className="mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden="true" />
          <span>
            {plural(keptUnreadable.length, "backup folder")} could not be read: {keptUnreadable.join(", ")}. They are kept and never cleaned up.
            {folderUrl ? (
              <>
                {" "}
                <DriveLink url={folderUrl} name="backup folder" variant="text" label="Open the backup folder in Drive" className="text-[0.8125rem]" />
              </>
            ) : null}
          </span>
        </p>
      ) : null}
      <p className="mt-3 text-xs leading-4 text-muted-foreground">Backups are dated by their UTC day, and times are UTC.</p>
    </section>
  );
}
