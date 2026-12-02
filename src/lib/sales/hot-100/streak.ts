const DAY_MS = 86_400_000;

/** The UTC calendar day of a date, as "YYYY-MM-DD". */
export function toDayKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/**
 * Consecutive UTC days with at least one Do-It, counting back from today. The
 * streak may start today or yesterday, so a working day can begin without
 * resetting it. A gap ends the streak; no entry today or yesterday is 0.
 */
export function streakOf(doItDays: Date[], now: Date): number {
  const days = new Set(doItDays.map(toDayKey));
  let cursor = new Date(now.getTime());
  if (!days.has(toDayKey(cursor))) {
    cursor = new Date(cursor.getTime() - DAY_MS);
    if (!days.has(toDayKey(cursor))) return 0;
  }
  let count = 0;
  while (days.has(toDayKey(cursor))) {
    count += 1;
    cursor = new Date(cursor.getTime() - DAY_MS);
  }
  return count;
}
