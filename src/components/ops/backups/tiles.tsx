import { formatBytes, formatDayShort, formatNumber, plural } from "@/components/ops/backups/format";
import { Card } from "@/components/ui/card";
import type { BackupDashboardData } from "@/lib/drive/dashboard-types";

/** The four numbers under the banner, taken from the newest complete backup (which may not be today's). */
export function Tiles({ data }: { data: BackupDashboardData }) {
  const newest = data.rows.find((row) => row.runId === data.health.lastCompleteRunId) ?? null;
  const of = !newest ? "no complete backup yet" : data.rows[0]?.runId === newest.runId ? "newest backup" : `${formatDayShort(newest.runId)} backup`;
  const tiles: [string, string, string][] = [
    ["Records saved", newest ? formatNumber(newest.records) : "-", of],
    ["Files saved", newest ? formatNumber(newest.files) : "-", newest && newest.skippedFiles > 0 ? `${plural(newest.skippedFiles, "file")} left out` : of],
    ["Size", newest ? formatBytes(newest.totalBytes) : "-", of],
    ["Copies kept", formatNumber(data.copiesKept.daily + data.copiesKept.monthly), `${data.copiesKept.daily} daily, ${data.copiesKept.monthly} monthly`],
  ];
  return (
    <div className="grid grid-cols-2 gap-3 @min-[560px]/page:grid-cols-4">
      {tiles.map(([label, value, sub]) => (
        <Card key={label} className="gap-0 px-3 py-3">
          <p className="text-xs leading-4 text-muted-foreground">{label}</p>
          <p className="mt-0.5 text-2xl leading-8 font-semibold tabular-nums">{value}</p>
          <p className="text-xs leading-4 text-muted-foreground">{sub}</p>
        </Card>
      ))}
    </div>
  );
}
