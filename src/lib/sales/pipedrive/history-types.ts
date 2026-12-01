// The parts of the Pipedrive history pull that the screen needs as well as the server: the
// shapes of a request and an answer, and the small pure helpers. No Prisma and no server-only
// imports, so the browser bundle can use this file.

/** Drafts were never sent, so they are not history. */
export const EMAIL_FOLDERS = ["inbox", "sent", "archive"] as const;

// --- Where a pull stands ---

/** Where to carry on. Sent back by the browser, so it is checked before use. */
export type HistoryResume = { phase: "emails"; folder: number; start: number } | { phase: "calls"; start: number };

export type HistoryCounts = {
  /** Rows written this time. */
  stored: number;
  /** Rows that were already in the app, left alone. */
  alreadyHad: number;
  /** Written, but tied to no person (nobody in the app has that email or phone). */
  unmatched: number;
  /** Not written: a draft, or no usable date or id. */
  skipped: number;
};

export const emptyCounts = (): HistoryCounts => ({ stored: 0, alreadyHad: 0, unmatched: 0, skipped: 0 });

export function addCounts(a: HistoryCounts, b: HistoryCounts): HistoryCounts {
  return {
    stored: a.stored + b.stored,
    alreadyHad: a.alreadyHad + b.alreadyHad,
    unmatched: a.unmatched + b.unmatched,
    skipped: a.skipped + b.skipped,
  };
}

/** A resume token from the browser, or null when it is not one of ours. */
export function parseResume(value: unknown): HistoryResume | null {
  if (value === null || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  const start = v.start;
  if (typeof start !== "number" || !Number.isSafeInteger(start) || start < 0) return null;
  if (v.phase === "calls") return { phase: "calls", start };
  if (v.phase === "emails") {
    const folder = v.folder;
    if (typeof folder !== "number" || !Number.isInteger(folder) || folder < 0 || folder >= EMAIL_FOLDERS.length) return null;
    return { phase: "emails", folder, start };
  }
  return null;
}

export type PullResult = { counts: HistoryCounts; resume: HistoryResume | null; paused: boolean };

/** What the history route answers with. */
export type HistoryAnswer =
  | { mode: "count"; found: HistoryFound }
  | { mode: "pull"; counts: HistoryCounts; resume: HistoryResume | null; paused: boolean };

// --- The first press: counts only ---

export type HistoryFound = {
  /** Email conversations (threads), not single messages: a thread holds one or more messages. */
  emailThreads: number;
  calls: number;
  /** True when a first page was full and more exist, so the number is "at least". */
  emailsMore: boolean;
  callsMore: boolean;
};
