// What the file-pull screen and its route share. Types and small pure helpers only, so
// client code may load it (no prisma, no store).

import type { IssueGroup } from "@/lib/sales/pipedrive/import-state";

export type PullRunView = {
  id: string;
  status: "RUNNING" | "DONE" | "FAILED";
  startedAt: string;
  finishedAt: string | null;
  /** How many files Pipedrive's list holds, once counted. */
  total: number | null;
  /** Files looked at so far. */
  seen: number;
  pulled: number;
  /** Of the pulled files, how many matched nothing and were saved as orphans. */
  orphans: number;
  skipped: number;
  errors: number;
  counts: Record<string, number>;
  issues: IssueGroup[];
};

export type PullAnswer = { runId: string; done: boolean; paused: boolean; run: PullRunView };

/** "312 of 946 files checked" (or without the total until it is known). */
export function progressLabel(run: Pick<PullRunView, "seen" | "total">): string {
  return run.total === null ? `${run.seen} files checked` : `${Math.min(run.seen, run.total)} of ${run.total} files checked`;
}

/** 0 to 1, for the bar. */
export function progressFraction(run: Pick<PullRunView, "seen" | "total">): number {
  if (run.total === null || run.total === 0) return 0;
  return Math.min(1, run.seen / run.total);
}

/** Plain-words names for the skip and error counts the report adds up. */
const REASON_LABELS: Record<string, string> = {
  deleted: "Deleted in Pipedrive",
  "already-pulled": "Already pulled earlier",
  "on-deal-or-lead": "On a deal or lead (main copy handles these)",
  "linked-drive": "Google Drive links (no file to pull)",
  "no-person-or-org": "Not attached to a person or organization",
  "parent-not-copied": "Person or organization not in the app",
  "no-id": "No usable id",
  "too-big": "Over 25 MB",
  "download-failed": "Download failed",
  empty: "Empty file",
  "save-failed": "Could not save",
};

/** The per-reason lines for the final tally, biggest first. */
export function reasonLines(counts: Record<string, number>): { label: string; count: number }[] {
  return Object.entries(counts)
    .filter(([key, count]) => key.startsWith("skip.") && count > 0)
    .map(([key, count]) => ({ label: REASON_LABELS[key.slice(5)] ?? key.slice(5), count }))
    .sort((a, b) => b.count - a.count);
}
