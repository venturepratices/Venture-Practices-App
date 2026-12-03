import { assertSafeTarget } from "./restore";

/**
 * The one place that decides whether the Backups page may restore into the practice database.
 * The dashboard asks it to enable the choice, and the action asks it again before it touches
 * anything: a practice restore wipes its target, so it must never be the live database.
 *
 * The identity rule itself (same host without "-pooler", same port and database name, whatever
 * the password) is assertSafeTarget's, shared with the command line restore. Every sentence here
 * is fixed text: neither address (they hold a password) ever appears in one.
 */

type Env = Record<string, string | undefined>;

export const SCRATCH_VAR = "BACKUP_SCRATCH_DATABASE_URL";

const NOT_SET = `${SCRATCH_VAR} is not set. A practice restore needs a throwaway database to restore into, so it is switched off.`;
const LIVE_NOT_SET = "DATABASE_URL is not set, so the app cannot tell the practice database apart from the live one. The practice restore is switched off.";
const NOT_AN_ADDRESS = `${SCRATCH_VAR} or DATABASE_URL is not a database address, so the practice restore is switched off.`;
const SAME_AS_LIVE = `${SCRATCH_VAR} points at the live database. A restore erases its target, so the practice restore is switched off. Use a separate throwaway database.`;

/** A fixed sentence saying why a practice restore must not run, or null when it may. Never throws. */
export function scratchRefusal(env: Env): string | null {
  const scratch = env[SCRATCH_VAR]?.trim();
  const live = env.DATABASE_URL?.trim();
  if (!scratch) return NOT_SET;
  if (!live) return LIVE_NOT_SET;
  if (!isAddress(scratch) || !isAddress(live)) return NOT_AN_ADDRESS;
  try {
    // Zero team members and wiping allowed: only the same-database rule can refuse here.
    assertSafeTarget(scratch, live, 0, true);
  } catch {
    return SAME_AS_LIVE;
  }
  return null;
}

/** The practice database address, trimmed, or null when the guard refuses. */
export function scratchUrl(env: Env): string | null {
  return scratchRefusal(env) === null ? (env[SCRATCH_VAR] as string).trim() : null;
}

function isAddress(text: string): boolean {
  try {
    new URL(text);
    return true;
  } catch {
    return false;
  }
}
