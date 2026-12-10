import { Check } from "lucide-react";

import { CopyButton } from "@/components/ops/backups/copy-button";
import { Pill } from "@/components/ops/backups/ui-bits";
import { Card } from "@/components/ui/card";
import { cn } from "@/lib/utils";

const JSON_VAR = "GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON";
const FOLDER_VAR = "GOOGLE_DRIVE_BACKUP_FOLDER_ID";

function Step({ n, state, title, children }: { n: number; state: "done" | "todo" | "missing"; title: string; children: React.ReactNode }) {
  return (
    <li className="grid grid-cols-[28px_minmax(0,1fr)] gap-3 border-t py-3.5 first:border-t-0">
      <span
        aria-hidden="true"
        className={cn(
          "flex size-7 items-center justify-center rounded-full text-[0.8125rem] font-bold",
          state === "done" && "bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-200",
          state === "missing" && "bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-200",
          state === "todo" && "bg-muted text-slate-600 dark:text-slate-400"
        )}
      >
        {state === "done" ? <Check className="size-4" /> : n}
      </span>
      <div className="min-w-0">
        <h3 className="flex flex-wrap items-center gap-x-2 gap-y-1.5 text-sm leading-5 font-semibold">
          {title}
          {state === "done" ? <Pill tone="ok">Done</Pill> : state === "missing" ? <Pill tone="bad">Missing setting</Pill> : null}
        </h3>
        {children}
      </div>
    </li>
  );
}

const P = "mt-0.5 max-w-[65ch] text-[0.84rem] leading-5 text-muted-foreground";
const CODE = "rounded-sm bg-muted px-2 py-0.5 font-mono text-xs leading-5 break-words";

/** The steps shown instead of the numbers when a setting is missing. Names exactly the settings that are missing. */
export function SetupCard({ missing, email }: { missing: string[]; email: string | null }) {
  const noKey = missing.includes(JSON_VAR);
  const noFolder = missing.includes(FOLDER_VAR);
  const others = missing.filter((name) => name !== JSON_VAR && name !== FOLDER_VAR);
  return (
    <Card role="region" aria-labelledby="setup-title" className="gap-0 py-0">
      <h2 id="setup-title" className="p-4 pb-0 text-sm leading-5 font-semibold">
        Set up in 3 steps
      </h2>
      <ol className="px-4 pb-1">
        <Step n={1} state={noKey ? "missing" : "done"} title="Connect the app to Google">
          {noKey ? (
            <>
              <p className={P}>The app needs its Google sign-in. Save it in Vercel as the setting below, then press Redeploy.</p>
              <p className="mt-2 flex flex-wrap gap-1.5">
                <code className={CODE}>{JSON_VAR}</code>
              </p>
            </>
          ) : (
            <p className={P}>The app found its Google sign-in, so it can talk to Google as itself.</p>
          )}
        </Step>
        <Step n={2} state="todo" title="Share the Drive with this email">
          <p className={P}>In Google Drive, open the shared drive for the backups, choose Share, and add this address as a Contributor.</p>
          {email ? (
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <code className={CODE}>{email}</code>
              <CopyButton text={email} what="the backup account e-mail" />
            </div>
          ) : (
            <p className={P}>The address appears here once step 1 is done.</p>
          )}
        </Step>
        <Step n={3} state={noFolder ? "missing" : "done"} title="Tell the app which folder to use">
          {noFolder ? (
            <>
              <p className={P}>Copy the folder ID from the Drive address bar. Save it in Vercel as the setting below, then press Redeploy.</p>
              <p className="mt-2 flex flex-wrap gap-1.5">
                <code className={CODE}>{FOLDER_VAR}</code>
              </p>
            </>
          ) : (
            <p className={P}>The app knows which Drive folder to use.</p>
          )}
        </Step>
      </ol>
      {others.length > 0 ? (
        <p className="border-t px-4 py-3 text-[0.8125rem]">
          Also missing: {others.map((name, i) => (
            <span key={name}>
              {i > 0 ? ", " : ""}
              <code className={CODE}>{name}</code>
            </span>
          ))}
        </p>
      ) : null}
    </Card>
  );
}
