"use client";

import { useRef, useState } from "react";

import { DESCRIPTION_ID, FIRST_CHOICE_ID, RestoreDialogBody, TITLE_ID, type RestoreChoice, type RestorePhase } from "@/components/ops/backups/restore-dialog-body";
import { checkBackupSafely, practiceRestoreSafely, type Outcome } from "@/components/ops/backups/safe-actions";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import type { BackupRunRow } from "@/lib/drive/dashboard-types";

/**
 * The restore dialog: a centred dialog on wide screens and a sheet from the bottom edge on phones. It keeps the
 * choice, the phase and the result, makes the two calls through safe-actions (so nothing an action throws is ever
 * shown), and hands the rest to RestoreDialogBody. Escape, a click outside and the close button all close it, focus
 * stays inside while it is open and goes back to the button that opened it. The page mounts a fresh one (new key)
 * for each opening, so an old result never shows up on a new backup.
 */

const PHONE_SHEET = [
  "max-sm:top-auto max-sm:bottom-0 max-sm:left-0 max-sm:max-h-[92dvh] max-sm:max-w-none max-sm:translate-x-0 max-sm:translate-y-0 max-sm:rounded-b-none",
  "max-sm:data-open:slide-in-from-bottom-10 max-sm:data-open:zoom-in-100 max-sm:data-closed:slide-out-to-bottom-10 max-sm:data-closed:zoom-out-100",
  "max-sm:pb-[max(1rem,env(safe-area-inset-bottom))]",
  // Reduced motion: keep the fade, drop the movement and the scaling.
  "motion-reduce:data-open:zoom-in-100! motion-reduce:data-closed:zoom-out-100! motion-reduce:data-open:slide-in-from-bottom-0! motion-reduce:data-closed:slide-out-to-bottom-0!",
].join(" ");

export function RestoreDialog({
  run,
  open,
  onOpenChange,
  scratchReady,
  busy,
  onBusyChange,
  returnFocusTo,
}: {
  run: BackupRunRow;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  scratchReady: boolean;
  /** A check or practice restore started from an earlier opening is still running. */
  busy: boolean;
  onBusyChange: (busy: boolean) => void;
  returnFocusTo: React.RefObject<HTMLElement | null>;
}) {
  const [choice, setChoice] = useState<RestoreChoice>("check");
  const [phase, setPhase] = useState<RestorePhase>("idle");
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const closed = useRef(false);

  function pick(next: RestoreChoice) {
    setChoice(next);
    setPhase("idle");
    setOutcome(null);
  }

  async function confirm() {
    if (phase === "running" || busy || choice === "replace") return;
    const which = choice;
    setPhase("running");
    setOutcome(null);
    onBusyChange(true);
    const result = which === "check" ? await checkBackupSafely(run.runId) : await practiceRestoreSafely(run.runId);
    onBusyChange(false);
    if (closed.current) return;
    setOutcome(result);
    setPhase("done");
  }

  function change(next: boolean) {
    if (!next) closed.current = true;
    onOpenChange(next);
  }

  return (
    <Dialog open={open} onOpenChange={change}>
      <DialogContent
        showCloseButton={false}
        aria-labelledby={TITLE_ID}
        aria-describedby={DESCRIPTION_ID}
        initialFocus={() => document.getElementById(FIRST_CHOICE_ID)}
        finalFocus={() => (returnFocusTo.current?.isConnected ? returnFocusTo.current : true)}
        className={`sm:max-w-lg ${PHONE_SHEET}`}
      >
        <RestoreDialogBody
          run={run}
          scratchReady={scratchReady}
          choice={choice}
          phase={phase}
          outcome={outcome}
          busyElsewhere={busy && phase !== "running"}
          onChoice={pick}
          onConfirm={confirm}
          onClose={() => change(false)}
        />
      </DialogContent>
    </Dialog>
  );
}
