import { prisma } from "@/lib/prisma";

type Db = typeof prisma;

export type SyncConfig = {
  enabled: boolean;
  locationId: string | null;
  pipelineMap: Record<string, { ghlPipelineId: string }>;
  stageMap: Record<string, { ghlStageId: string }>;
  lostReasonMap: Record<string, { ghlLostReasonId: string }>;
  customFieldMap: Record<string, { ghlCustomFieldId: string }>;
  tagForArchived: string;
  pausedAt: Date | null;
};

const DEFAULT_ARCHIVED_TAG = "sales-archived";

function asMap<T>(value: unknown): Record<string, T> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, T>) : {};
}

/** The singleton settings row merged with the env vars. Never throws on a missing row. */
export async function getSyncConfig(db: Db = prisma): Promise<SyncConfig> {
  const row = await db.ghlSyncConfig.findUnique({ where: { id: "singleton" } });
  const pausedAt = row?.pausedAt ?? null;
  const tokenPresent = Boolean(process.env.GHL_PRIVATE_INTEGRATION_TOKEN?.trim());
  return {
    enabled: process.env.GHL_SYNC_ENABLED === "true" && tokenPresent && pausedAt === null,
    locationId: process.env.GHL_LOCATION_ID?.trim() || row?.locationId || null,
    pipelineMap: asMap(row?.pipelineMap),
    stageMap: asMap(row?.stageMap),
    lostReasonMap: asMap(row?.lostReasonMap),
    customFieldMap: asMap(row?.customFieldMap),
    tagForArchived: row?.tagForArchived?.trim() || DEFAULT_ARCHIVED_TAG,
    pausedAt,
  };
}

/** The HighLevel user a team member maps to, or null when an admin has not set one. */
export async function getGhlUserId(teamMemberId: string, db: Db = prisma): Promise<string | null> {
  const member = await db.teamMember.findUnique({ where: { id: teamMemberId }, select: { ghlUserId: true } });
  return member?.ghlUserId ?? null;
}

/** The HighLevel contact a deal hangs under: its own id, else its person's, else the lead it was converted from. */
export async function getGhlContactIdForDeal(dealId: string, db: Db = prisma): Promise<string | null> {
  const deal = await db.salesDeal.findUnique({
    where: { id: dealId },
    select: {
      ghlContactId: true,
      person: { select: { ghlContactId: true } },
      convertedFromLead: { select: { ghlContactId: true } },
    },
  });
  return deal?.ghlContactId ?? deal?.person?.ghlContactId ?? deal?.convertedFromLead?.ghlContactId ?? null;
}
