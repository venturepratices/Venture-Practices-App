/** The slice of a history row the sync filter reads. */
export type GhlSyncAudit = {
  actorType: "USER" | "BOT" | "SYSTEM" | "WEBHOOK";
  // Which kind of system actor wrote a SYSTEM row, when the caller knows it (the history row itself does not keep it).
  systemSource?: "rule" | "import";
  entityType: string;
  entityId: string;
  action: string;
  before?: object | null;
  after?: object | null;
};

/** One change to push to HighLevel. */
export type GhlSyncIntent = {
  kind: string;
  entityType: string;
  entityId: string;
  payload: Record<string, unknown>;
};

/** Actions that map to a fixed kind, per entity type. Anything not listed is not synced. */
const FIXED_KINDS: Record<string, Record<string, string>> = {
  SalesLead: {
    created: "lead.created",
    updated: "lead.updated",
    owner_changed: "lead.owner_changed",
    contact_changed: "lead.contact_changed",
    archived: "lead.deleted",
    converted: "lead.converted",
    field_changed: "lead.field_changed",
    activity_added: "lead.activity_added",
    activity_done: "activity.completed",
    activity_reopened: "activity.reopened",
    activity_missed: "activity.missed",
    activity_rescheduled: "activity.rescheduled",
    activity_cancelled: "activity.cancelled",
    activity_removed: "activity.removed",
    note_added: "lead.note_added",
    note_edited: "note.edited",
  },
  SalesDeal: {
    created: "deal.created",
    updated: "deal.updated",
    value_changed: "deal.value_changed",
    owner_changed: "deal.owner_changed",
    contact_changed: "deal.contact_changed",
    stage_changed: "deal.stage_changed",
    pipeline_changed: "deal.pipeline_changed",
    archived: "deal.archived",
    field_changed: "deal.field_changed",
    activity_added: "deal.activity_added",
    activity_done: "activity.completed",
    activity_reopened: "activity.reopened",
    activity_missed: "activity.missed",
    activity_rescheduled: "activity.rescheduled",
    activity_cancelled: "activity.cancelled",
    activity_removed: "activity.removed",
    note_added: "deal.note_added",
    note_edited: "note.edited",
    file_added: "deal.file_added",
    file_removed: "deal.file_removed",
  },
  SalesPerson: {
    created: "person.created",
    updated: "person.updated",
    merged: "person.merged",
  },
  SalesOrganization: {
    created: "organization.created",
    updated: "organization.updated",
    merged: "organization.merged",
  },
};

const DEAL_STATUS_KINDS: Record<string, string> = { WON: "deal.won", LOST: "deal.lost", OPEN: "deal.reopened" };
const LEAD_STATUS_KINDS: Record<string, string> = { ARCHIVED: "lead.archived", OPEN: "lead.restored" };

/** Keys that move on every save and never count as an edit. */
const NOISE_KEYS = new Set(["updatedAt"]);

function statusOf(after: object | null | undefined): string | undefined {
  const status = (after as { status?: unknown } | null | undefined)?.status;
  return typeof status === "string" ? status : undefined;
}

/** True when the only field that changed was the person's organization. */
function onlyOrganizationChanged(after: object | null | undefined): boolean {
  const keys = Object.keys(after ?? {}).filter((key) => !NOISE_KEYS.has(key));
  return keys.length === 1 && keys[0] === "organizationId";
}

function kindFor(audit: GhlSyncAudit): string | null {
  const { entityType, action, after } = audit;
  if (action === "delete_refused") return null;

  if (action === "status_changed") {
    const status = statusOf(after);
    if (!status) return null;
    if (entityType === "SalesDeal") return DEAL_STATUS_KINDS[status] ?? null;
    if (entityType === "SalesLead") return LEAD_STATUS_KINDS[status] ?? null;
    return null;
  }

  if (action === "contact_changed" && (after as { merged?: unknown } | null | undefined)?.merged === true) {
    return null;
  }

  if (entityType === "SalesPerson" && action === "updated" && onlyOrganizationChanged(after)) {
    return "person.organization_changed";
  }

  return FIXED_KINDS[entityType]?.[action] ?? null;
}

/**
 * Decides whether a history row should be pushed to HighLevel, and as what.
 * Pure: no database, no network. Returns null for a change that must not sync:
 * one HighLevel itself made (the echo guard), a bulk import, a refused delete,
 * a merge's side-effect rewrite, or an entity HighLevel has no counterpart for.
 * The payload is just the before/after pair; the senders read the live row.
 */
export function ghlSyncIntent(audit: GhlSyncAudit): GhlSyncIntent | null {
  if (audit.actorType === "WEBHOOK") return null;

  // The one-time Pipedrive copy would flood HighLevel. The caller names it; a stray marker on the row counts too.
  if (audit.actorType === "SYSTEM") {
    const marker = (audit.after as { systemSource?: unknown } | null | undefined)?.systemSource;
    if (audit.systemSource === "import" || marker === "import") return null;
  }

  const kind = kindFor(audit);
  if (!kind) return null;

  return {
    kind,
    entityType: audit.entityType,
    entityId: audit.entityId,
    payload: { before: audit.before ?? null, after: audit.after ?? null },
  };
}
