import { NextResponse } from "next/server";

import { reportCronFailure } from "@/lib/cron-failure";
import { advanceBackup } from "@/lib/drive/advance";
import { MAX_CHAIN, TIDY_LINK_CHAIN, isValidLink, scheduleNextLink, wantsNextLink } from "@/lib/drive/chain";
import { isRunId } from "@/lib/drive/format";
import { checkBearer } from "@/lib/secret-compare";

// Prisma + the Neon WebSocket driver require the Node.js runtime, not Edge.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// Hobby caps functions at 60 seconds; a slice of the backup spends at most about 40 of them.
export const maxDuration = 60;

/** The read-back check runs in this UTC hour (the 09:30 cron). */
const VERIFY_HOUR_UTC = 9;

/**
 * Daily backup of the database and the uploaded files into Google Drive, triggered by the two
 * Vercel Cron entries in vercel.json (03:30 and 09:30 UTC). Authenticated by CRON_SECRET like
 * every other cron route. The work is advanceBackup (src/lib/drive/advance.ts).
 *
 * One call does at most about 40 seconds of copying. When the backup is not finished, this
 * route asks itself to continue (?chain=<n+1>&run=<run id>) after it has answered, up to 20
 * times. When a call ran out of time for the tidy-up that follows a finished backup, the next
 * link carries tidy=1 and does only that. The 20th link always spends its whole budget finishing
 * the run, so it gets ONE more link (21, accepted only with tidy=1 and a run id) for the tidy-up;
 * nothing is ever scheduled after link 21. The chain is only a speed-up: whatever it leaves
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
  // Link 21 is the one tidy-only link past the cap: only with tidy=1, and only for a named run like any tidy link.
  const tidyOnlyLinkWithoutRun = chain === TIDY_LINK_CHAIN && run === null;
  if (chain === null || tidy === null || (run !== null && !isRunId(run)) || !isValidLink(chain, tidy) || tidyOnlyLinkWithoutRun) {
    return NextResponse.json({ ok: false, error: "Bad request" }, { status: 400 });
  }

  try {
    const result = await advanceBackup({
      chain,
      // Only a fresh start or a tidy link in the 09:00 hour: other chained links are never the daily check.
      verify: (chain === 0 || tidy) && new Date().getUTCHours() === VERIFY_HOUR_UTC,
      runId: run ?? undefined,
      tidy,
      // The cap of the chain: this link cannot ask for more copying, so the backup finishes the run as partial.
      lastLink: chain >= MAX_CHAIN,
    });

    if ("skipped" in result) {
      if (result.skipped === "drive-not-configured") {
        console.warn("Drive backup is not configured (GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON and GOOGLE_DRIVE_BACKUP_FOLDER_ID), so nothing was backed up");
        return NextResponse.json({ ok: false, skipped: result.skipped });
      }
      return NextResponse.json({ ok: true, skipped: result.skipped });
    }

    if (wantsNextLink(result, chain)) {
      scheduleNextLink({
        // Safe to take from the request: checkBearer already proved the caller holds CRON_SECRET.
        origin: new URL(request.url).origin,
        secret: process.env.CRON_SECRET ?? "",
        chain: chain + 1,
        runId: result.runId,
        tidy: result.tidyDeferred,
      });
    }
    return NextResponse.json({ ok: true, ...result });
  } catch (error) {
    // advanceBackup has already alerted the admins. Only the kind of error is logged, never its text.
    const kind = failureKind(error);
    console.warn(`Drive backup failed (${kind})`);
    // Sentry hears of it too (every cron route must), but never the raw error: its message, stack or cause can
    // hold a file name, an id, a URL or key material. A fresh error with the kind only goes instead.
    await reportCronFailure("backup-to-drive", sanitizedFailure(kind));
    return NextResponse.json({ ok: false, error: "Backup failed" }, { status: 500 });
  }
}

/** The error's class name when that is a plain identifier, else "unknown error": a name is code-defined, but it is not trusted to be harmless. */
function failureKind(error: unknown): string {
  return error instanceof Error && /^[A-Za-z][A-Za-z0-9_]{0,59}$/.test(error.name) ? error.name : "unknown error";
}

/** What Sentry gets: no message, stack or cause of the original, only its kind. */
function sanitizedFailure(kind: string): Error {
  const safe = new Error(`Drive backup failed (${kind})`);
  safe.name = "DriveBackupFailure";
  return safe;
}

/** Absent means a fresh start (0). Otherwise a whole number from 0 to TIDY_LINK_CHAIN (21 only as a tidy link: isValidLink), or null. */
function parseChain(raw: string | null): number | null {
  if (raw === null) return 0;
  if (!/^\d{1,2}$/.test(raw)) return null;
  const chain = Number(raw);
  return chain <= TIDY_LINK_CHAIN ? chain : null;
}

/** Absent means no (false); "1" means a tidy link (true); anything else is not accepted (null). */
function parseTidy(raw: string | null): boolean | null {
  if (raw === null) return false;
  return raw === "1" ? true : null;
}
