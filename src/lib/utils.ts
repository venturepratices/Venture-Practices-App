import { clsx, type ClassValue } from "clsx"
import { twMerge } from "tailwind-merge"

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}

// The whole team operates out of Charlotte, NC — every date/time shown in the
// app is displayed in this zone, regardless of the server's or viewer's own
// local timezone, so "due 7/31" always means 7/31 in Ben's timezone for
// everyone looking at it.
export const APP_TIME_ZONE = "America/New_York";

export function formatDate(date: Date | string, options?: Intl.DateTimeFormatOptions) {
  const d = typeof date === "string" ? new Date(date) : date;
  return d.toLocaleDateString("en-US", { timeZone: APP_TIME_ZONE, ...options });
}

export function formatDateTime(date: Date | string) {
  const d = typeof date === "string" ? new Date(date) : date;
  const time = d.toLocaleTimeString("en-US", { timeZone: APP_TIME_ZONE, hour: "2-digit", minute: "2-digit" });
  return `${formatDate(d)} at ${time}`;
}

/**
 * A `Deadline: ...` bullet for a notification's `lines`, or `[]` when the
 * task has none — spread into a `lines` array (`...deadlineLine(task.deadline)`)
 * so every notification that touches a task mentions its deadline when one
 * exists, without every call site re-deriving the same conditional.
 */
export function deadlineLine(deadline: Date | null | undefined): string[] {
  return deadline ? [`Deadline: ${formatDate(deadline)}`] : [];
}

/**
 * For a CALENDAR DATE stored at exact UTC midnight (campaign dates, meeting
 * dates): reads it back in UTC, so it shows the day that was picked. These are
 * not deadlines (see the deadline convention below), and formatDate() would show
 * them as the evening before.
 */
export function formatCalendarDate(date: Date | string, options?: Intl.DateTimeFormatOptions) {
  return formatDate(date, { ...options, timeZone: "UTC" });
}

export function formatCurrency(cents: number) {
  return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(cents / 100);
}

// Computes how far the wall-clock time in `timeZone` leads UTC at `date` —
// i.e. Date.UTC(<wall-clock parts>) - date.getTime(). Needed because a fixed
// UTC offset can't represent a timezone with DST across the year.
function tzLeadMs(date: Date, timeZone: string): number {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone,
      hour12: false,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    })
      .formatToParts(date)
      .map((p) => [p.type, p.value])
  );
  const hour = Number(parts.hour) % 24; // Intl can report "24" for midnight
  // formatToParts has no milliseconds, so carry them over from `date` —
  // otherwise endOfDay()'s 23:59:59.999 loses ~1s here and lands on the
  // NEXT day's 00:00:00.998.
  const asUtc =
    Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), hour, Number(parts.minute), Number(parts.second)) +
    date.getUTCMilliseconds();
  return asUtc - date.getTime();
}

/**
 * End of the given calendar day IN THE APP'S TIMEZONE (not the server's), so
 * a "to" date in a range filter includes that whole day for the team in
 * Charlotte, NC regardless of what timezone the server happens to run in.
 */
export function endOfDay(dateString: string): Date {
  const wallClockAsUtc = new Date(`${dateString}T23:59:59.999Z`);
  const lead = tzLeadMs(wallClockAsUtc, APP_TIME_ZONE);
  return new Date(wallClockAsUtc.getTime() - lead);
}

/** Start of the given calendar day in the app's timezone — see endOfDay(). */
export function startOfDay(dateString: string): Date {
  const wallClockAsUtc = new Date(`${dateString}T00:00:00.000Z`);
  const lead = tzLeadMs(wallClockAsUtc, APP_TIME_ZONE);
  return new Date(wallClockAsUtc.getTime() - lead);
}

/** Today's date as "YYYY-MM-DD" in the app's timezone, not the server's. */
export function todayDateString(): string {
  return new Date().toLocaleDateString("en-CA", { timeZone: APP_TIME_ZONE });
}

/**
 * Whole calendar days between today and `deadline`, both read in the app's
 * timezone (not raw millisecond subtraction, which would be off by one
 * around each day's boundary depending on what time of day the deadline was
 * set). Negative once the deadline's calendar day has passed. Used by the
 * priority auto-escalation cron (see src/app/api/cron/priority-auto-escalate).
 */
export function daysUntilDue(deadline: Date): number {
  const deadlineDateString = deadline.toLocaleDateString("en-CA", { timeZone: APP_TIME_ZONE });
  const msPerDay = 24 * 60 * 60 * 1000;
  return Math.round((startOfDay(deadlineDateString).getTime() - startOfDay(todayDateString()).getTime()) / msPerDay);
}

/**
 * --- The deadline convention ---
 *
 * A deadline is a CALENDAR DATE someone picked, not an instant. It's stored
 * as the last millisecond of that date in the app's timezone, so that:
 *   - `formatDate()` (which renders in the app's timezone) shows the day the
 *     person actually picked, and
 *   - "overdue" means the day has genuinely ended for the team.
 *
 * Storing UTC midnight instead — the old `new Date("2026-10-12")` — displayed
 * as the day before for everyone east of UTC-0 and tripped the overdue check
 * at 8pm the previous evening.
 *
 * Always pair these two: `deadlineFromDateInput` on the way in from an
 * `<input type="date">`, `dateInputValue` on the way back out to one. Reading
 * a stored deadline with `.toISOString().slice(0, 10)` re-introduces the bug,
 * because end-of-day here is the NEXT day in UTC.
 */
export function deadlineFromDateInput(dateString: string): Date {
  return endOfDay(dateString);
}

/** The "YYYY-MM-DD" for an `<input type="date">`, read in the app's timezone. */
export function dateInputValue(date: Date | string): string {
  const d = typeof date === "string" ? new Date(date) : date;
  return d.toLocaleDateString("en-CA", { timeZone: APP_TIME_ZONE });
}

/**
 * Snaps a deadline that was COMPUTED as an instant (a recurring task's next
 * occurrence, a workflow/campaign stage offset) onto the convention above, so
 * computed and hand-picked deadlines behave identically.
 */
export function normalizeDeadline(date: Date): Date {
  return endOfDay(dateInputValue(date));
}

// Calendar math on a "YYYY-MM-DD" string. Deliberately done with Date.UTC
// rather than setDate/setMonth on a real deadline: those read the SERVER's
// local timezone, so the same recurring task advanced differently on a
// developer's machine than on the UTC production box.
export function addDaysToDateString(dateString: string, days: number): string {
  const [y, m, d] = dateString.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString().slice(0, 10);
}

/**
 * Adding months clamps to the end of the target month, so a task repeating
 * monthly on the 31st lands on Feb 28 rather than skidding into March (which
 * is what plain `setMonth` does).
 */
export function addMonthsToDateString(dateString: string, months: number): string {
  const [y, m, d] = dateString.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, 1));
  dt.setUTCMonth(dt.getUTCMonth() + months);
  const lastDayOfTargetMonth = new Date(Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth() + 1, 0)).getUTCDate();
  dt.setUTCDate(Math.min(d, lastDayOfTargetMonth));
  return dt.toISOString().slice(0, 10);
}

/**
 * A wall-clock date + time (e.g. "2026-08-05", "14:30") interpreted in the
 * given IANA timezone (defaults to the app's Charlotte, NC zone), converted
 * to the correct UTC instant — same technique as endOfDay(). Used by the Team
 * Availability picker, which lets the viewer pick their own zone (e.g. "2pm
 * Pacific") rather than always assuming Charlotte, NC.
 */
export function zonedDateTime(dateString: string, timeString: string, timeZone: string = APP_TIME_ZONE): Date {
  const wallClockAsUtc = new Date(`${dateString}T${timeString}:00.000Z`);
  const lead = tzLeadMs(wallClockAsUtc, timeZone);
  return new Date(wallClockAsUtc.getTime() - lead);
}

export function initialsOf(name: string) {
  const parts = name.trim().split(/\s+/);
  return parts
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() ?? "")
    .join("");
}
