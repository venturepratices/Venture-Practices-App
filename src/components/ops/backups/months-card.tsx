import { MonthButton } from "@/components/ops/backups/restore-provider";
import { DriveLink } from "@/components/ops/backups/ui-bits";
import { Card } from "@/components/ui/card";
import type { BackupRunRow } from "@/lib/drive/dashboard-types";

/** "Monthly copies": the first backup of each month as a small tile. Pressing one opens the restore dialog; its link opens its folder. */
export function MonthsCard({ months }: { months: BackupRunRow[] }) {
  return (
    <Card role="region" aria-labelledby="months-title" className="gap-0 py-0">
      <h2 id="months-title" className="px-4 pt-4 text-sm leading-5 font-semibold">
        Monthly copies
      </h2>
      <p className="px-4 pt-0.5 text-[0.8125rem] leading-5 text-muted-foreground">The first backup of each month, kept for a year. Pick one to check or restore it.</p>
      {months.length === 0 ? (
        <p className="p-4 text-sm text-muted-foreground">No monthly copies yet. The first backup of next month becomes one.</p>
      ) : (
        <ul className="grid grid-cols-[repeat(auto-fill,minmax(140px,1fr))] gap-2 p-4 pt-3">
          {months.map((month) => (
            <li key={month.runId} className="flex items-stretch rounded-lg border bg-background shadow-sm dark:bg-white/4">
              <MonthButton run={month} />
              {month.driveUrl ? (
                <span className="flex items-center border-l px-0.5">
                  <DriveLink url={month.driveUrl} name={`${month.runId} monthly copy folder`} variant="icon" />
                </span>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
