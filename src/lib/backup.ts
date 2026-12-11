import { del, list, put } from "@vercel/blob";

import { prisma } from "@/lib/prisma";

/**
 * Whole-database backup, complementary to the per-delete archive mirror in
 * src/lib/archive.ts. A scheduled job (src/app/api/cron/backup/route.ts) calls
 * createDatabaseSnapshot() + writeBackupToBlob() once a day, dumping every table
 * to a single private JSON object in Vercel Blob — a different failure domain
 * from the Neon Postgres DB, downloadable from the Vercel dashboard with no CLI.
 * If a bad migration/bug/manual tampering corrupts Neon, the latest snapshot is
 * untouched and restorable via scripts/restore-from-backup.ts.
 *
 * IMPORTANT: this list must cover every model in prisma/schema.prisma. When a
 * migration adds a new model, add it here in the SAME session — this snapshot
 * silently going stale (as it did twice already) is exactly the kind of gap a
 * backup exists to prevent. tests/lib/backup-coverage.test.ts fails if a model
 * is neither in BACKUP_MODEL_KEYS nor in BACKUP_EXCLUDED_MODELS (with a reason).
 * A new model needs: a BACKUP_MODEL_KEYS entry, a SnapshotTables field, the
 * Promise.all read + destructure + tables entry below, and wipe/insert lines in
 * scripts/restore-from-backup.ts (FK-safe order).
 */

/**
 * The snapshot version. A new model (the list above) needs a NEW version too: raise this number and
 * CURRENT_SNAPSHOT_VERSION in src/lib/restore-snapshot.ts to the same new value, in the same change.
 * The Drive restore holds a backup of the current version to exactly that version's table list
 * (SNAPSHOT_TABLE_KEYS there), so a table added without a new version makes every earlier night look
 * like it is "missing a table" and impossible to restore. tests/lib/restore-snapshot.test.ts pins the
 * version together with the table count, so a mismatch fails loudly: update its two numbers when you bump.
 */
export const BACKUP_VERSION = 3;
export const BACKUP_PREFIX = "backups/";

export const BACKUP_MODEL_KEYS: readonly string[] = [
  "teamMember", "clientAccess", "account", "session", "verificationToken", "client", "clientIntake",
  "clientUser", "clientLink", "clientCredential", "clientHighLevelConnection", "conversationMessage",
  "clientNote", "planningFolder", "planningItem", "planningItemLink", "orderTemplate", "clientOrder",
  "meetingNote", "landingPage", "assetFolder", "asset", "assetVersion", "assetReviewer", "assetDecision",
  "assetComment", "assetShareLink", "programTemplate", "stageTemplate", "taskTemplate", "campaign",
  "workflowTemplate", "workflowStageTemplate", "workflowTaskTemplate", "workflowTaskTemplateLink",
  "workflowTaskTemplateAssignee", "workflowFolder", "workflowInstance", "task", "taskAssignee", "comment",
  "taskLink", "activityLog", "notification", "archivedTask",
  "aiConversation", "aiMessage", "issue", "issueRecommendation", "rock", "taskStatusOption",
  "priorityLevelOption", "privateProject", "taskSubtask", "workflowTemplateFolder", "archivedCampaign",
  "archivedWorkflowInstance", "archivedClientNote", "archivedMeetingNote", "teamMemberCalendarConnection",
  "teamMemberBusyBlock", "teamMemberGmailConnection",
  "salesPipeline", "salesStage", "salesOrganization", "salesPerson", "salesLead", "salesDeal",
  "salesActivity", "salesNote", "salesFile", "salesCustomField", "salesCustomFieldValue", "salesAuditLog",
  "botToken", "salesSettings", "salesHistoryEntry", "salesTimelinePin", "hotListEntry", "ghlSyncOutbox", "ghlSyncConfig",
];

export const BACKUP_EXCLUDED_MODELS: Record<string, string> = {
  LoginAttempt: "Short-lived login throttle rows, rebuilt by use",
  BotTokenUsage: "Short-lived rate-limit counters, rebuilt by use",
  SalesImportRun:
    "One-time Pipedrive import progress log; the imported rows live in the backed-up Sales tables.",
  SalesFilePullRun:
    "One-time Pipedrive file pull progress log; the pulled files live in SalesFile, which is backed up.",
  SalesImportUserMap:
    "Admin's Pipedrive-user-to-team-member picks for the one-time import, re-entered on the import screen",
  BotCallLog: "Bot call log, kept 90 days only; every change a bot makes is also in SalesAuditLog, which is backed up",
  HighLevelCallSummary:
    "A pruning cache of HighLevel call metadata; HighLevel is the system of record and a re-sync rebuilds the whole table from the live API.",
  HighLevelTrackingNumber:
    "Short per-client tracking-number labels, re-enterable in a few minutes from HighLevel's own number list.",
};

type SnapshotTables = {
  teamMembers: unknown[];
  clientAccess: unknown[];
  accounts: unknown[];
  sessions: unknown[];
  verificationTokens: unknown[];
  clients: unknown[];
  clientIntakes: unknown[];
  clientUsers: unknown[];
  clientLinks: unknown[];
  clientCredentials: unknown[];
  clientHighLevelConnections: unknown[];
  conversationMessages: unknown[];
  clientNotes: unknown[];
  planningFolders: unknown[];
  planningItems: unknown[];
  planningItemLinks: unknown[];
  orderTemplates: unknown[];
  clientOrders: unknown[];
  meetingNotes: unknown[];
  landingPages: unknown[];
  assetFolders: unknown[];
  assets: unknown[];
  assetVersions: unknown[];
  assetReviewers: unknown[];
  assetDecisions: unknown[];
  assetComments: unknown[];
  assetShareLinks: unknown[];
  programTemplates: unknown[];
  stageTemplates: unknown[];
  taskTemplates: unknown[];
  campaigns: unknown[];
  workflowTemplates: unknown[];
  workflowStageTemplates: unknown[];
  workflowTaskTemplates: unknown[];
  workflowTaskTemplateLinks: unknown[];
  workflowTaskTemplateAssignees: unknown[];
  workflowFolders: unknown[];
  workflowInstances: unknown[];
  tasks: unknown[];
  taskAssignees: unknown[];
  comments: unknown[];
  taskLinks: unknown[];
  activityLogs: unknown[];
  notifications: unknown[];
  archivedTasks: unknown[];
  aiConversations: unknown[];
  aiMessages: unknown[];
  issues: unknown[];
  issueRecommendations: unknown[];
  rocks: unknown[];
  taskStatusOptions: unknown[];
  priorityLevelOptions: unknown[];
  privateProjects: unknown[];
  taskSubtasks: unknown[];
  workflowTemplateFolders: unknown[];
  archivedCampaigns: unknown[];
  archivedWorkflowInstances: unknown[];
  archivedClientNotes: unknown[];
  archivedMeetingNotes: unknown[];
  teamMemberCalendarConnections: unknown[];
  teamMemberBusyBlocks: unknown[];
  teamMemberGmailConnections: unknown[];
  salesPipelines: unknown[];
  salesStages: unknown[];
  salesOrganizations: unknown[];
  salesPeople: unknown[];
  salesLeads: unknown[];
  salesDeals: unknown[];
  salesActivities: unknown[];
  salesNotes: unknown[];
  salesFiles: unknown[];
  salesCustomFields: unknown[];
  salesCustomFieldValues: unknown[];
  salesAuditLogs: unknown[];
  botTokens: unknown[];
  salesSettings: unknown[];
  salesHistoryEntries: unknown[];
  salesTimelinePins: unknown[];
  hotListEntries: unknown[];
  ghlSyncOutboxes: unknown[];
  ghlSyncConfigs: unknown[];
};

export type DatabaseSnapshot = {
  version: number;
  createdAt: string;
  counts: Record<keyof SnapshotTables, number>;
  tables: SnapshotTables;
};

/** Reads every table into one plain object. Dates serialize to ISO via JSON.stringify. */
export async function createDatabaseSnapshot(now: Date = new Date()): Promise<DatabaseSnapshot> {
  const [
    teamMembers,
    clientAccess,
    accounts,
    sessions,
    verificationTokens,
    clients,
    clientIntakes,
    clientUsers,
    clientLinks,
    clientCredentials,
    clientHighLevelConnections,
    conversationMessages,
    clientNotes,
    planningFolders,
    planningItems,
    planningItemLinks,
    orderTemplates,
    clientOrders,
    meetingNotes,
    landingPages,
    assetFolders,
    assets,
    assetVersions,
    assetReviewers,
    assetDecisions,
    assetComments,
    assetShareLinks,
    programTemplates,
    stageTemplates,
    taskTemplates,
    campaigns,
    workflowTemplates,
    workflowStageTemplates,
    workflowTaskTemplates,
    workflowTaskTemplateLinks,
    workflowTaskTemplateAssignees,
    workflowFolders,
    workflowInstances,
    tasks,
    taskAssignees,
    comments,
    taskLinks,
    activityLogs,
    notifications,
    archivedTasks,
    aiConversations,
    aiMessages,
    issues,
    issueRecommendations,
    rocks,
    taskStatusOptions,
    priorityLevelOptions,
    privateProjects,
    taskSubtasks,
    workflowTemplateFolders,
    archivedCampaigns,
    archivedWorkflowInstances,
    archivedClientNotes,
    archivedMeetingNotes,
    teamMemberCalendarConnections,
    teamMemberBusyBlocks,
    teamMemberGmailConnections,
    salesPipelines,
    salesStages,
    salesOrganizations,
    salesPeople,
    salesLeads,
    salesDeals,
    salesActivities,
    salesNotes,
    salesFiles,
    salesCustomFields,
    salesCustomFieldValues,
    salesAuditLogs,
    botTokens,
    salesSettings,
    salesHistoryEntries,
    salesTimelinePins,
    hotListEntries,
    ghlSyncOutboxes,
    ghlSyncConfigs,
  ] = await Promise.all([
    prisma.teamMember.findMany(),
    prisma.clientAccess.findMany(),
    prisma.account.findMany(),
    prisma.session.findMany(),
    prisma.verificationToken.findMany(),
    prisma.client.findMany(),
    prisma.clientIntake.findMany(),
    prisma.clientUser.findMany(),
    prisma.clientLink.findMany(),
    prisma.clientCredential.findMany(),
    prisma.clientHighLevelConnection.findMany(),
    prisma.conversationMessage.findMany(),
    prisma.clientNote.findMany(),
    prisma.planningFolder.findMany(),
    prisma.planningItem.findMany(),
    prisma.planningItemLink.findMany(),
    prisma.orderTemplate.findMany(),
    prisma.clientOrder.findMany(),
    prisma.meetingNote.findMany(),
    prisma.landingPage.findMany(),
    prisma.assetFolder.findMany(),
    prisma.asset.findMany(),
    prisma.assetVersion.findMany(),
    prisma.assetReviewer.findMany(),
    prisma.assetDecision.findMany(),
    prisma.assetComment.findMany(),
    prisma.assetShareLink.findMany(),
    prisma.programTemplate.findMany(),
    prisma.stageTemplate.findMany(),
    prisma.taskTemplate.findMany(),
    prisma.campaign.findMany(),
    prisma.workflowTemplate.findMany(),
    prisma.workflowStageTemplate.findMany(),
    prisma.workflowTaskTemplate.findMany(),
    prisma.workflowTaskTemplateLink.findMany(),
    prisma.workflowTaskTemplateAssignee.findMany(),
    prisma.workflowFolder.findMany(),
    prisma.workflowInstance.findMany(),
    prisma.task.findMany(),
    prisma.taskAssignee.findMany(),
    prisma.comment.findMany(),
    prisma.taskLink.findMany(),
    prisma.activityLog.findMany(),
    prisma.notification.findMany(),
    prisma.archivedTask.findMany(),
    prisma.aiConversation.findMany(),
    prisma.aiMessage.findMany(),
    prisma.issue.findMany(),
    prisma.issueRecommendation.findMany(),
    prisma.rock.findMany(),
    prisma.taskStatusOption.findMany(),
    prisma.priorityLevelOption.findMany(),
    prisma.privateProject.findMany(),
    prisma.taskSubtask.findMany(),
    prisma.workflowTemplateFolder.findMany(),
    prisma.archivedCampaign.findMany(),
    prisma.archivedWorkflowInstance.findMany(),
    prisma.archivedClientNote.findMany(),
    prisma.archivedMeetingNote.findMany(),
    prisma.teamMemberCalendarConnection.findMany(),
    prisma.teamMemberBusyBlock.findMany(),
    prisma.teamMemberGmailConnection.findMany(),
    prisma.salesPipeline.findMany(),
    prisma.salesStage.findMany(),
    prisma.salesOrganization.findMany(),
    prisma.salesPerson.findMany(),
    prisma.salesLead.findMany(),
    prisma.salesDeal.findMany(),
    prisma.salesActivity.findMany(),
    prisma.salesNote.findMany(),
    prisma.salesFile.findMany(),
    prisma.salesCustomField.findMany(),
    prisma.salesCustomFieldValue.findMany(),
    prisma.salesAuditLog.findMany(),
    prisma.botToken.findMany(),
    prisma.salesSettings.findMany(),
    prisma.salesHistoryEntry.findMany(),
    prisma.salesTimelinePin.findMany(),
    prisma.hotListEntry.findMany(),
    prisma.ghlSyncOutbox.findMany(),
    prisma.ghlSyncConfig.findMany(),
  ]);

  const tables: SnapshotTables = {
    teamMembers,
    clientAccess,
    accounts,
    sessions,
    verificationTokens,
    clients,
    clientIntakes,
    clientUsers,
    clientLinks,
    clientCredentials,
    clientHighLevelConnections,
    conversationMessages,
    clientNotes,
    planningFolders,
    planningItems,
    planningItemLinks,
    orderTemplates,
    clientOrders,
    meetingNotes,
    landingPages,
    assetFolders,
    assets,
    assetVersions,
    assetReviewers,
    assetDecisions,
    assetComments,
    assetShareLinks,
    programTemplates,
    stageTemplates,
    taskTemplates,
    campaigns,
    workflowTemplates,
    workflowStageTemplates,
    workflowTaskTemplates,
    workflowTaskTemplateLinks,
    workflowTaskTemplateAssignees,
    workflowFolders,
    workflowInstances,
    tasks,
    taskAssignees,
    comments,
    taskLinks,
    activityLogs,
    notifications,
    archivedTasks,
    aiConversations,
    aiMessages,
    issues,
    issueRecommendations,
    rocks,
    taskStatusOptions,
    priorityLevelOptions,
    privateProjects,
    taskSubtasks,
    workflowTemplateFolders,
    archivedCampaigns,
    archivedWorkflowInstances,
    archivedClientNotes,
    archivedMeetingNotes,
    teamMemberCalendarConnections,
    teamMemberBusyBlocks,
    teamMemberGmailConnections,
    salesPipelines,
    salesStages,
    salesOrganizations,
    salesPeople,
    salesLeads,
    salesDeals,
    salesActivities,
    salesNotes,
    salesFiles,
    salesCustomFields,
    salesCustomFieldValues,
    salesAuditLogs,
    botTokens,
    salesSettings,
    salesHistoryEntries,
    salesTimelinePins,
    hotListEntries,
    ghlSyncOutboxes,
    ghlSyncConfigs,
  };

  const counts = Object.fromEntries(
    Object.entries(tables).map(([key, rows]) => [key, rows.length]),
  ) as Record<keyof SnapshotTables, number>;

  return {
    version: BACKUP_VERSION,
    createdAt: now.toISOString(),
    counts,
    tables,
  };
}

/** File-safe key for the daily snapshot, e.g. "2026-07-14". */
export function backupDateKey(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

/**
 * Writes the snapshot to Vercel Blob as a private object. Guarded by
 * BLOB_READ_WRITE_TOKEN exactly like archive.ts — if the token is absent
 * (e.g. local dev without Blob configured) it warns and skips rather than
 * throwing, so a missing backup destination never breaks anything.
 */
export async function writeBackupToBlob(
  snapshot: DatabaseSnapshot,
  dateKey: string,
): Promise<{ written: boolean; pathname: string }> {
  const pathname = `${BACKUP_PREFIX}${dateKey}.json`;

  // Blob credentials are either a classic BLOB_READ_WRITE_TOKEN or, for stores
  // connected via Vercel's OIDC integration, a BLOB_STORE_ID (the SDK resolves
  // the short-lived OIDC token itself from the Vercel runtime at call time).
  if (!process.env.BLOB_READ_WRITE_TOKEN && !process.env.BLOB_STORE_ID) {
    console.warn("No Blob credentials configured — database backup skipped for", pathname);
    return { written: false, pathname };
  }

  await put(pathname, JSON.stringify(snapshot, null, 2), {
    access: "private",
    addRandomSuffix: false,
    contentType: "application/json",
    allowOverwrite: true,
  });

  return { written: true, pathname };
}

/**
 * Deletes backup blobs older than retentionDays so storage doesn't grow
 * forever. No-op (returns 0) when the Blob token is absent.
 */
export async function pruneOldBackups(
  retentionDays = 365,
  now: Date = new Date(),
): Promise<number> {
  if (!process.env.BLOB_READ_WRITE_TOKEN && !process.env.BLOB_STORE_ID) {
    return 0;
  }

  const cutoff = now.getTime() - retentionDays * 24 * 60 * 60 * 1000;
  const { blobs } = await list({ prefix: BACKUP_PREFIX });
  const stale = blobs.filter((blob) => new Date(blob.uploadedAt).getTime() < cutoff);

  if (stale.length > 0) {
    await del(stale.map((blob) => blob.url));
  }

  return stale.length;
}
