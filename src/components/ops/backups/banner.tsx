import { Plug, ShieldAlert, ShieldCheck, TriangleAlert } from "lucide-react";
import type { LucideIcon } from "lucide-react";

import type { BannerCopy, BannerTone } from "@/components/ops/backups/banner-copy";
import { cn } from "@/lib/utils";

const ICONS: Record<BannerCopy["icon"], LucideIcon> = {
  "shield-check": ShieldCheck,
  "triangle-alert": TriangleAlert,
  "shield-alert": ShieldAlert,
  plug: Plug,
};

/** Box colours from the app's status tokens, and the solid circle that holds the icon. */
const TONE: Record<BannerTone, { box: string; tone: string; chip: string }> = {
  ok: {
    box: "border-status-success-foreground/20 bg-status-success",
    tone: "text-status-success-foreground",
    chip: "bg-emerald-600 text-white dark:bg-emerald-500 dark:text-zinc-950",
  },
  warn: {
    box: "border-status-warning-foreground/20 bg-status-warning",
    tone: "text-status-warning-foreground",
    chip: "bg-amber-600 text-white dark:bg-amber-400 dark:text-zinc-950",
  },
  bad: {
    box: "border-status-danger-foreground/20 bg-status-danger",
    tone: "text-status-danger-foreground",
    chip: "bg-red-600 text-white dark:bg-red-500 dark:text-zinc-950",
  },
  info: {
    box: "border-accent-foreground/20 bg-accent",
    tone: "text-accent-foreground",
    chip: "bg-primary text-primary-foreground",
  },
};

/**
 * The first thing on the page: Safe, Needs a look, Not safe, Not set up yet, or Could not load. It is a polite
 * live region so a refresh that changes it is read out. `action` is an optional button (Refresh, for a load error).
 */
export function HealthBanner({ copy, action }: { copy: BannerCopy; action?: React.ReactNode }) {
  const t = TONE[copy.tone];
  const Icon = ICONS[copy.icon];
  return (
    <section
      aria-labelledby="banner-title"
      aria-live="polite"
      className={cn("grid grid-cols-[36px_minmax(0,1fr)] gap-3 rounded-xl border p-3.5 shadow-sm min-[481px]:grid-cols-[40px_minmax(0,1fr)] min-[481px]:gap-3.5 min-[481px]:p-4", t.box)}
    >
      <span className={cn("flex size-9 items-center justify-center rounded-full shadow-[inset_0_1px_0_0_rgba(255,255,255,0.3),0_1px_2px_0_rgba(0,0,0,0.15)] min-[481px]:size-10", t.chip)}>
        <Icon className="size-[22px]" aria-hidden="true" />
      </span>
      <div className="min-w-0">
        <div className={cn("text-[11.5px] leading-4 font-bold tracking-[0.06em] uppercase", t.tone)}>{copy.eyebrow}</div>
        <h2 id="banner-title" className="mt-0.5 font-heading text-base leading-6 font-semibold text-foreground">
          {copy.title}
        </h2>
        <p className="mt-0.5 max-w-[65ch] text-sm leading-5 text-foreground">{copy.body}</p>
        {copy.list.length > 0 || copy.hints.length > 0 ? (
          <div className="mt-3 border-t border-foreground/15 pt-3">
            {copy.list.length > 0 ? (
              <>
                <h3 className={cn("text-xs leading-4 font-semibold", t.tone)}>{copy.listTitle}</h3>
                <ul className="mt-1.5 grid gap-1.5">
                  {copy.list.map((line, i) => (
                    <li key={i} className="relative max-w-[70ch] pl-3.5 text-[0.8125rem] leading-5 text-foreground before:absolute before:top-[7px] before:left-0.5 before:size-[5px] before:rounded-full before:bg-current before:content-['']">
                      {line}
                    </li>
                  ))}
                </ul>
              </>
            ) : null}
            {copy.hints.map((hint, i) => (
              <p key={i} className="mt-2.5 max-w-[65ch] text-[0.8125rem] leading-5 text-foreground">
                {hint}
                {i === copy.hints.length - 1 && copy.linkToProtection ? (
                  <>
                    {" "}
                    <a href="#protection" className="font-medium text-foreground underline underline-offset-3">
                      See how your data is protected
                    </a>
                    .
                  </>
                ) : null}
              </p>
            ))}
          </div>
        ) : null}
        {action ? <div className="mt-3">{action}</div> : null}
      </div>
    </section>
  );
}
