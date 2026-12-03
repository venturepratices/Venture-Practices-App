"use client";

import type { ReactNode } from "react";
import { toast } from "sonner";

export function TimelineLink({ dest, children, ext }: { dest: string; children: ReactNode; ext?: boolean }) {
  return (
    <button
      type="button"
      onClick={() => toast.info(`Would open: ${dest}`)}
      className="border-b border-dashed border-primary/45 font-semibold text-primary hover:border-primary"
    >
      {children}
      {ext && <span className="ml-0.5 text-[0.85em] opacity-70">↗</span>}
    </button>
  );
}
