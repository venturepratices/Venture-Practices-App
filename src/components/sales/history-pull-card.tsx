"use client";

import { useEffect, useRef, useState } from "react";
import { CircleAlert, Mail } from "lucide-react";

import { Button } from "@/components/ui/button";
import { pipedriveHistoryRequest } from "@/lib/sales/api-client";
import {
  addCounts,
  emptyCounts,
  type HistoryCounts,
  type HistoryFound,
  type HistoryResume,
} from "@/lib/sales/pipedrive/history-types";
import { cn } from "@/lib/utils";

// "Pull Pipedrive emails and calls" (admins only; the import page gates it).
// First press: counts only (one read per list, nothing is stored). If anything
// was found, a second button, "Pull all", stores it in chunks until the server
// says it is done. Safe to press again: rows already stored are skipped.
// Pipedrive is only read, and nobody is notified.

const CARD = "rounded-[12px] border bg-card shadow-sm";
const BODY = "px-4 py-3 text-[13.5px] leading-snug";
const TOUCH = "pointer-coarse:min-h-11";
/** How long to wait when Pipedrive asks us to slow down. */
const SLOW_DOWN_MS = 60_000;

const n = (value: number) => value.toLocaleString("en-US");

/** "12 email conversations found" or "No emails to pull", and the same for calls. */
export function foundLines(found: HistoryFound): string[] {
  const plus = (more: boolean) => (more ? "+" : "");
  return [
    found.emailThreads === 0
      ? "No emails to pull."
      : `${n(found.emailThreads)}${plus(found.emailsMore)} email ${found.emailThreads === 1 && !found.emailsMore ? "conversation" : "conversations"} found.`,
    found.calls === 0 ? "No calls to pull." : `${n(found.calls)}${plus(found.callsMore)} ${found.calls === 1 && !found.callsMore ? "call" : "calls"} found.`,
  ];
}

export function HistoryPullCard({ disabled }: { disabled: boolean }) {
  const [busy, setBusy] = useState<"count" | "pull" | null>(null);
  const [found, setFound] = useState<HistoryFound | null>(null);
  const [totals, setTotals] = useState<HistoryCounts | null>(null);
  const [waiting, setWaiting] = useState(false);
  const [finished, setFinished] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef(false);
  const mounted = useRef(true);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (timer.current) clearTimeout(timer.current);
    };
  }, []);

  const sleep = (ms: number) =>
    new Promise<void>((resolve) => {
      timer.current = setTimeout(resolve, ms);
    });

  async function count() {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy("count");
    setError(null);
    setFinished(false);
    setTotals(null);
    try {
      const result = await pipedriveHistoryRequest({ mode: "count" });
      if (!mounted.current) return;
      if (!result.ok) setError(result.error);
      else if (result.data.mode === "count") setFound(result.data.found);
    } finally {
      inFlight.current = false;
      if (mounted.current) setBusy(null);
    }
  }

  async function pullAll() {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy("pull");
    setError(null);
    setFinished(false);
    let sum = emptyCounts();
    setTotals(sum);
    try {
      let resume: HistoryResume | null = null;
      // Each answer carries where to carry on; a null resume is the end.
      for (let guard = 0; guard < 2_000; guard++) {
        const result = await pipedriveHistoryRequest({ mode: "pull", resume });
        if (!mounted.current) return;
        if (!result.ok) {
          setError(`${result.error} Press "Pull all" again to carry on; nothing is stored twice.`);
          return;
        }
        if (result.data.mode !== "pull") return;
        sum = addCounts(sum, result.data.counts);
        setTotals(sum);
        resume = result.data.resume;
        if (resume === null) {
          setFinished(true);
          return;
        }
        if (result.data.paused) {
          setWaiting(true);
          await sleep(SLOW_DOWN_MS);
          if (!mounted.current) return;
          setWaiting(false);
        }
      }
      setError('Stopped after a very long run. Press "Pull all" again to carry on; nothing is stored twice.');
    } finally {
      inFlight.current = false;
      if (mounted.current) {
        setBusy(null);
        setWaiting(false);
      }
    }
  }

  const nothing = found !== null && found.emailThreads === 0 && found.calls === 0;
  const working = busy !== null;

  return (
    <section className={CARD}>
      <div className="flex items-center gap-2 border-b px-4 py-3 text-[14px] font-semibold text-foreground [&_svg]:size-4 [&_svg]:text-muted-foreground">
        <Mail aria-hidden="true" />
        <h2 className="m-0 text-[14px] font-semibold">Emails and calls</h2>
      </div>
      <div className={BODY}>
        <p className="m-0 max-w-[65ch] text-muted-foreground">
          Copies the emails and call logs Pipedrive kept (only if email sync or call logging was on) as read-only history on people and deals.
          Pipedrive is only read. Nobody is notified. The first press only counts.
        </p>

        {error ? (
          <p role="alert" className="mt-3 mb-0 flex gap-2 rounded-[10px] bg-status-danger px-3 py-2.5 text-[13px] text-status-danger-foreground">
            <CircleAlert aria-hidden="true" className="mt-[2px] size-4 shrink-0" />
            <span>{error}</span>
          </p>
        ) : null}

        {found ? (
          <ul className="mt-3 mb-0 flex list-disc flex-col gap-1 pl-5" aria-live="polite">
            {foundLines(found).map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        ) : null}

        {totals ? (
          <p className="mt-3 mb-0 tabular-nums" aria-live="polite">
            {finished ? "Done. " : waiting ? "Pipedrive is slow right now. Carrying on in a minute. " : "Copying... "}
            {n(totals.stored)} stored, {n(totals.alreadyHad)} already there
            {totals.unmatched > 0 ? `, ${n(totals.unmatched)} not tied to a person (nobody in the app has that email or number)` : ""}
            {totals.skipped > 0 ? `, ${n(totals.skipped)} skipped (drafts or no date)` : ""}.
          </p>
        ) : null}

        <div className="mt-3 flex flex-wrap gap-2">
          <Button
            type="button"
            variant="outline"
            className={cn(TOUCH, "max-sm:w-full")}
            disabled={disabled || working}
            aria-busy={busy === "count" || undefined}
            onClick={() => void count()}
          >
            {busy === "count" ? "Counting..." : "Pull Pipedrive emails and calls"}
          </Button>
          {found && !nothing ? (
            <Button
              type="button"
              className={cn(TOUCH, "max-sm:w-full")}
              disabled={disabled || working}
              aria-busy={busy === "pull" || undefined}
              onClick={() => void pullAll()}
            >
              {busy === "pull" ? "Pulling..." : "Pull all"}
            </Button>
          ) : null}
        </div>
      </div>
    </section>
  );
}
