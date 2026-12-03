import { NextResponse, after } from "next/server";

import { advanceBackup, type AdvanceResult } from "@/lib/drive/advance";
import { isRunId } from "@/lib/drive/format";
import { checkBearer } from "@/lib/secret-compare";

// Prisma + the Neon WebSocket driver require the Node.js runtime, not Edge.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// Hobby caps functions at 60 seconds; a slice of the backup spends at most about 40 of them.
export const maxDuration = 60;

const PATH = "/api/cron/backup-to-drive";
/** The last link of a chain (a fresh start is link 0). Past it, the 09:30 cron picks the backup up. */
const MAX_CHAIN = 20;
/** The read-back check runs in this UTC hour (the 09:30 cron). */
const VERIFY_HOUR_UTC = 9;
const NEXT_LINK_WAIT_MS = 5_000;

/**
 * Daily backup of the database and the uploaded files into Google Drive, triggered by the two
 * Vercel Cron entries in vercel.json (03:30 and 09:30 UTC). Authenticated by CRON_SECRET like
 * every other cron route. The work is advanceBackup (src/lib/drive/advance.ts).
 *
 * One call does at most about 40 seconds of copying. When the backup is not finished, this
 * route asks itself to continue (?chain=<n+1>&run=<run id>) after it has answered, up to 20
 * times. When a call ran out of time for the tidy-up that follows a finished backup, the next
 * link carries tidy=1 and does only that. The chain is only a speed-up: whatever it leaves
 * undone, the 09:30 cron continues, because the state lives in the Drive folders, not in the chain.
 *
 * Answers never carry error text, key material, URLs or file names: only counts and states.
 */
export async function GET(request: Request) {
  if (!checkBearer(request, process.env.CRON_SECRET)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const query = new URL(request.url).searchParams;
  const chain = parseChain(query.get("chain"));
  const run = query.get("run");
  const tidy = parseTidy(query.get("tidy"));
  if (chain === null || tidy === null || (run !== null && !isRunId(run))) {
    return NextResponse.json({ ok: false, error: "Bad request" }, { status: 400 });
  }

  try {
    const result = await advanceBackup({
      chain,
      // Only a fresh start or a tidy link in the 09:00 hour: other chained links are never the daily check.
      verify: (chain === 0 || tidy) && new Date().getUTCHours() === VERIFY_HOUR_UTC,
      runId: run ?? undefined,
      tidy,
    });

    if ("skipped" in result) {
      if (result.skipped === "drive-not-configured") {
        console.warn("Drive backup is not configured (GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON and GOOGLE_DRIVE_BACKUP_FOLDER_ID), so nothing was backed up");
        return NextResponse.json({ ok: false, skipped: result.skipped });
      }
      return NextResponse.json({ ok: true, skipped: result.skipped });
    }

    if (needsAnotherLink(result) && chain < MAX_CHAIN) scheduleNextLink(request, chain + 1, result.runId, result.tidyDeferred);
    return NextResponse.json({ ok: true, ...result });
  } catch (error) {
    // advanceBackup has already alerted the admins. Only the kind of error is logged, never its text.
    console.warn(`Drive backup failed (${error instanceof Error ? error.name : "unknown error"})`);
    return NextResponse.json({ ok: false, error: "Backup failed" }, { status: 500 });
  }
}

/** Absent means a fresh start (0). Otherwise a whole number from 0 to MAX_CHAIN, or null. */
function parseChain(raw: string | null): number | null {
  if (raw === null) return 0;
  if (!/^\d{1,2}$/.test(raw)) return null;
  const chain = Number(raw);
  return chain <= MAX_CHAIN ? chain : null;
}

/** Absent means no (false); "1" means a tidy link (true); anything else is not accepted (null). */
function parseTidy(raw: string | null): boolean | null {
  if (raw === null) return false;
  return raw === "1" ? true : null;
}

/** The backup is unfinished, or the second vault is still being filled, or the tidy-up was put off for lack of time. */
function needsAnotherLink(result: AdvanceResult): boolean {
  return result.status === "in-progress" || result.mirror?.status === "in-progress" || result.tidyDeferred;
}

/**
 * After this answer is sent, asks the same route to do the next slice. The 5 second abort only
 * stops WAITING: the called function is not cancelled and keeps running to its own end, which is
 * why its answer is not needed. If the call never arrives, nothing is lost: the 09:30 cron
 * carries on from the Drive folders. Errors are swallowed and the secret is never logged.
 */
function scheduleNextLink(request: Request, nextChain: number, runId: string, tidy: boolean): void {
  const url = `${new URL(request.url).origin}${PATH}?chain=${nextChain}&run=${runId}${tidy ? "&tidy=1" : ""}`;
  const secret = process.env.CRON_SECRET ?? "";
  after(async () => {
    try {
      await fetch(url, { headers: { authorization: `Bearer ${secret}` }, signal: AbortSignal.timeout(NEXT_LINK_WAIT_MS) });
    } catch {
      // Timed out waiting (expected) or could not connect. Nothing to do either way.
    }
  });
}
