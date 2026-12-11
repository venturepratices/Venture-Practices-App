import { TriangleAlert } from "lucide-react";

import { cn } from "@/lib/utils";

/** A short amber note under the banner (for the lock key not being set). */
export function Callout({ title, children, tone = "warn" }: { title: string; children: React.ReactNode; tone?: "warn" | "bad" }) {
  return (
    <div
      className={cn(
        "grid grid-cols-[20px_minmax(0,1fr)] gap-2.5 rounded-xl border p-3 text-sm leading-5 shadow-sm",
        tone === "warn" ? "border-status-warning-foreground/25 bg-status-warning text-status-warning-foreground" : "border-status-danger-foreground/25 bg-status-danger text-status-danger-foreground"
      )}
    >
      <TriangleAlert className="mt-px size-5" aria-hidden="true" />
      <p className="text-foreground">
        <b className="font-semibold">{title}</b> {children}
      </p>
    </div>
  );
}
