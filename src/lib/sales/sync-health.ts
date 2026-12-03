import { z } from "zod";

import { getSyncConfig } from "@/lib/ghl/config";
import { prisma } from "@/lib/prisma";

// What the Sync health screen and its GET route show: outbox counters, the last
// 50 rows, and the sync settings. Reads only. The token is never read, only
// whether one is set.

export const OUTBOX_STATUSES = ["pending", "in_flight", "succeeded", "failed", "skipped"] as const;

export type SyncHealth = {
  counters: { pending: number; succeededToday: number; failed: number; skipped: number };
  rows: {
    id: string;
    kind: string;
    entityType: string;
    entityId: string;
    status: string;
    attempts: number;
    lastError: string | null;
    createdAt: string;
  }[];
  config: {
    enabled: boolean;
    paused: boolean;
    pausedAt: string | null;
    tokenPresent: boolean;
    locationId: string | null;
    tagForArchived: string;
    counts: { pipelines: number; stages: number; lostReasons: number; customFields: number };
  };
};

const ERROR_PREVIEW = 160;

function startOfTodayUtc(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

export async function loadSyncHealth(now: Date = new Date()): Promise<SyncHealth> {
  const [grouped, succeededToday, rows, config] = await Promise.all([
    prisma.ghlSyncOutbox.groupBy({ by: ["status"], _count: { _all: true } }),
    prisma.ghlSyncOutbox.count({ where: { status: "succeeded", succeededAt: { gte: startOfTodayUtc(now) } } }),
    prisma.ghlSyncOutbox.findMany({
      orderBy: { createdAt: "desc" },
      take: 50,
      select: {
        id: true,
        kind: true,
        entityType: true,
        entityId: true,
        status: true,
        attempts: true,
        lastError: true,
        createdAt: true,
      },
    }),
    getSyncConfig(),
  ]);

  const byStatus = new Map(grouped.map((g) => [g.status, g._count._all]));
  const count = (status: string) => byStatus.get(status) ?? 0;

  return {
    counters: {
      // A row being sent right now is still waiting to finish.
      pending: count("pending") + count("in_flight"),
      succeededToday,
      failed: count("failed"),
      skipped: count("skipped"),
    },
    rows: rows.map((row) => ({
      ...row,
      lastError: row.lastError ? row.lastError.slice(0, ERROR_PREVIEW) : null,
      createdAt: row.createdAt.toISOString(),
    })),
    config: {
      enabled: config.enabled,
      paused: config.pausedAt !== null,
      pausedAt: config.pausedAt ? config.pausedAt.toISOString() : null,
      tokenPresent: Boolean(process.env.GHL_PRIVATE_INTEGRATION_TOKEN),
      locationId: config.locationId,
      tagForArchived: config.tagForArchived,
      counts: {
        pipelines: Object.keys(config.pipelineMap).length,
        stages: Object.keys(config.stageMap).length,
        lostReasons: Object.keys(config.lostReasonMap).length,
        customFields: Object.keys(config.customFieldMap).length,
      },
    },
  };
}

const mapOf = <S extends z.ZodType>(entry: S) => z.record(z.string().min(1).max(200), entry);
const id = z.string().min(1).max(200);

/** The body of PUT /api/sales/sync-health/config: every field optional, only the ones sent change. */
export const syncConfigSchema = z.strictObject({
  pipelineMap: mapOf(z.strictObject({ ghlPipelineId: id })).optional(),
  stageMap: mapOf(z.strictObject({ ghlStageId: id })).optional(),
  lostReasonMap: mapOf(z.strictObject({ ghlLostReasonId: id })).optional(),
  customFieldMap: mapOf(z.strictObject({ ghlCustomFieldId: id })).optional(),
  tagForArchived: z.string().trim().min(1).max(100).optional(),
});

export type SyncConfigInput = z.infer<typeof syncConfigSchema>;

/** Writes the sent fields to the single settings row, creating it on first use. */
export async function saveSyncConfig(input: SyncConfigInput): Promise<void> {
  await prisma.ghlSyncConfig.upsert({
    where: { id: "singleton" },
    create: { id: "singleton", ...input },
    update: input,
  });
}
