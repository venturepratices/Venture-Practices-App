import { randomUUID } from "node:crypto";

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

// ---------------------------------------------------------------------------
// The write-then-look probe
// ---------------------------------------------------------------------------

/**
 * Comparing addresses (scratchRefusal above) cannot recognise every alias of the live database:
 * a trailing dot on the host, an IP address, a CNAME or a regional proxy host, Neon's
 * `?options=endpoint%3D...`, an older host format. So before the practice restore wipes anything it
 * proves the practice database is a DIFFERENT database by what it can do, not by what it is called:
 *
 *   1. on the practice connection: make a tiny table and insert a fresh random nonce (fixed SQL,
 *      the nonce as a parameter);
 *   2. on the live app connection, READ ONLY: does that table exist, and does it hold the nonce?
 *      If it does, both connections reach the same database;
 *   3. if the live side did not see it, the practice side must still see its OWN nonce (see below);
 *   4. whatever the outcome: delete the nonce row, then drop the table, from the practice side.
 *
 * Independent of every hostname form. Fail closed: anything that goes wrong is "unproven", never
 * "separate".
 *
 * Every statement names the schema, public."_backup_scratch_probe", because public is the schema the
 * restore itself writes to (restoreSnapshot goes through Prisma to "public"."<Table>"). An unqualified
 * name would follow each connection's own search_path (an address can set one), so the probe could
 * test a different schema from the one the restore wipes.
 *
 * Step 3 closes a race. Another probe finishing at the same moment drops the same table, and from
 * the live side a table that vanished looks exactly like a table that was never there. But if both
 * connections reach one database the vanished table took our row with it, so a probe that can no longer
 * show its own row has proved nothing and answers "unproven". A separate database keeps our row.
 *
 * In the aliased case step 1 has written the probe table and row into the live database; step 4 removes
 * both (it drops only this fixed-name table of ours, and a failed drop leaves an empty table that holds
 * nothing and is reused by the next probe).
 */

/** The practice connection: only what the probe needs (a Prisma client fits). */
export type ProbeClient = {
  $executeRawUnsafe(query: string): Promise<unknown>;
  $executeRaw(query: TemplateStringsArray, ...values: unknown[]): Promise<unknown>;
  $queryRaw(query: TemplateStringsArray, ...values: unknown[]): Promise<unknown>;
};
/** The live connection: reads only (a Prisma client fits). */
export type LiveReader = { $queryRaw(query: TemplateStringsArray, ...values: unknown[]): Promise<unknown> };

/** `separate`: proven different. `same`: the live database saw the nonce. `unproven`: a step failed or answered oddly. */
export type SeparateVerdict = "separate" | "same" | "unproven";

/** Never throws, and never returns an error's text. */
export async function proveScratchSeparate(scratch: ProbeClient, live: LiveReader, nonce: string = randomUUID()): Promise<SeparateVerdict> {
  let created = false;
  try {
    await scratch.$executeRawUnsafe('CREATE TABLE IF NOT EXISTS public."_backup_scratch_probe" (nonce text)');
    created = true;
    await scratch.$executeRaw`INSERT INTO public."_backup_scratch_probe" (nonce) VALUES (${nonce})`;

    const table = await live.$queryRaw`SELECT to_regclass('public._backup_scratch_probe')::text AS name`;
    if (!Array.isArray(table) || table.length !== 1) return "unproven";
    const name = (table[0] as { name?: unknown } | null)?.name;
    if (name !== null) {
      if (typeof name !== "string") return "unproven";
      const seen = await live.$queryRaw`SELECT 1 AS found FROM public."_backup_scratch_probe" WHERE nonce = ${nonce} LIMIT 1`;
      if (!Array.isArray(seen)) return "unproven";
      if (seen.length > 0) return "same";
    }

    // The live side did not see it. Before calling that "separate", the practice side must still hold its own row.
    const own = await scratch.$queryRaw`SELECT 1 AS found FROM public."_backup_scratch_probe" WHERE nonce = ${nonce} LIMIT 1`;
    return Array.isArray(own) && own.length === 1 ? "separate" : "unproven";
  } catch {
    return "unproven";
  } finally {
    if (created) {
      try {
        await scratch.$executeRaw`DELETE FROM public."_backup_scratch_probe" WHERE nonce = ${nonce}`;
      } catch {
        // A leftover probe row is harmless, and the verdict above stands.
      }
      try {
        await scratch.$executeRawUnsafe('DROP TABLE IF EXISTS public."_backup_scratch_probe"');
      } catch {
        // A leftover empty table is harmless too (the next probe reuses it), and the verdict above stands.
      }
    }
  }
}
