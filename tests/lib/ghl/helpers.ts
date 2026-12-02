import { vi } from "vitest";

import type { GhlSyncOutbox } from "@/generated/prisma/client";
import type { SyncConfig } from "@/lib/ghl/config";
import type { SyncContext } from "@/lib/ghl/senders/shared";

export const baseConfig: SyncConfig = {
  enabled: true,
  locationId: "loc1",
  pipelineMap: { "direct-mail": { ghlPipelineId: "gp1" } },
  stageMap: { "direct-mail:proposal": { ghlStageId: "gs1" } },
  lostReasonMap: { Price: { ghlLostReasonId: "lr1" } },
  customFieldMap: { zip: { ghlCustomFieldId: "cf1" } },
  tagForArchived: "sales-archived",
  pausedAt: null,
};

/** A sender context whose client and database are all spies. `db` adds or overrides model delegates. */
export function makeCtx(db: Record<string, unknown> = {}, config: Partial<SyncConfig> = {}) {
  const client = {
    get: vi.fn(async (_path: string) => ({}) as unknown),
    post: vi.fn(async (_path: string, _body: unknown) => ({}) as unknown),
    put: vi.fn(async (_path: string, _body: unknown) => ({}) as unknown),
    delete: vi.fn(async (_path: string, _body?: unknown) => ({}) as unknown),
  };
  const outbox = {
    create: vi.fn(async (_args: unknown) => ({})),
    createMany: vi.fn(async (_args: unknown) => ({ count: 0 })),
    findFirst: vi.fn(async (_args: unknown) => null),
    update: vi.fn(async (_args: unknown) => ({})),
  };
  const prisma = { ghlSyncOutbox: outbox, ...db };
  const ctx = { client, config: { ...baseConfig, ...config }, prisma } as unknown as SyncContext;
  return { ctx, client, outbox, prisma };
}

export function makeRow(
  kind: string,
  entityId: string,
  payload: { before?: object | null; after?: object | null } = {},
  extra: Partial<GhlSyncOutbox> = {},
): GhlSyncOutbox {
  return {
    id: "row1",
    kind,
    entityType: "X",
    entityId,
    auditLogId: null,
    payload: { before: null, after: null, ...payload },
    idempotencyKey: `${kind}:${entityId}`,
    status: "pending",
    attempts: 0,
    nextAttemptAt: new Date(0),
    lastError: null,
    lastAttemptAt: null,
    ghlRequest: null,
    ghlResponse: null,
    succeededAt: null,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    ...extra,
  } as GhlSyncOutbox;
}
