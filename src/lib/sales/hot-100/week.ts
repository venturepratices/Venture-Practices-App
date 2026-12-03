// Pure date helpers for Hot 100. Kept out of service.ts so unit tests
// (and any client-safe caller) can import mondayOf without pulling in
// Prisma or the server-only barrier.

const DAY_MS = 86_400_000;

/** Monday 00:00 UTC of the week containing `date`. */
export function mondayOf(date: Date): Date {
  const day = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const sinceMonday = (day.getUTCDay() + 6) % 7;
  return new Date(day.getTime() - sinceMonday * DAY_MS);
}
