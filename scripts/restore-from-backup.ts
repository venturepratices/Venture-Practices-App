import "dotenv/config";

import { readFileSync } from "node:fs";

import { PrismaClient } from "../src/generated/prisma/client";
import { PrismaNeon } from "@prisma/adapter-neon";
import { neonConfig } from "@neondatabase/serverless";
import ws from "ws";

import { type RestorableSnapshot, restoreSnapshot } from "../src/lib/restore-snapshot";

/**
 * Restores a database snapshot produced by src/lib/backup.ts back into a
 * Postgres database.
 *
 * SAFETY: point DATABASE_URL at a THROWAWAY / branch database, never production:
 * this wipes and repopulates every table. Its two jobs are (1) the real recovery
 * tool if Neon is ever lost, and (2) proving a snapshot actually round-trips.
 *
 * The wipe and insert order lives in src/lib/restore-snapshot.ts, shared with
 * the Google Drive vault restore (scripts/restore-from-drive-backup.ts), which
 * adds verification, decryption and safety checks. This script is the thin
 * wrapper for the single JSON file in Vercel Blob.
 *
 * Usage (from the project root):
 *   npx tsx scripts/restore-from-backup.ts path/to/backup.json
 */

neonConfig.webSocketConstructor = ws;

async function main() {
  const filePath = process.argv[2];
  if (!filePath) {
    console.error("Usage: npx tsx scripts/restore-from-backup.ts <path-to-backup.json>");
    process.exit(1);
  }

  if (!process.env.DATABASE_URL) {
    console.error("DATABASE_URL is not set. Point it at a throwaway/branch database.");
    process.exit(1);
  }

  // No reviver: timestamps stay the ISO text they were written as and Prisma reads them for DateTime columns.
  // A reviver would also turn text and JSON values that merely look like a timestamp into Dates.
  const snapshot = JSON.parse(readFileSync(filePath, "utf8")) as RestorableSnapshot;

  console.log(`Restoring snapshot v${snapshot.version} from ${snapshot.createdAt}`);
  console.log("Row counts in snapshot:", snapshot.counts);

  const adapter = new PrismaNeon({ connectionString: process.env.DATABASE_URL });
  const prisma = new PrismaClient({ adapter });

  try {
    // Warnings print as they happen: the wipe warnings before anything is deleted.
    const { restored, mismatches } = await restoreSnapshot(prisma, snapshot, {
      onWarning: (message) => console.warn(message),
    });

    console.log("Row counts after restore:", restored);

    if (mismatches.length > 0) {
      console.error(
        // The em dash is written as a character code so this file holds no literal one; the printed message is unchanged.
        `MISMATCH ${String.fromCharCode(0x2014)} these tables did not restore to their snapshot counts:`,
        mismatches.map(([key, expected]) => [key, expected]),
      );
      process.exitCode = 1;
    } else {
      console.log("All table counts match the snapshot. Restore complete.");
    }
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
