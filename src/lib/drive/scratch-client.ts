import { neonConfig } from "@neondatabase/serverless";
import { PrismaNeon } from "@prisma/adapter-neon";
import ws from "ws";

import { PrismaClient } from "@/generated/prisma/client";

/**
 * The database client for the practice (scratch) database, built exactly as the command line
 * restore builds its client (scripts/restore-from-drive-backup.ts): Neon addresses
 * (`*.neon.tech`) use the Neon driver, as the app itself does; anything else uses the plain
 * Postgres driver. Only the Backups page's practice restore calls this, and only after
 * scratchRefusal (scratch-guard.ts) has agreed, so the address is never the live database.
 *
 * Loaded on demand (dynamic import) so the check and verify paths never load a database client.
 * The caller disconnects it.
 */
export async function createScratchClient(url: string): Promise<PrismaClient> {
  let host = "";
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    // An address that does not parse goes to the Postgres driver, which refuses it.
  }
  if (host.endsWith("neon.tech")) {
    neonConfig.webSocketConstructor = ws;
    return new PrismaClient({ adapter: new PrismaNeon({ connectionString: url }) });
  }
  // The plain Postgres driver is only needed for a non-Neon practice database, so it is loaded only then.
  const { PrismaPg } = await import("@prisma/adapter-pg");
  return new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
}
