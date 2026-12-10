"use client";

import { Check, CloudUpload, Info, LoaderCircle, TriangleAlert, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { RefreshButton } from "@/components/ops/backups/refresh-button";
import { startBackupSafely } from "@/components/ops/backups/safe-actions";
import { TOUCH_TALL } from "@/components/ops/backups/ui-bits";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

/** How long Back up now stays switched off after it starts. The action answers at once, long before the backup is done. */
const COOLDOWN_MS = 60_000;

const STARTED_NOTE =
  "It keeps going in the background and can take a minute or two. Refresh this page to see how it went. If today's backup is already finished, nothing new is made: there is one backup a day.";

type Notice = { tone: "info" | "warn"; title: string; body: string };

/**
 * The page's title row with the Back up now button, and the notice that appears under it. The button is off while
 * it asks and for about a minute after, so a double click cannot start two. The notice says the backup STARTED
 * (never that it is done), that it carries on in the background, and that today's finished backup is not made again.
 */
export function BackupNowHeader({ disabled, children }: { disabled: boolean; children: React.ReactNode }) {
  const [phase, setPhase] = useState<"idle" | "asking" | "cooling">("idle");
  const [notice, setNotice] = useState<Notice | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);

  async function start() {
    if (disabled || phase !== "idle") return;
    setPhase("asking");
    const result = await startBackupSafely();
    if (result.ok) {
      setNotice({ tone: "info", title: "Backup started.", body: STARTED_NOTE });
      setPhase("cooling");
      timer.current = setTimeout(() => setPhase("idle"), COOLDOWN_MS);
    } else {
      setNotice({ tone: "warn", title: "The backup did not start.", body: result.message });
      setPhase("idle");
    }
  }

  const busy = phase !== "idle";
  const label = phase === "asking" ? "Starting..." : phase === "cooling" ? "Backup started" : "Back up now";
  const Icon = phase === "asking" ? LoaderCircle : phase === "cooling" ? Check : CloudUpload;

  return (
    <>
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-3">
        {children}
        <Button
          type="button"
          className={cn(TOUCH_TALL, "max-md:w-full")}
          disabled={disabled || busy}
          aria-busy={phase === "asking"}
          title={disabled ? "Finish setup first" : undefined}
          onClick={start}
        >
          <Icon className={phase === "asking" ? "animate-spin motion-reduce:animate-none" : undefined} aria-hidden="true" />
          <span>{label}</span>
        </Button>
      </div>
      {notice ? <StartedNotice notice={notice} working={phase === "cooling"} onDismiss={() => setNotice(null)} /> : null}
    </>
  );
}

function StartedNotice({ notice, working, onDismiss }: { notice: Notice; working: boolean; onDismiss: () => void }) {
  const warn = notice.tone === "warn";
  const Icon = warn ? TriangleAlert : working ? LoaderCircle : Info;
  return (
    <div
      role="status"
      className={cn(
        "grid grid-cols-[20px_minmax(0,1fr)_auto] items-start gap-x-2.5 gap-y-2 rounded-xl border p-3 pr-2 shadow-sm",
        warn
          ? "border-status-warning-foreground/25 bg-status-warning text-status-warning-foreground"
          : "border-primary/35 bg-accent text-accent-foreground"
      )}
    >
      <Icon className={cn("mt-px size-5", working && !warn && "animate-spin motion-reduce:animate-none")} aria-hidden="true" />
      <p className="text-sm leading-5">
        <b className="font-semibold">{notice.title}</b> {notice.body}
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
