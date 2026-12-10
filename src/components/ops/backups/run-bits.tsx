import { Lock } from "lucide-react";

import { formatRunDate, formatTimeUtc, plural } from "@/components/ops/backups/format";
import { CheckMark, Dash, Pill, Tick, type Tone } from "@/components/ops/backups/ui-bits";
import type { BackupRunRow } from "@/lib/drive/dashboard-types";
import { cn } from "@/lib/utils";

/** The small pieces one backup row is made of, for both the table and the phone cards. */

/** Only a backup with a readable record can be checked or restored from. */
export function canRestore(run: BackupRunRow): boolean {
  return run.status === "complete" || run.status === "partial";
}

const STATUS: Record<BackupRunRow["status"], { tone: Tone; label: string }> = {
  complete: { tone: "ok", label: "Complete" },
  partial: { tone: "warn", label: "Partial" },
  unfinished: { tone: "bad", label: "Not finished" },
  unreadable: { tone: "bad", label: "Cannot be read" },
};

export function StatusPill({ run }: { run: BackupRunRow }) {
  const { tone, label } = STATUS[run.status];
  return <Pill tone={tone}>{label}</Pill>;
}

/** One short line under the status, or null. The number of files left out is a count: no names ever reach the page. */
export function statusNote(run: BackupRunRow): string | null {
  if (run.skippedFiles > 0) return `${plural(run.skippedFiles, "file")} left out`;
  if (run.status === "unfinished") return "Stopped part way";
  if (run.status === "unreadable") return "Kept, never cleaned up";
  return null;
}

/** The longer sentence a phone card shows for a backup nothing can be restored from. */
export function nothingToRestoreNote(run: BackupRunRow): string {
  return run.status === "unreadable"
    ? "This backup's record could not be read. It is kept and never cleaned up. Nothing can be restored from it here."
    : "Stopped part way. Nothing to restore from this one.";
}

export function RunDate({ run, stacked }: { run: BackupRunRow; stacked?: boolean }) {
  const time = formatTimeUtc(run.completedAt);
  return (
    <span className={cn("flex flex-col", !stacked && "leading-5")}>
      <b className="font-semibold whitespace-nowrap">{formatRunDate(run.runId)}</b>
      {time ? <span className="text-xs leading-4 whitespace-nowrap text-muted-foreground">{time} UTC</span> : null}
    </span>
  );
}

export function LockMark({ run }: { run: BackupRunRow }) {
  return run.locked ? <Tick mark="locked" label="Locked" icon={Lock} /> : <Dash label="Not locked" />;
}

export function SecondCopyMark({ run }: { run: BackupRunRow }) {
  return run.onSecondCopy ? <Tick mark="second" label="Second copy is in the other Google account" /> : <Dash label="No second copy" />;
}

export { CheckMark };

/** A labelled fact on a phone card: a tick or dash with words, so it does not rely on colour or an icon alone. */
export function Chip({ on, mark, icon, yes, no, warnLabel }: { on: boolean; mark: string; icon?: React.ComponentProps<typeof Tick>["icon"]; yes: string; no: string; warnLabel?: string }) {
  if (warnLabel) {
    return (
      <span data-mark="check-problem" className="inline-flex items-center gap-1 rounded-full border border-amber-500/50 px-2 py-0.5 text-xs leading-4 whitespace-nowrap text-amber-800 dark:text-amber-300">
        {warnLabel}
      </span>
    );
  }
  return (
    <span className={cn("inline-flex items-center gap-1 rounded-full border py-0.5 pr-2 pl-1.5 text-xs leading-4 whitespace-nowrap", on ? "font-medium text-foreground" : "text-muted-foreground")}>
      {on ? <Tick mark={mark} label={yes} icon={icon} size={14} /> : <span aria-hidden="true">-</span>}
      {on ? <span aria-hidden="true">{yes}</span> : <span>{no}</span>}
    </span>
  );
}
