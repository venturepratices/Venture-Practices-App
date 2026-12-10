import { CircleCheck, LoaderCircle, TriangleAlert } from "lucide-react";
import type { LucideIcon } from "lucide-react";

import { CopyButton } from "@/components/ops/backups/copy-button";
import { formatNumber, plural } from "@/components/ops/backups/format";
import { FAILED, type Outcome } from "@/components/ops/backups/safe-actions";
import type { BackupRunRow } from "@/lib/drive/dashboard-types";
import { cn } from "@/lib/utils";

/** What the restore dialog shows below the three choices: progress, results, and the Replace live data steps. */

type PanelTone = "ok" | "warn" | "bad" | "info";

const PANEL_TONE: Record<PanelTone, string> = {
  ok: "border-status-success-foreground/20 bg-status-success text-status-success-foreground",
  warn: "border-status-warning-foreground/20 bg-status-warning text-status-warning-foreground",
  bad: "border-status-danger-foreground/20 bg-status-danger text-status-danger-foreground",
  info: "border-accent-foreground/20 bg-accent text-accent-foreground",
};

// A panel is never a live region of its own: the dialog has one always-present region (see restore-dialog-body.tsx)
// and a panel added to it is announced once. A second role="status" inside it would be read out twice.
function Panel({ tone, icon: Icon, spin, children }: { tone: PanelTone; icon: LucideIcon; spin?: boolean; children: React.ReactNode }) {
  return (
    <div className={cn("grid grid-cols-[20px_minmax(0,1fr)] gap-2.5 rounded-lg border p-3", PANEL_TONE[tone])}>
      <Icon className={cn("mt-px size-5", spin && "animate-spin motion-reduce:animate-none")} aria-hidden="true" />
      <div className="min-w-0 text-sm leading-5 [&_b]:font-semibold">{children}</div>
    </div>
  );
}

const body = "text-foreground";
const note = "mt-1 text-[0.8rem] leading-[18px] text-foreground/70";

export function RunningPanel({ what }: { what: "check" | "practice" }) {
  return (
    <Panel tone="info" icon={LoaderCircle} spin>
      <p className="font-semibold">{what === "check" ? "Checking every record and file" : "Restoring into the practice database"}</p>
      <p className={body}>{what === "check" ? "This takes a few seconds." : "This takes about a minute. You can keep this window open."}</p>
    </Panel>
  );
}

export function BusyPanel() {
  return (
    <Panel tone="info" icon={LoaderCircle}>
      <p className={body}>Another check is still running. Wait for it to finish, then try again.</p>
    </Panel>
  );
}

function LeftOut({ run }: { run: BackupRunRow }) {
  if (run.status !== "partial" || run.skippedFiles === 0) return null;
  return <p className={cn(body, "mt-1")}>{plural(run.skippedFiles, "file")} {run.skippedFiles === 1 ? "was" : "were"} never copied, so {run.skippedFiles === 1 ? "it cannot" : "they cannot"} be restored.</p>;
}

export function CheckResult({ run, ok, keyChecked, problems }: { run: BackupRunRow; ok: boolean; keyChecked: boolean; problems: string[] }) {
  if (!ok) {
    return (
      <Panel tone="bad" icon={TriangleAlert}>
        <p className="font-semibold">The check found problems:</p>
        <ul className={cn(body, "mt-1 grid list-disc gap-1 pl-5")}>
          {problems.map((problem, i) => (
            <li key={i}>{problem}</li>
          ))}
        </ul>
        <p className={note}>Checked just now. Nothing was changed.</p>
      </Panel>
    );
  }
  if (!keyChecked) {
    return (
      <Panel tone="warn" icon={TriangleAlert}>
        <p className={body}>
          <b>The backup is only partly checked:</b> every stored file is there with the right size and checksum, but the contents were not opened because the key was not used.
        </p>
        <LeftOut run={run} />
        <p className={note}>Checked just now. Nothing was changed.</p>
      </Panel>
    );
  }
  const partial = run.status === "partial";
  return (
    <Panel tone={partial ? "warn" : "ok"} icon={partial ? TriangleAlert : CircleCheck}>
      <p className={body}>
        <b>{partial ? "Backup is usable, with files missing:" : "Backup is intact:"}</b> {plural(run.tables, "table")} and {plural(run.records, "record")} were opened and the counts match.
      </p>
      <p className={cn(body, "mt-1")}>
        {run.locked
          ? "The backup was opened with your key, and a sample of the saved files was checked too."
          : "The backup is not locked, so it was read directly, and a sample of the saved files was checked too."}
      </p>
      <LeftOut run={run} />
      <p className={note}>Checked just now. Nothing was changed.</p>
    </Panel>
  );
}

export function PracticeResult({ run, ok, mismatches, message }: { run: BackupRunRow; ok: boolean; mismatches: [string, number, number][]; message: string }) {
  if (ok) {
    return (
      <Panel tone="ok" icon={CircleCheck}>
        <p className={body}>
          <b>Practice restore passed:</b> {plural(run.tables, "table")} and {formatNumber(run.records)} {run.records === 1 ? "record" : "records"} match the backup.
        </p>
        <p className={note}>The live app was not touched.</p>
      </Panel>
    );
  }
  return (
    <Panel tone={mismatches.length > 0 ? "warn" : "bad"} icon={TriangleAlert}>
      <p className={body}>{message}</p>
      {mismatches.length > 0 ? (
        <ul className={cn(body, "mt-1 grid list-disc gap-0.5 pl-5")}>
          {mismatches.map(([table, expected, got]) => (
            <li key={table}>
              <span className="font-mono text-[0.8rem]">{table}</span>: backup has {formatNumber(expected)}, practice database has {formatNumber(got)}
            </li>
          ))}
        </ul>
      ) : null}
      <p className={note}>The live app was not touched.</p>
    </Panel>
  );
}

export function FailedPanel({ what }: { what: "check" | "practice" }) {
  return (
    <Panel tone="bad" icon={TriangleAlert}>
      <p className={body}>{FAILED[what]}</p>
    </Panel>
  );
}

/** The result panel for whatever came back. */
export function OutcomePanel({ run, outcome }: { run: BackupRunRow; outcome: Outcome }) {
  if (outcome.kind === "check") return <CheckResult run={run} ok={outcome.ok} keyChecked={outcome.keyChecked} problems={outcome.problems} />;
  if (outcome.kind === "practice") return <PracticeResult run={run} ok={outcome.ok} mismatches={outcome.mismatches} message={outcome.message} />;
  return <FailedPanel what={outcome.what} />;
}

const HOST_PLACEHOLDER = "<the host of the new database, read from Neon's page>";

/** The restore command for one backup (a day "2026-12-03" or a month "2026-11"). Only names, never a secret. */
export function buildRestoreCommand(runId: string): string {
  return `npx tsx scripts/restore-from-drive-backup.ts --run ${runId} --blobs --confirm-host "${HOST_PLACEHOLDER}"`;
}

const code = "rounded-sm bg-foreground/8 px-1.5 py-px font-mono text-[0.8rem] break-words";

/**
 * Replace live data. Never a button: this only shows the steps and the command to copy. The two secrets are
 * named (RESTORE_DATABASE_URL, BACKUP_ENCRYPTION_KEY) and never filled in; the runbook says how to set them.
 */
export function ReplacePanel({ run }: { run: BackupRunRow }) {
  const command = buildRestoreCommand(run.runId);
  const steps: React.ReactNode[] = [
    <>On a computer that has the app&apos;s code, create a new, empty database. Save its address as <code className={code}>RESTORE_DATABASE_URL</code>.</>,
    ...(run.locked
      ? [<>Have your key ready, the one only you hold. Save it as <code className={code}>BACKUP_ENCRYPTION_KEY</code>. Locked files cannot be opened without it.</>]
      : []),
    <>Run the command below. It checks the backup first, then fills the new database and the files. Replace the part in angle brackets with the host name Neon shows for the new database.</>,
    <>Point a new copy of the app at the new database.</>,
  ];
  return (
    <Panel tone="bad" icon={TriangleAlert}>
      <p className={body}>
        <b>This can&apos;t be done from the browser on purpose.</b> It would erase everything in the live app. Here are the exact steps:
      </p>
      <ol className="mt-2.5 grid gap-2 text-[0.84rem] leading-5 text-foreground">
        {steps.map((step, i) => (
          <li key={i} className="grid grid-cols-[20px_minmax(0,1fr)] gap-2">
            <span aria-hidden="true" className="flex size-5 items-center justify-center rounded-full bg-status-danger-foreground/15 text-xs font-bold text-status-danger-foreground">
              {i + 1}
            </span>
            <span>{step}</span>
          </li>
        ))}
      </ol>
      <div className="mt-2.5 overflow-hidden rounded-md border bg-background dark:bg-[#0f1318]">
        <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 border-b bg-muted/55 py-1 pr-1 pl-2.5 text-xs text-muted-foreground">
          <span>Command</span>
          <CopyButton text={command} what="the restore command" />
        </div>
        <pre className="m-0 px-3 py-2.5 font-mono text-[0.8rem] leading-5 whitespace-pre-wrap break-words text-foreground">
          <code>{command}</code>
        </pre>
      </div>
      <p className={cn(body, "mt-2.5 text-[0.8rem] leading-[18px]")}>
        If the new database already has data in it (for example after a practice run), the command stops and says so. Only then add <code className={code}>--allow-wipe</code>, and only for a database you made yourself.
      </p>
      <p className={cn(note, "mt-2")}>The full steps, with the exact lines to paste, are in the backup runbook (docs/backup-restore-runbook.md, section B).</p>
    </Panel>
  );
}
