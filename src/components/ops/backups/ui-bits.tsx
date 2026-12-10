import { CircleCheck, ExternalLink, TriangleAlert } from "lucide-react";
import type { LucideIcon } from "lucide-react";

import { cn } from "@/lib/utils";

/**
 * Small parts the Backups page shares between its server and client pieces. Nothing here holds state, so it can
 * be drawn from either side. Colours come from the app's own tokens; the links use a darker teal in light mode
 * because the plain teal is too pale to read as text on white.
 */

export const LINK_COLOR = "text-[color-mix(in_oklch,var(--primary)_78%,#000)] dark:text-primary";

/** A control the size of a thumb on phones and touch screens, the app's normal size elsewhere. */
export const TOUCH_TALL = "max-md:h-11 pointer-coarse:h-11";

export type Tone = "ok" | "warn" | "bad" | "mute";

const PILL_TONE: Record<Tone, string> = {
  ok: "bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-200",
  warn: "bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-200",
  bad: "bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-200",
  mute: "bg-muted text-slate-600 dark:text-slate-400",
};

export function Pill({ tone, children, className }: { tone: Tone; children: React.ReactNode; className?: string }) {
  return (
    <span className={cn("inline-flex w-fit shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-xs leading-4 font-medium whitespace-nowrap", PILL_TONE[tone], className)}>
      {children}
    </span>
  );
}

type DriveLinkProps = {
  /** The folder link from the page data. Null draws nothing at all (never an empty address). */
  url: string | null;
  /** What the link opens, for people who hear it read out: "2026-12-03 backup folder". */
  name: string;
  variant?: "row" | "block" | "icon" | "text";
  title?: string;
  /** The words on the link. Left out: "Open in Drive". */
  label?: string;
  className?: string;
};

const DRIVE_TITLE = "Opens this backup's folder in Google Drive, in a new tab";

const DRIVE_LINK_CLASS: Record<NonNullable<DriveLinkProps["variant"]>, string> = {
  row: cn("inline-flex h-7 items-center gap-1 rounded-md px-2 text-[0.8rem] font-medium whitespace-nowrap hover:bg-accent", TOUCH_TALL, "max-md:px-3 pointer-coarse:px-3", LINK_COLOR),
  block: cn("flex h-11 w-full items-center justify-center gap-1.5 rounded-lg border bg-background text-sm font-medium shadow-sm hover:bg-accent", LINK_COLOR),
  icon: cn("inline-flex size-7 shrink-0 items-center justify-center rounded-md hover:bg-accent max-md:size-11 pointer-coarse:size-11", LINK_COLOR),
  text: cn("inline-flex items-center gap-1 text-sm font-medium max-md:min-h-11 pointer-coarse:min-h-11 underline decoration-current/40 underline-offset-3 hover:decoration-current", LINK_COLOR),
};

/** "Open in Drive": the folder in Google Drive, in a new tab. The address is never built here, only passed on. */
export function DriveLink({ url, name, variant = "row", title = DRIVE_TITLE, label = "Open in Drive", className }: DriveLinkProps) {
  if (!url) return null;
  return (
    <a
      href={url}
      target="_blank"
      rel="noopener noreferrer"
      aria-label={`Open the ${name} in Google Drive (opens in a new tab)`}
      title={title}
      className={cn(DRIVE_LINK_CLASS[variant], "outline-none focus-visible:ring-3 focus-visible:ring-ring/50", className)}
    >
      <ExternalLink className={variant === "icon" ? "size-4" : "size-3.5"} aria-hidden="true" />
      {variant === "icon" ? null : <span>{label}</span>}
    </a>
  );
}

const TICK = "inline-flex text-emerald-600 dark:text-emerald-400";

/** A tick (or lock) for a fact that is true. `mark` names it for the tests. */
export function Tick({ mark, label, icon: Icon = CircleCheck, size = 18 }: { mark: string; label: string; icon?: LucideIcon; size?: number }) {
  return (
    <span data-mark={mark} className={TICK} title={label}>
      <Icon width={size} height={size} aria-hidden="true" />
      <span className="sr-only">{label}</span>
    </span>
  );
}

/** A dash for a fact that is not true or not known. Read out as `label`. */
export function Dash({ label }: { label: string }) {
  return (
    <>
      <span aria-hidden="true" className="text-muted-foreground">
        -
      </span>
      <span className="sr-only">{label}</span>
    </>
  );
}

/** What the last check found: a tick only when it found nothing wrong, a warning when it found something. */
export function CheckMark({ checkOk }: { checkOk: boolean | null }) {
  if (checkOk === true) return <Tick mark="checked" label="Checked" />;
  if (checkOk === false) {
    return (
      <span data-mark="check-problem" className="inline-flex text-amber-600 dark:text-amber-400" title="The last check found a problem">
        <TriangleAlert width={18} height={18} aria-hidden="true" />
        <span className="sr-only">The last check found a problem</span>
      </span>
    );
  }
  return <Dash label="Not checked" />;
}
