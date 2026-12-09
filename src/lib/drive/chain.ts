import { after } from "next/server";

import type { AdvanceResult } from "./advance";

/**
 * The chained links of the Drive backup, shared by the cron route (src/app/api/cron/backup-to-drive)
 * and the Backups page's "Back up now" action. One call does at most about 40 seconds of copying.
 * When the backup is not finished, the caller asks the cron route to continue
 * (?chain=<n+1>&run=<run id>, plus tidy=1 when only the tidy-up was put off), up to MAX_CHAIN times, plus ONE
 * tidy-only link past that (TIDY_LINK_CHAIN) when the last link finished the run but had no time left to tidy up.
 * The chain is only a speed-up: whatever it leaves undone, the 09:30 cron continues, because the
 * state lives in the Drive folders. Nothing here logs or returns the secret, an error or a URL.
 */

export const CRON_PATH = "/api/cron/backup-to-drive";
/** The last link that may copy (a fresh start is link 0). Past it, the 09:30 cron picks the backup up. */
export const MAX_CHAIN = 20;
/**
 * The one link past MAX_CHAIN, and only as a tidy link (tidy=1): the last link copies for its whole budget, so it
 * always puts its tidy-up off, and without this link the tidy-up would wait for the next cron. It can never be
 * followed by another link, whatever it answers.
 */
export const TIDY_LINK_CHAIN = MAX_CHAIN + 1;
const NEXT_LINK_WAIT_MS = 5_000;

export type NextLink = {
  /** Scheme and host of this app, no path. */
  origin: string;
  /** The CRON_SECRET, sent as the bearer. */
  secret: string;
  /** The number of the link to start. */
  chain: number;
  runId: string;
  /** The link exists only to do the tidy-up a slow link put off. */
  tidy: boolean;
};

/** The backup is unfinished, or the second vault is still being filled, or the tidy-up was put off for lack of time. */
export function needsAnotherLink(result: AdvanceResult): boolean {
  return result.status === "in-progress" || result.mirror?.status === "in-progress" || result.tidyDeferred;
}

/**
 * True when `link` is one the chain may run: 0 to MAX_CHAIN as they are, and TIDY_LINK_CHAIN only as a tidy link.
 * The route refuses everything else, and the senders below never send it.
 */
export function isValidLink(chain: number, tidy: boolean): boolean {
  if (!Number.isInteger(chain) || chain < 0) return false;
  return chain <= MAX_CHAIN || (chain === TIDY_LINK_CHAIN && tidy);
}

/**
 * True when `result`, the answer of link `chain`, calls for a next link and the chain has not reached its cap.
 * At the cap (link MAX_CHAIN) only a finished run whose tidy-up was put off gets one more link, the tidy-only link;
 * past that (TIDY_LINK_CHAIN and beyond) the answer is always no, so a loop is impossible.
 */
export function wantsNextLink(result: AdvanceResult, chain: number): boolean {
  if (chain >= TIDY_LINK_CHAIN) return false;
  if (chain === MAX_CHAIN) return result.tidyDeferred && result.status !== "in-progress";
  return needsAnotherLink(result);
}

/**
 * Asks the cron route to do link `link.chain`. The 5 second abort only stops WAITING: the called
 * function is not cancelled and keeps running to its own end, which is why its answer is not
 * needed. If the call never arrives nothing is lost: the 09:30 cron carries on from the Drive
 * folders. Errors are swallowed and the secret is never logged.
 */
export async function requestNextLink(link: NextLink): Promise<void> {
  if (!isValidLink(link.chain, link.tidy)) return; // never a link past the cap
  const url = `${link.origin}${CRON_PATH}?chain=${link.chain}&run=${link.runId}${link.tidy ? "&tidy=1" : ""}`;
  try {
    await fetch(url, { headers: { authorization: `Bearer ${link.secret}` }, signal: AbortSignal.timeout(NEXT_LINK_WAIT_MS) });
  } catch {
    // Timed out waiting (expected) or could not connect. Nothing to do either way.
  }
}

/** After the current answer is sent, asks the cron route for the next link. */
export function scheduleNextLink(link: NextLink): void {
  if (!isValidLink(link.chain, link.tidy)) return;
  after(() => requestNextLink(link));
}

type Env = Record<string, string | undefined>;

/** The only hosts that may be reached over plain http. (An IPv6 host name keeps its brackets in a URL.) */
const THIS_COMPUTER: ReadonlySet<string> = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Where an action (which has no incoming cron request to copy the origin from) sends the next link:
 * the app's own address from NEXT_PUBLIC_APP_URL, never from the request's Host header (that would
 * let a forged header decide where the secret goes), with CRON_SECRET. Null when either is missing
 * or the address is not https (plain http only for this computer: localhost, 127.0.0.1 and [::1], so
 * the secret never travels unencrypted to another host): the caller then does nothing and the cron
 * carries on.
 */
export function chainTarget(env: Env = process.env): { origin: string; secret: string } | null {
  const secret = env.CRON_SECRET;
  const address = env.NEXT_PUBLIC_APP_URL?.trim();
  if (!secret || secret.trim() === "" || !address) return null;
  try {
    const url = new URL(address);
    const usable = url.protocol === "https:" || (url.protocol === "http:" && THIS_COMPUTER.has(url.hostname));
    return usable ? { origin: url.origin, secret } : null;
  } catch {
    return null;
  }
}
