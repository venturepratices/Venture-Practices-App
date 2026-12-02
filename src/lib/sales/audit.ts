import { randomUUID } from "node:crypto";

import type { Prisma } from "@/generated/prisma/client";
import type { SalesActor } from "@/lib/sales/access";
import { ghlSyncIntent, type GhlSyncAudit } from "@/lib/sales/ghl-sync-intent";

/** Who made a change when it was not a person or a bot key: a rule, a webhook, or a data import. */
export type SalesSystemActor = { system: "rule" | "webhook" | "import" };

export type SalesAuditEntry = {
  entityType: string;
  entityId: string;
  action: string;
  before?: object;
  after?: object;
};

/** Where a change came from, when it came through a web request. */
export type SalesRequestMeta = { ipAddress: string | null; userAgent: string | null };

const REQUEST_META_MAX = 255;

/** Trimmed and capped at 255 characters; blank or missing becomes null. */
function cleanMeta(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed.slice(0, REQUEST_META_MAX) : null;
}

/**
 * The caller's IP address and user agent, for a history row. The IP is the first
 * hop of `x-forwarded-for` (the original client behind the proxies), else `x-real-ip`.
 */
export function requestMeta(req: Request): SalesRequestMeta {
  const firstHop = req.headers.get("x-forwarded-for")?.split(",")[0];
  return {
    ipAddress: cleanMeta(firstHop) ?? cleanMeta(req.headers.get("x-real-ip")),
    userAgent: cleanMeta(req.headers.get("user-agent")),
  };
}

/** The history row for one entry: who acted (refusing a bot that names no key), what changed, and from where. */
function auditRow(
  actor: SalesActor | SalesSystemActor,
  entry: SalesAuditEntry,
  meta: Partial<SalesRequestMeta>,
): Prisma.SalesAuditLogCreateManyInput {
  // A history row can never be fixed later, so a bot row without its key is refused outright.
  if (!("system" in actor) && actor.via === "bot" && !actor.botTokenId) {
    throw new Error("A bot change must name the bot key that made it.");
  }

  const who =
    "system" in actor
      ? { actorType: actor.system === "webhook" ? ("WEBHOOK" as const) : ("SYSTEM" as const), actorId: null, botTokenId: null }
      : actor.via === "bot"
        ? { actorType: "BOT" as const, actorId: actor.userId, botTokenId: actor.botTokenId }
        : { actorType: "USER" as const, actorId: actor.userId, botTokenId: null };

  return {
    ...who,
    entityType: entry.entityType,
    entityId: entry.entityId,
    action: entry.action,
    before: entry.before as Prisma.InputJsonObject | undefined,
    after: entry.after as Prisma.InputJsonObject | undefined,
    ipAddress: cleanMeta(meta.ipAddress),
    userAgent: cleanMeta(meta.userAgent),
  };
}

/**
 * The outbox row for one history row, or null when the change does not sync.
 * Never throws: a bug in the sync filter must not break the change it describes,
 * so a failure is logged and the change goes through unqueued.
 */
function outboxRow(
  actor: SalesActor | SalesSystemActor,
  entry: SalesAuditEntry,
  actorType: GhlSyncAudit["actorType"],
  auditLogId: string,
): Prisma.GhlSyncOutboxCreateManyInput | null {
  try {
    const intent = ghlSyncIntent({
      actorType,
      systemSource: "system" in actor && actor.system !== "webhook" ? actor.system : undefined,
      entityType: entry.entityType,
      entityId: entry.entityId,
      action: entry.action,
      before: entry.before,
      after: entry.after,
    });
    if (!intent) return null;
    return {
      kind: intent.kind,
      entityType: intent.entityType,
      entityId: intent.entityId,
      auditLogId,
      payload: intent.payload as Prisma.InputJsonObject,
      idempotencyKey: `${intent.kind}:${intent.entityId}:${auditLogId}`,
      // With the kill switch off the row is kept as history but the drain never picks it up.
      status: process.env.GHL_SYNC_ENABLED === "true" ? "pending" : "skipped",
      attempts: 0,
      nextAttemptAt: new Date(),
    };
  } catch (error) {
    console.warn("HighLevel sync intent failed; change kept, not queued:", error);
    return null;
  }
}

/** Runs an outbox write; a failure is logged and the change goes through unqueued. */
async function writeOutbox(write: () => Promise<unknown>): Promise<void> {
  try {
    await write();
  } catch (error) {
    console.warn("HighLevel outbox write failed; change kept, not queued:", error);
  }
}

/**
 * Adds one row to the locked history log, inside the caller's transaction so the
 * change and its history commit or roll back together. A bot is logged as BOT
 * under the person it works for, with the key that made the change; rules and
 * imports are SYSTEM with no person. Pass `requestMeta(request)` from a route.
 * A change that should reach HighLevel also queues an outbox row in the same
 * transaction.
 */
export async function recordSalesAudit(
  tx: Prisma.TransactionClient,
  actor: SalesActor | SalesSystemActor,
  entry: SalesAuditEntry,
  meta: Partial<SalesRequestMeta> = {},
): Promise<void> {
  const row = auditRow(actor, entry, meta);
  const created = await tx.salesAuditLog.create({ data: row });
  const auditLogId = (created as { id?: unknown } | null | undefined)?.id;
  if (typeof auditLogId !== "string") return;
  const outbox = outboxRow(actor, entry, row.actorType, auditLogId);
  if (outbox) await writeOutbox(() => tx.ghlSyncOutbox.create({ data: outbox }));
}

/**
 * Adds many rows in one insert, exactly the rows `recordSalesAudit` would write
 * one by one, inside the caller's transaction (a merge of contacts can touch
 * hundreds of deals, and one round trip each could outlast the transaction).
 * No rows, no insert. Rows that sync to HighLevel get their id up front so the
 * outbox rows can point at them, and are queued in one more insert.
 */
export async function recordSalesAuditMany(
  tx: Prisma.TransactionClient,
  actor: SalesActor | SalesSystemActor,
  entries: SalesAuditEntry[],
  meta: Partial<SalesRequestMeta> = {},
): Promise<void> {
  const data = entries.map((entry) => auditRow(actor, entry, meta));
  if (data.length === 0) return;

  const outbox: Prisma.GhlSyncOutboxCreateManyInput[] = [];
  const rows = data.map((row, i) => {
    const id = randomUUID();
    const queued = outboxRow(actor, entries[i], row.actorType, id);
    if (!queued) return row;
    outbox.push(queued);
    return { ...row, id };
  });

  await tx.salesAuditLog.createMany({ data: rows });
  if (outbox.length > 0) await writeOutbox(() => tx.ghlSyncOutbox.createMany({ data: outbox }));
}

function isEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  // A date only ever equals another date with the same time.
  if (a instanceof Date || b instanceof Date) {
    return a instanceof Date && b instanceof Date && a.getTime() === b.getTime();
  }
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  const aKeys = Object.keys(a);
  if (Array.isArray(a) !== Array.isArray(b) || aKeys.length !== Object.keys(b).length) return false;
  return aKeys.every((key) => isEqual((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]));
}

/**
 * The before/after pair for an edit, reduced to the keys that actually changed.
 * `updatedAt` always moves on a save, so it is left out as noise.
 */
export function auditDiff(before: object, after: object): { before: object; after: object } {
  const b = before as Record<string, unknown>;
  const a = after as Record<string, unknown>;
  const changedBefore: Record<string, unknown> = {};
  const changedAfter: Record<string, unknown> = {};
  for (const key of new Set([...Object.keys(b), ...Object.keys(a)])) {
    if (key === "updatedAt" || isEqual(b[key], a[key])) continue;
    if (key in b) changedBefore[key] = b[key];
    if (key in a) changedAfter[key] = a[key];
  }
  return { before: changedBefore, after: changedAfter };
}
