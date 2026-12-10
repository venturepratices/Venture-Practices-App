import { Info, LoaderCircle, Lock, Play, ShieldCheck, X } from "lucide-react";
import { useEffect, useRef } from "react";

import { formatBytes, formatMonthLong, formatRunDate, formatTimeUtc, plural } from "@/components/ops/backups/format";
import { BusyPanel, OutcomePanel, ReplacePanel, RunningPanel } from "@/components/ops/backups/restore-panels";
import type { Outcome } from "@/components/ops/backups/safe-actions";
import { DriveLink, TOUCH_TALL } from "@/components/ops/backups/ui-bits";
import { Button } from "@/components/ui/button";
import type { BackupRunRow } from "@/lib/drive/dashboard-types";
import { cn } from "@/lib/utils";

/**
 * Everything inside the restore dialog, drawn from props only (the dialog keeps the state and makes the calls),
 * so each state can be drawn and tested without a browser. Three choices, as in the approved mockup: check the
 * backup, test a restore into the practice database, and Replace live data, which only shows steps and a command.
 */

export type RestoreChoice = "check" | "practice" | "replace";
export type RestorePhase = "idle" | "running" | "done";

export type RestoreBodyProps = {
  run: BackupRunRow;
  /** A practice database is set up and safe to use. */
  scratchReady: boolean;
  choice: RestoreChoice;
  phase: RestorePhase;
  outcome: Outcome | null;
  /** Another check or practice restore (from an earlier opening of this dialog) is still running. */
  busyElsewhere: boolean;
  onChoice: (choice: RestoreChoice) => void;
  onConfirm: () => void;
  onClose: () => void;
};

export const TITLE_ID = "restore-title";
export const DESCRIPTION_ID = "restore-desc";
export const FIRST_CHOICE_ID = "restore-choice-check";

function describe(run: BackupRunRow): { name: string; desc: string } {
  if (run.kind === "monthly") {
    return { name: `${run.runId} monthly copy folder`, desc: `Monthly copy for ${formatMonthLong(run.runId)}. The first backup of that month.` };
  }
  const time = formatTimeUtc(run.completedAt);
  return { name: `${run.runId} backup folder`, desc: `Backup from ${formatRunDate(run.runId)}${time ? ` at ${time} UTC` : ""}.` };
}

const FACT = "inline-flex items-center gap-1 rounded-full bg-muted px-2.5 py-0.5 text-xs leading-5 font-medium text-slate-600 tabular-nums dark:text-slate-400";

function Facts({ run }: { run: BackupRunRow }) {
  return (
    <div className="flex flex-wrap gap-1.5">
      <span className={FACT}>{formatBytes(run.totalBytes)}</span>
      <span className={FACT}>{plural(run.records, "record")}</span>
      <span className={FACT}>{plural(run.files, "file")}</span>
      {run.locked ? (
        <span className={cn(FACT, "bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-200")}>
          <Lock className="size-3" aria-hidden="true" />
          Locked
        </span>
      ) : null}
      {run.status === "partial" && run.skippedFiles > 0 ? (
        <span className={cn(FACT, "bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-200")}>{plural(run.skippedFiles, "file")} left out</span>
      ) : null}
    </div>
  );
}

type ChoiceProps = {
  id: string;
  value: RestoreChoice;
  checked: boolean;
  disabled?: boolean;
  onChoice: (choice: RestoreChoice) => void;
  title: string;
  desc: string;
  tag: string;
  tagTone: "ok" | "bad";
  describedBy?: string;
  children?: React.ReactNode;
};

function Choice({ id, value, checked, disabled, onChoice, title, desc, tag, tagTone, describedBy, children }: ChoiceProps) {
  return (
    <label
      htmlFor={id}
      className={cn(
        "relative grid cursor-pointer grid-cols-[20px_minmax(0,1fr)] gap-x-3 gap-y-1 rounded-lg border bg-background p-3 transition-[border-color,background-color,box-shadow] duration-100 ease-out motion-reduce:transition-none dark:bg-white/3",
        "has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-ring",
        !disabled && !checked && "pointer-fine:hover:border-primary/45",
        checked && "border-primary bg-accent shadow-[inset_0_0_0_1px_var(--primary)]",
        disabled && "cursor-not-allowed border-dashed bg-muted/45"
      )}
    >
      <input
        id={id}
        type="radio"
        name="restore-choice"
        value={value}
        checked={checked}
        disabled={disabled}
        aria-describedby={describedBy}
        onChange={() => onChoice(value)}
        className="absolute inset-0 size-full cursor-pointer opacity-0 disabled:cursor-not-allowed"
      />
      <span aria-hidden="true" className={cn("row-span-2 mt-px flex size-5 items-center justify-center self-start rounded-full border-2 border-input transition-colors duration-100 dark:border-white/30", checked && "border-primary", disabled && "opacity-50")}>
        <span className={cn("size-2.5 rounded-full bg-primary transition-transform duration-150 ease-out motion-reduce:transition-none", checked ? "scale-100" : "scale-0")} />
      </span>
      <span className={cn("min-w-0", disabled && "opacity-60")}>
        <b className="block text-sm leading-5 font-semibold">{title}</b>
        <span className={cn("mt-0.5 block text-[0.8125rem] leading-[19px]", checked ? "text-accent-foreground/80" : "text-muted-foreground")}>{desc}</span>
        <span
          className={cn(
            "mt-1.5 inline-flex w-fit items-center rounded-full px-2 py-0.5 text-xs leading-4 font-semibold",
            tagTone === "ok" ? "bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-200" : "bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-200"
          )}
        >
          {tag}
        </span>
      </span>
      {children}
    </label>
  );
}

export function RestoreDialogBody({ run, scratchReady, choice, phase, outcome, busyElsewhere, onChoice, onConfirm, onClose }: RestoreBodyProps) {
  const { name, desc } = describe(run);
  const running = phase === "running";
  const replace = choice === "replace";
  const label =
    choice === "check" ? (running ? "Checking..." : "Check this backup") : running ? "Restoring..." : "Run practice restore";
  const ConfirmIcon = running ? LoaderCircle : choice === "check" ? ShieldCheck : Play;
  // The button that was pressed is gone (or disabled) once a result is in: move focus to Done so a keyboard user is not left on the page behind.
  const done = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (phase === "done") done.current?.focus();
  }, [phase]);

  return (
    <>
      <header className="grid gap-1.5 pr-8">
        <h2 id={TITLE_ID} className="font-heading text-base leading-5 font-medium">
          Restore from this backup
        </h2>
        <p id={DESCRIPTION_ID} className="text-sm text-muted-foreground">
          {desc}
        </p>
        <DriveLink url={run.driveUrl} name={name} variant="text" className="w-fit" />
      </header>
      <Facts run={run} />

      <fieldset className="grid min-w-0 gap-2" disabled={running}>
        <legend className="sr-only">What do you want to do?</legend>
        <Choice
          id={FIRST_CHOICE_ID}
          value="check"
          checked={choice === "check"}
          onChoice={onChoice}
          title="Check that this backup is intact"
          desc="Opens every saved record and file and makes sure nothing is damaged or missing."
          tag="Safe. Changes nothing."
          tagTone="ok"
        />
        <Choice
          id="restore-choice-practice"
          value="practice"
          checked={choice === "practice"}
          disabled={!scratchReady}
          onChoice={onChoice}
          title="Test a restore into the practice database"
          desc="Copies this backup into a throwaway database and compares every table."
          tag="Safe. Never touches live data."
          tagTone="ok"
          describedBy="restore-practice-note"
        >
          <span id="restore-practice-note" className="col-start-2 mt-1.5 flex gap-2 text-[0.8125rem] leading-[19px] text-foreground">
            <Info className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            {scratchReady ? (
              <span>
                <b className="font-semibold">Reset the scratch branch from its parent in Neon first</b>, so it has the app&apos;s current tables. Running this erases the practice database and refills it.
              </span>
            ) : (
              <span>
                <b className="font-semibold">Not available yet.</b> No practice database is set up. To turn it on, save a throwaway database&apos;s address as the setting{" "}
                <code className="rounded-sm bg-muted px-1.5 py-px font-mono text-[0.8rem] break-words">BACKUP_SCRATCH_DATABASE_URL</code>.
              </span>
            )}
          </span>
        </Choice>
        <Choice
          id="restore-choice-replace"
          value="replace"
          checked={replace}
          onChoice={onChoice}
          title="Replace live data"
          desc="Rebuild the whole app from this backup, as after a disaster."
          tag="Dangerous. Not done in the browser."
          tagTone="bad"
        />
      </fieldset>

      {replace ? <ReplacePanel run={run} /> : null}
      {/* The one live region for results. It is always rendered, so a screen reader already knows it when a result is
          added to it; while empty it is taken out of the layout (absolute, zero size) but never display: none. */}
      <div aria-live="polite" className="grid gap-2 empty:absolute">
        {!replace && phase === "running" ? <RunningPanel what={choice === "check" ? "check" : "practice"} /> : null}
        {!replace && phase === "done" && outcome ? <OutcomePanel run={run} outcome={outcome} /> : null}
        {!replace && phase === "idle" && busyElsewhere ? <BusyPanel /> : null}
      </div>

      <footer className="-mx-4 -mb-4 flex flex-col-reverse gap-2 rounded-b-xl border-t bg-muted/50 p-4 sm:flex-row sm:justify-end">
        {replace ? (
          <Button type="button" variant="outline" className={TOUCH_TALL} onClick={onClose}>
            Close
          </Button>
        ) : phase === "done" ? (
          <Button ref={done} type="button" className={TOUCH_TALL} onClick={onClose}>
            Done
          </Button>
        ) : (
          <>
            <Button type="button" variant="outline" className={TOUCH_TALL} onClick={onClose} disabled={running}>
              Cancel
            </Button>
            <Button id="confirmBtn" type="button" className={TOUCH_TALL} onClick={onConfirm} disabled={running || busyElsewhere} aria-busy={running}>
              <ConfirmIcon className={running ? "animate-spin motion-reduce:animate-none" : undefined} aria-hidden="true" />
              <span>{label}</span>
            </Button>
          </>
        )}
      </footer>

      <Button type="button" variant="ghost" size="icon" className="absolute top-2 right-2 max-md:size-11 pointer-coarse:size-11" aria-label="Close" onClick={onClose}>
        <X aria-hidden="true" />
      </Button>
    </>
  );
}
