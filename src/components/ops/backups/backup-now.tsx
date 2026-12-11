"use client";

import { Check, CloudUpload, Info, LoaderCircle, TriangleAlert, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { IDLE, buttonLabel, createBackupNow, type BackupNowState, type Notice } from "@/components/ops/backups/backup-now-machine";
import { RefreshButton } from "@/components/ops/backups/refresh-button";
import { FAILED, startBackupSafely } from "@/components/ops/backups/safe-actions";
import { TOUCH_TALL } from "@/components/ops/backups/ui-bits";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

/**
 * The page's title row with the Back up now button, and the notice that appears under it. The rules (off while it
 * asks and for 60 seconds, "started" never "done", one press one call) are in backup-now-machine.ts; this draws them.
 * The notice goes into a live region that is always on the page, so a screen reader hears it arrive.
 */
export function BackupNowHeader({ disabled, children }: { disabled: boolean; children: React.ReactNode }) {
  const [state, setState] = useState<BackupNowState>(IDLE);
  const machine = useRef<ReturnType<typeof createBackupNow> | null>(null);

  useEffect(() => {
    const created = createBackupNow({ start: startBackupSafely, failedMessage: FAILED.start, onChange: setState });
    machine.current = created;
    return () => {
      created.dispose();
      machine.current = null;
    };
  }, []);

  const busy = state.phase !== "idle";
  const Icon = state.phase === "asking" ? LoaderCircle : state.phase === "cooling" ? Check : CloudUpload;

  return (
    <>
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-3">
        {children}
        <Button
          type="button"
          className={cn(TOUCH_TALL, "max-md:w-full")}
          disabled={disabled || busy}
          aria-busy={state.phase === "asking"}
          title={disabled ? "Finish setup first" : undefined}
          onClick={() => void machine.current?.press()}
        >
          <Icon className={state.phase === "asking" ? "animate-spin motion-reduce:animate-none" : undefined} aria-hidden="true" />
          <span>{buttonLabel(state.phase)}</span>
        </Button>
      </div>
      {/* Always rendered (absolute and zero size while empty, never display: none) so the notice is announced when it is added. */}
      <div aria-live="polite" className="empty:absolute">
        {state.notice ? <StartedNotice notice={state.notice} working={state.phase === "cooling"} onDismiss={() => machine.current?.dismiss()} /> : null}
      </div>
    </>
  );
}

function StartedNotice({ notice, working, onDismiss }: { notice: Notice; working: boolean; onDismiss: () => void }) {
  const warn = notice.tone === "warn";
  const Icon = warn ? TriangleAlert : working ? LoaderCircle : Info;
  return (
    <div
      className={cn(
        "grid grid-cols-[20px_minmax(0,1fr)_auto] items-start gap-x-2.5 gap-y-2 rounded-xl border p-3 pr-2 shadow-sm",
        warn
          ? "border-status-warning-foreground/25 bg-status-warning text-status-warning-foreground"
          : "border-primary/35 bg-accent text-accent-foreground"
      )}
    >
      <Icon className={cn("mt-px size-5", working && !warn && "animate-spin motion-reduce:animate-none")} aria-hidden="true" />
      <p className="text-sm leading-5">
        {notice.title ? <b className="font-semibold">{notice.title} </b> : null}
        {notice.body}
      </p>
      <Button type="button" variant="ghost" size="icon-sm" className="-my-1 max-md:size-11 pointer-coarse:size-11" aria-label="Dismiss" onClick={onDismiss}>
        <X aria-hidden="true" />
      </Button>
      {warn ? null : (
        <div className="col-start-2 flex flex-wrap items-center gap-2">
          <RefreshButton />
        </div>
      )}
      {working ? <div aria-hidden="true" className="col-span-3 h-0.5 animate-pulse rounded-full bg-primary/60 motion-reduce:animate-none" /> : null}
    </div>
  );
}
