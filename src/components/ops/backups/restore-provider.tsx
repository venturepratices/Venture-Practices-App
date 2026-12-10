"use client";

import { ArchiveRestore } from "lucide-react";
import { createContext, useCallback, useContext, useRef, useState } from "react";

import { RestoreDialog } from "@/components/ops/backups/restore-dialog";
import { formatBytes, formatMonthShort, formatRunDate } from "@/components/ops/backups/format";
import { LINK_COLOR, TOUCH_TALL } from "@/components/ops/backups/ui-bits";
import { Button } from "@/components/ui/button";
import type { BackupRunRow } from "@/lib/drive/dashboard-types";
import { cn } from "@/lib/utils";

/**
 * One restore dialog for the whole page. The runs list, the phone cards and the monthly chips each hold a
 * RestoreButton; pressing one opens the dialog for that backup. The dialog is mounted anew for each opening.
 */

type Opener = (run: BackupRunRow, trigger: HTMLElement | null) => void;
const RestoreContext = createContext<Opener | null>(null);

export function RestoreProvider({ scratchReady, children }: { scratchReady: boolean; children: React.ReactNode }) {
  const [run, setRun] = useState<BackupRunRow | null>(null);
  const [open, setOpen] = useState(false);
  const [session, setSession] = useState(0);
  const [busy, setBusy] = useState(false);
  const trigger = useRef<HTMLElement | null>(null);

  const openFor = useCallback<Opener>((next, from) => {
    trigger.current = from;
    setRun(next);
    setSession((n) => n + 1);
    setOpen(true);
  }, []);

  return (
    <RestoreContext value={openFor}>
      {children}
      {run ? <RestoreDialog key={session} run={run} open={open} onOpenChange={setOpen} scratchReady={scratchReady} busy={busy} onBusyChange={setBusy} returnFocusTo={trigger} /> : null}
    </RestoreContext>
  );
}

function useOpener(): Opener {
  const opener = useContext(RestoreContext);
  if (!opener) throw new Error("RestoreButton must be inside RestoreProvider");
  return opener;
}

/** The label a screen reader hears: which backup it will open. */
function whichBackup(run: BackupRunRow): string {
  return run.kind === "monthly" ? `${formatMonthShort(run.runId)} monthly copy` : formatRunDate(run.runId);
}

/** "Restore from this backup" in the table, full width on a phone card. */
export function RestoreButton({ run, layout }: { run: BackupRunRow; layout: "table" | "card" }) {
  const open = useOpener();
  const card = layout === "card";
  return (
    <Button
      type="button"
      variant={card ? "outline" : "ghost"}
      size="sm"
      className={cn(TOUCH_TALL, card ? "w-full max-md:text-sm" : cn("max-md:text-sm", LINK_COLOR))}
      aria-label={`Restore from this backup, ${whichBackup(run)}`}
      onClick={(event) => open(run, event.currentTarget)}
    >
      <ArchiveRestore aria-hidden="true" />
      {card ? (
        <span>Restore from this backup</span>
      ) : (
        <>
          <span className="hidden @min-[940px]/runs:inline">Restore from this backup</span>
          <span className="@min-[940px]/runs:hidden">Restore</span>
        </>
      )}
    </Button>
  );
}

/** A monthly copy as a button: its month and size. Opens the same dialog. */
export function MonthButton({ run }: { run: BackupRunRow }) {
  const open = useOpener();
  return (
    <button
      type="button"
      aria-label={`Open the ${whichBackup(run)} to check or restore it`}
      onClick={(event) => open(run, event.currentTarget)}
      className="flex min-h-11 min-w-0 flex-1 flex-col items-start justify-center rounded-l-lg px-2.5 py-1.5 text-left outline-none transition-colors duration-100 ease-out focus-visible:ring-3 focus-visible:ring-ring/50 active:scale-[0.97] pointer-fine:hover:bg-accent"
    >
      <b className="text-[0.8125rem] leading-[18px] font-semibold">{formatMonthShort(run.runId)}</b>
      <span className="text-xs leading-4 text-muted-foreground tabular-nums">{formatBytes(run.totalBytes)}</span>
    </button>
  );
}
