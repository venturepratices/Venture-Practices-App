import { createHash } from "node:crypto";

import type { PrismaClient } from "../../../src/generated/prisma/client";

/**
 * Reading and comparing whole databases for the round-trip test. The table
 * list is written out here on purpose (snapshot key to Prisma delegate), so the
 * comparison does not lean on the backup code it is judging; the test also
 * checks that this list and the backup's own list name the same tables.
 */

export const TABLE_DELEGATES = {
  teamMembers: "teamMember",
  clientAccess: "clientAccess",
  accounts: "account",
  sessions: "session",
  verificationTokens: "verificationToken",
  clients: "client",
  clientIntakes: "clientIntake",
  clientUsers: "clientUser",
  clientLinks: "clientLink",
  clientCredentials: "clientCredential",
  clientHighLevelConnections: "clientHighLevelConnection",
  conversationMessages: "conversationMessage",
  clientNotes: "clientNote",
  planningFolders: "planningFolder",
  planningItems: "planningItem",
  planningItemLinks: "planningItemLink",
  orderTemplates: "orderTemplate",
  clientOrders: "clientOrder",
  meetingNotes: "meetingNote",
  landingPages: "landingPage",
  assetFolders: "assetFolder",
  assets: "asset",
  assetVersions: "assetVersion",
  assetReviewers: "assetReviewer",
  assetDecisions: "assetDecision",
  assetComments: "assetComment",
  assetShareLinks: "assetShareLink",
  programTemplates: "programTemplate",
  stageTemplates: "stageTemplate",
  taskTemplates: "taskTemplate",
  campaigns: "campaign",
  workflowTemplates: "workflowTemplate",
  workflowStageTemplates: "workflowStageTemplate",
  workflowTaskTemplates: "workflowTaskTemplate",
  workflowTaskTemplateLinks: "workflowTaskTemplateLink",
  workflowTaskTemplateAssignees: "workflowTaskTemplateAssignee",
  workflowFolders: "workflowFolder",
  workflowInstances: "workflowInstance",
  tasks: "task",
  taskAssignees: "taskAssignee",
  comments: "comment",
  taskLinks: "taskLink",
  activityLogs: "activityLog",
  notifications: "notification",
  archivedTasks: "archivedTask",
  aiConversations: "aiConversation",
  aiMessages: "aiMessage",
  issues: "issue",
  issueRecommendations: "issueRecommendation",
  rocks: "rock",
  taskStatusOptions: "taskStatusOption",
  priorityLevelOptions: "priorityLevelOption",
  privateProjects: "privateProject",
  taskSubtasks: "taskSubtask",
  workflowTemplateFolders: "workflowTemplateFolder",
  archivedCampaigns: "archivedCampaign",
  archivedWorkflowInstances: "archivedWorkflowInstance",
  archivedClientNotes: "archivedClientNote",
  archivedMeetingNotes: "archivedMeetingNote",
  teamMemberCalendarConnections: "teamMemberCalendarConnection",
  teamMemberBusyBlocks: "teamMemberBusyBlock",
  teamMemberGmailConnections: "teamMemberGmailConnection",
  salesPipelines: "salesPipeline",
  salesStages: "salesStage",
  salesOrganizations: "salesOrganization",
  salesPeople: "salesPerson",
  salesDeals: "salesDeal",
  salesLeads: "salesLead",
  salesActivities: "salesActivity",
  salesNotes: "salesNote",
  salesFiles: "salesFile",
  salesCustomFields: "salesCustomField",
  salesCustomFieldValues: "salesCustomFieldValue",
  salesAuditLogs: "salesAuditLog",
  botTokens: "botToken",
  salesSettings: "salesSettings",
  salesHistoryEntries: "salesHistoryEntry",
  salesTimelinePins: "salesTimelinePin",
  hotListEntries: "hotListEntry",
  ghlSyncOutboxes: "ghlSyncOutbox",
  ghlSyncConfigs: "ghlSyncConfig",
} as const;

type Row = Record<string, unknown>;
type Delegate = { findMany(args: { orderBy: object }): Promise<Row[]> };

/** Every row of one table, in a stable order, as plain JSON (dates become ISO strings, like the backup writes them). */
export async function readTable(db: PrismaClient, key: string): Promise<Row[]> {
  const delegate = TABLE_DELEGATES[key as keyof typeof TABLE_DELEGATES];
  if (!delegate) throw new Error(`The comparison helper does not know the table ${key}`);
  const model = (db as unknown as Record<string, Delegate>)[delegate];
  // Every table has an id except the login tokens, which have a unique token.
  const rows = await model.findMany({ orderBy: key === "verificationTokens" ? { token: "asc" } : { id: "asc" } });
  return JSON.parse(JSON.stringify(rows)) as Row[];
}

function show(value: unknown): string {
  const text = JSON.stringify(value);
  if (text === undefined) return "undefined";
  return text.length > 90 ? `${text.slice(0, 90)}... (${text.length} chars)` : text;
}

/** The path of the first field that differs between two JSON values, or null when they are equal. */
export function firstDifference(a: unknown, b: unknown, path = ""): string | null {
  if (Object.is(a, b)) return null;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return `${path || "(value)"}: array of ${a.length} vs array of ${b.length}`;
    for (let i = 0; i < a.length; i++) {
      const diff = firstDifference(a[i], b[i], `${path}[${i}]`);
      if (diff) return diff;
    }
    return null;
  }
  if (typeof a === "object" && typeof b === "object" && a !== null && b !== null && !Array.isArray(a) && !Array.isArray(b)) {
    const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
    for (const key of keys) {
      const diff = firstDifference((a as Row)[key], (b as Row)[key], path ? `${path}.${key}` : key);
      if (diff) return diff;
    }
    return null;
  }
  return `${path || "(value)"}: source ${show(a)} vs target ${show(b)}`;
}

export type CompareOptions = {
  /** Rewrites the source rows of a table before comparing: a difference the restore is meant to make. */
  transformSource?: Record<string, (rows: Row[]) => Row[]>;
  /** Tables where the target may hold MORE rows than the source. Only for a target that was already populated (the Sales history log is never wiped); a new target must match exactly. */
  atLeast?: string[];
};

/** One sentence per problem (table, row id, column), at most 3 rows per table. Empty when every table matches. */
export async function compareTables(source: PrismaClient, target: PrismaClient, keys: string[], opts: CompareOptions = {}): Promise<string[]> {
  const problems: string[] = [];
  for (const key of keys) {
    let sourceRows = await readTable(source, key);
    const transform = opts.transformSource?.[key];
    if (transform) sourceRows = transform(sourceRows);
    const targetRows = await readTable(target, key);
    const idOf = (row: Row) => String(row.id ?? row.token);

    if (opts.atLeast?.includes(key)) {
      const byId = new Map(targetRows.map((row) => [idOf(row), row]));
      let reported = 0;
      for (const row of sourceRows) {
        const found = byId.get(idOf(row));
        const diff = found ? firstDifference(row, found) : "the row is missing from the target";
        if (diff && reported++ < 3) problems.push(`${key} row ${idOf(row)}: ${diff}`);
      }
      continue;
    }

    if (sourceRows.length !== targetRows.length) {
      const have = new Set(targetRows.map(idOf));
      const missing = sourceRows.filter((row) => !have.has(idOf(row))).map(idOf).slice(0, 5);
      problems.push(`${key}: source has ${sourceRows.length} rows, target has ${targetRows.length}${missing.length ? ` (missing ids: ${missing.join(", ")})` : ""}`);
      continue;
    }
    let reported = 0;
    for (let i = 0; i < sourceRows.length; i++) {
      const diff = firstDifference(sourceRows[i], targetRows[i]);
      if (diff && reported++ < 3) problems.push(`${key} row ${idOf(sourceRows[i])}: ${diff}`);
    }
  }
  return problems;
}

/** A hash of every table's rows, to prove a refused restore changed nothing. */
export async function tableDigests(db: PrismaClient, keys: string[]): Promise<Record<string, string>> {
  const digests: Record<string, string> = {};
  for (const key of keys) {
    digests[key] = createHash("sha256").update(JSON.stringify(await readTable(db, key))).digest("hex");
  }
  return digests;
}
