export type Heat = "hot" | "warm" | "stale";

const DAY_MS = 86_400_000;

/** Hot within 7 days of the last touch, warm within 14, stale after that (or never touched). */
export function heatOf(lastTouchAt: Date | null, now: Date): Heat {
  if (!lastTouchAt) return "stale";
  const days = (now.getTime() - lastTouchAt.getTime()) / DAY_MS;
  if (days <= 7) return "hot";
  if (days <= 14) return "warm";
  return "stale";
}
