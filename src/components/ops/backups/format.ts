/**
 * How the Backups page writes dates, times, sizes and "how long ago". Everything here is worked out in UTC from
 * the values the page was given (never from the viewer's clock or time zone), so the server and the browser
 * always write the same text and a page left open does not change by itself.
 */

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MONTHS_LONG = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const MS_PER_DAY = 24 * 60 * 60 * 1000;

function utcDate(runId: string): Date {
  const [year, month, day = "1"] = runId.split("-");
  return new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
}

/** "2026-12-03" becomes "Thu, Dec 3". */
export function formatRunDate(runId: string): string {
  const d = utcDate(runId);
  return `${DAYS[d.getUTCDay()]}, ${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}`;
}

/** "2026-11" becomes "Nov 2026". */
export function formatMonthShort(monthId: string): string {
  const d = utcDate(monthId);
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

/** "2026-11" becomes "November 2026". */
export function formatMonthLong(monthId: string): string {
  const d = utcDate(monthId);
  return `${MONTHS_LONG[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

/** "2026-12-03T03:30:00.000Z" becomes "3:30 AM" (UTC). Null for no time or one that is not a time. */
export function formatTimeUtc(iso: string | null): string | null {
  if (iso === null) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const hours = d.getUTCHours();
  const minutes = String(d.getUTCMinutes()).padStart(2, "0");
  return `${hours % 12 === 0 ? 12 : hours % 12}:${minutes} ${hours < 12 ? "AM" : "PM"}`;
}

/** 50331648 becomes "48 MB"; a size is written with one decimal only when it needs one. */
export function formatBytes(bytes: number): string {
  const units: [string, number][] = [
    ["GB", 1024 ** 3],
    ["MB", 1024 ** 2],
    ["KB", 1024],
  ];
  for (const [unit, size] of units) {
    if (bytes >= size || (unit === "MB" && bytes === 0)) {
      const value = Math.round((bytes / size) * 10) / 10;
      return `${Number.isInteger(value) ? value : value.toFixed(1)} ${unit}`;
    }
  }
  return `${bytes} B`;
}

export function formatNumber(n: number): string {
  return n.toLocaleString("en-US");
}

/** "1 file", "3 files". */
export function plural(n: number, one: string, many: string = `${one}s`): string {
  return `${formatNumber(n)} ${n === 1 ? one : many}`;
}

/** Whole UTC days from a run date ("2026-11-30") to the day of `nowIso`. */
export function daysBetween(runId: string, nowIso: string): number {
  const now = new Date(nowIso);
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return Math.round((today - utcDate(runId).getTime()) / MS_PER_DAY);
}

/** "just now", "30 minutes ago", "4 hours ago", "2 days ago", counted from `nowIso` (when the page was read). */
export function agoText(iso: string, nowIso: string): string {
  const elapsed = Date.parse(nowIso) - Date.parse(iso);
  // A time that cannot be read is never shown as "NaN days ago". A time in the future (a clock a little ahead, or a
  // stamp from tomorrow) counts as zero, so it reads "just now".
  if (Number.isNaN(elapsed)) return "a while ago";
  const seconds = Math.max(0, Math.floor(elapsed / 1000));
  if (seconds < 60) return "just now";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${plural(minutes, "minute")} ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${plural(hours, "hour")} ago`;
  return `${plural(Math.floor(hours / 24), "day")} ago`;
}

/** "2026-11-30" becomes "Nov 30". */
export function formatDayShort(runId: string): string {
  const d = utcDate(runId);
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}`;
}
