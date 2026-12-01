"use client";

import { useEffect, useRef, useState } from "react";
import { FileDown, TriangleAlert } from "lucide-react";

import { Button } from "@/components/ui/button";
import { pullPipedriveFilesRequest } from "@/lib/sales/api-client";
import { progressFraction, progressLabel, reasonLines, type PullRunView } from "@/lib/sales/pipedrive/file-pull-view";
import { cn } from "@/lib/utils";

// "Pull Pipedrive files (person/org attachments)": admins only (the page gates it). Drives
// the pull by calling the route until it says done, waits a minute when Pipedrive asks us to
// slow down, stops on an error or a stall. Nothing is stored in the browser: leaving the page
// only pauses the pull, and pressing the button again picks the same run up where it stopped.

const CARD = "rounded-[12px] border bg-card shadow-sm";
const BODY = "px-4 py-3 text-[13.5px] leading-snug";
const TOUCH = "pointer-coarse:min-h-11";
const PAUSE_MS = 60_000;
const PAUSE_LIMIT = 10;
const STALL_LIMIT = 3;
const ISSUES_SHOWN = 50;

export function FilePullPanel({ initial }: { initial: PullRunView | null }) {
  const [run, setRun] = useState<PullRunView | null>(initial);
  const [active, setActive] = useState(false);
  const [paused, setPaused] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const alive = useRef(true);
  const sleepTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    alive.current = true;
    return () => {
      // Leaving the page pauses the pull; the saved place is on the server.
      alive.current = false;
      if (sleepTimer.current) clearTimeout(sleepTimer.current);
    };
  }, []);

  const sleep = (ms: number) =>
    new Promise<void>((resolve) => {
      sleepTimer.current = setTimeout(resolve, ms);
    });

  async function drive() {
    if (active) return;
    setActive(true);
    setError(null);
    // A run left RUNNING (the page was left, or a chunk died) is picked up; otherwise the server starts a new one.
    let runId: string | null = run?.status === "RUNNING" ? run.id : null;
    let pauses = 0;
    let stalls = 0;
    let lastSeen = -1;
    try {
      while (alive.current) {
        const result = await pullPipedriveFilesRequest(runId);
        if (!alive.current) return;
        if (!result.ok) {
          // 409: another window finished or failed this run. Anything else is a real stop.
          if (result.status !== 409) setError(result.error);
          return;
        }
        runId = result.data.runId;
        setRun(result.data.run);
        if (result.data.done) return;
        if (result.data.paused) {
          pauses += 1;
          if (pauses >= PAUSE_LIMIT) {
            setError("Pipedrive keeps asking us to slow down. Press the button again in a few minutes. Nothing is lost.");
            return;
          }
          setPaused(true);
          await sleep(PAUSE_MS);
          setPaused(false);
          continue;
        }
        pauses = 0;
        if (result.data.run.seen === lastSeen) {
          stalls += 1;
          if (stalls >= STALL_LIMIT) {
            setError("The pull is not moving. Press the button again. Nothing is lost.");
            return;
          }
        } else {
          stalls = 0;
        }
        lastSeen = result.data.run.seen;
      }
    } finally {
      if (alive.current) {
        setActive(false);
        setPaused(false);
      }
    }
  }

  const running = run?.status === "RUNNING";
  const label = active ? "Pulling files..." : running ? "Keep going" : run ? "Pull again" : "Pull Pipedrive files (person/org attachments)";

  return (
    <section className={CARD} aria-labelledby="file-pull-title">
      <div className="flex items-center gap-2 border-b px-4 py-3 text-[14px] font-semibold text-foreground [&_svg]:size-4 [&_svg]:text-muted-foreground">
        <FileDown aria-hidden="true" />
        <h2 id="file-pull-title" className="m-0 text-[14px] font-semibold">
          Pull Pipedrive files
        </h2>
      </div>
      <div className={BODY}>
        <p className="m-0 max-w-[65ch] text-muted-foreground">
          Copies every Pipedrive file (on people, organizations, emails, activities, or loose in the file library) into the app, before Pipedrive is switched off. Any file type, up
          to 25 MB. Safe to run again: a file already pulled is never pulled twice.
        </p>

        {run ? (
          <div className="mt-3" aria-live="polite">
            <p className="m-0 text-[14px] font-semibold">
              {run.status === "RUNNING" ? (active ? "Pulling files..." : "Paused") : run.status === "DONE" ? "Finished" : "Stopped"}
              <span className="ml-2 font-normal tabular-nums text-muted-foreground">{progressLabel(run)}</span>
            </p>
            {paused ? (
              <p className="mt-2 mb-0 rounded-[10px] bg-status-warning px-3 py-2.5 text-[13px] text-status-warning-foreground">
                Pipedrive asked us to slow down. Continuing in a minute.
              </p>
            ) : null}
            <div
              role="progressbar"
              aria-label="Files checked"
              aria-valuemin={0}
              aria-valuemax={run.total ?? 0}
              aria-valuenow={Math.min(run.seen, run.total ?? run.seen)}
              className="mt-2 h-2 overflow-hidden rounded-full bg-muted"
            >
              <div
                className="h-full origin-left rounded-full bg-primary transition-transform duration-300 ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:transition-none"
                style={{ transform: `scaleX(${run.status === "DONE" ? 1 : progressFraction(run)})` }}
              />
            </div>
            <dl className="mt-3 mb-0 grid grid-cols-[1fr_auto] gap-x-3 gap-y-1 text-[13px]">
              <dt className="text-muted-foreground">Pulled</dt>
              <dd className="m-0 text-right tabular-nums">{run.pulled}</dd>
              <dt className="text-muted-foreground">Saved as orphan (no person, organization or deal match)</dt>
              <dd className="m-0 text-right tabular-nums">{run.orphans}</dd>
              <dt className="text-muted-foreground">Skipped</dt>
              <dd className="m-0 text-right tabular-nums">{run.skipped}</dd>
              <dt className="text-muted-foreground">Errors</dt>
              <dd className="m-0 text-right tabular-nums">{run.errors}</dd>
            </dl>
            {reasonLines(run.counts).length > 0 ? (
              <details className="mt-3">
                <summary className={cn("cursor-pointer text-[13px] text-muted-foreground", TOUCH)}>Why files were skipped or failed</summary>
                <ul className="mt-2 mb-0 list-none space-y-1 p-0 text-[13px]">
                  {reasonLines(run.counts).map((line) => (
                    <li key={line.label} className="flex justify-between gap-3">
                      <span>{line.label}</span>
                      <span className="tabular-nums">{line.count}</span>
                    </li>
                  ))}
                </ul>
              </details>
            ) : null}
          </div>
        ) : null}

        {error ? (
          <p role="alert" className="mt-3 mb-0 flex gap-2 rounded-[10px] bg-status-danger px-3 py-2.5 text-[13px] text-status-danger-foreground">
            <TriangleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
            {error}
          </p>
        ) : null}

        {run && run.issues.length > 0 ? (
          <div className="mt-3">
            <p className="m-0 text-[13px] font-semibold">Files that need a hand ({run.issues.length})</p>
            <ul className="mt-1 mb-0 max-h-72 list-none space-y-1.5 overflow-auto p-0 text-[13px]">
              {run.issues.slice(0, ISSUES_SHOWN).map((issue) => (
                <li key={`${issue.phase}:${issue.message}`} className="rounded-[10px] bg-accent px-3 py-2 text-accent-foreground">
                  {issue.message}
                  {issue.count > 1 ? <span className="ml-1 text-muted-foreground">({issue.count} files)</span> : null}
                </li>
              ))}
            </ul>
            {run.issues.length > ISSUES_SHOWN ? (
              <p className="mt-1 mb-0 text-[12.5px] text-muted-foreground">Showing the first {ISSUES_SHOWN}.</p>
            ) : null}
          </div>
        ) : null}

        <Button type="button" className={cn(TOUCH, "mt-3 max-sm:w-full")} disabled={active} onClick={drive}>
          {label}
        </Button>
      </div>
    </section>
  );
}
