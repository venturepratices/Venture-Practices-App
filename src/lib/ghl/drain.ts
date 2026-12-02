import { after } from "next/server";

import type { GhlSyncOutbox } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";

import { LOCAL_RATE_LIMIT_MESSAGE, ghlClient, getGhlCreds, isGhlSyncEnabled, type GhlClient, type SendResult } from "./client";
import { getSyncConfig, type SyncConfig } from "./config";
import { senderFor } from "./senders";

export const MAX_ATTEMPTS = 10;
const BACKOFF_BASE_MS = 30_000;
const BACKOFF_CAP_MS = 60 * 60_000;
const RATE_LIMIT_PAUSE_MS = 10_000;
/** A row left `in_flight` this long belongs to a drain that died. */
const STALE_IN_FLIGHT_MS = 5 * 60_000;
const MAX_ERROR_CHARS = 500;

export type DrainResult = { picked: number; succeeded: number; failed: number; retried: number; skipped: number };
export type DrainDeps = { db?: typeof prisma; client?: GhlClient; config?: SyncConfig; now?: () => Date };

/** Ids this process is working on, so two overlapping drains here never take the same row. Other processes are held off by the status claim. */
const inFlight = new Set<string>();

/** Wait before attempt number `attempts` + 1: 30s doubling, capped at one hour. */
export function backoffMs(attempts: number): number {
  return Math.min(BACKOFF_BASE_MS * 2 ** attempts, BACKOFF_CAP_MS);
}

function skippedReason(result: SendResult): string | null {
  if (!result.ok) return null;
  const reason = (result.response as { skipped?: unknown } | null)?.skipped;
  return typeof reason === "string" ? reason : null;
}

export async function drainGhlOutboxBatch(limit = 25, deps: DrainDeps = {}): Promise<DrainResult> {
  const db = deps.db ?? prisma;
  const totals: DrainResult = { picked: 0, succeeded: 0, failed: 0, retried: 0, skipped: 0 };

  const config = deps.config ?? (await getSyncConfig(db));
  if (!config.enabled || config.pausedAt) return totals;
  const client = deps.client ?? ghlClient;
  const now = deps.now ?? (() => new Date());

  await db.ghlSyncOutbox.updateMany({
    where: { status: "in_flight", lastAttemptAt: { lt: new Date(now().getTime() - STALE_IN_FLIGHT_MS) } },
    data: { status: "pending" },
  });

  const rows: GhlSyncOutbox[] = await db.ghlSyncOutbox.findMany({
    where: { status: "pending", nextAttemptAt: { lte: now() }, id: { notIn: [...inFlight] } },
    orderBy: { createdAt: "asc" },
    take: limit,
  });

  for (const row of rows) {
    const claimed = await db.ghlSyncOutbox.updateMany({
      where: { id: row.id, status: "pending" },
      data: { status: "in_flight", lastAttemptAt: now() },
    });
    if (claimed.count === 0) {
      totals.skipped += 1;
      continue;
    }
    totals.picked += 1;
    inFlight.add(row.id);
    try {
      const stop = await settle(db, row, client, config, now, totals);
      if (stop) break;
    } finally {
      inFlight.delete(row.id);
    }
  }
  return totals;
}

/** Runs one claimed row and writes its outcome. Returns true when the batch should stop (our rate limit is spent). */
async function settle(
  db: typeof prisma,
  row: GhlSyncOutbox,
  client: GhlClient,
  config: SyncConfig,
  now: () => Date,
  totals: DrainResult,
): Promise<boolean> {
  const sender = senderFor(row.kind);
  let result: SendResult;
  if (!sender) {
    result = { ok: false, retryable: false, error: `no sender for kind ${row.kind}` };
  } else {
    try {
      result = await sender(row, { client, config, prisma: db });
    } catch (error) {
      // An unexpected throw (a database blip, say) is worth another try.
      result = { ok: false, retryable: true, error: error instanceof Error ? error.message : String(error) };
    }
  }

  if (result.ok) {
    const reason = skippedReason(result);
    await db.ghlSyncOutbox.update({
      where: { id: row.id },
      data: {
        status: reason ? "skipped" : "succeeded",
        succeededAt: reason ? null : now(),
        lastError: reason,
        ghlResponse: (result.response ?? { ok: true }) as never,
      },
    });
    if (reason) totals.skipped += 1;
    else totals.succeeded += 1;
    return false;
  }

  const error = result.error.slice(0, MAX_ERROR_CHARS);

  if (result.retryable && result.error === LOCAL_RATE_LIMIT_MESSAGE) {
    // Our own limiter: not the row's fault. Put it back untouched and leave the rest of the batch for later.
    await db.ghlSyncOutbox.update({
      where: { id: row.id },
      data: { status: "pending", nextAttemptAt: new Date(now().getTime() + RATE_LIMIT_PAUSE_MS) },
    });
    totals.skipped += 1;
    return true;
  }

  const attempts = row.attempts + 1;
  if (result.retryable && attempts < MAX_ATTEMPTS) {
    await db.ghlSyncOutbox.update({
      where: { id: row.id },
      data: {
        status: "pending",
        attempts,
        lastError: error,
        nextAttemptAt: new Date(now().getTime() + backoffMs(attempts)),
      },
    });
    totals.retried += 1;
    return false;
  }

  await db.ghlSyncOutbox.update({ where: { id: row.id }, data: { status: "failed", attempts, lastError: error } });
  totals.failed += 1;
  return false;
}

/** Drains after the response is sent. Outside a request there is nothing to attach to, which is fine: the daily cron catches up. */
export function scheduleGhlDrain(): void {
  // Both checks are env-only (no DB): a mutation hits this on every write, and we
  // do not want to pay a `getSyncConfig` round trip just to find out sync is off.
  // `drainGhlOutboxBatch` re-checks the full config (including pausedAt) before it runs.
  if (!getGhlCreds() || !isGhlSyncEnabled()) return;
  try {
    after(() => drainGhlOutboxBatch().catch((error) => console.warn("ghl drain failed", error)));
  } catch {
    // `after` throws outside a request scope.
  }
}
