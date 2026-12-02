import { describe, expect, it } from "vitest";

import { ghlSyncIntent, type GhlSyncAudit } from "@/lib/sales/ghl-sync-intent";

type Case = [name: string, audit: GhlSyncAudit, kind: string | null];

const a = (entityType: string, action: string, extra: Partial<GhlSyncAudit> = {}): GhlSyncAudit => ({
  actorType: "USER",
  entityType,
  entityId: "e1",
  action,
  ...extra,
});

const cases: Case[] = [
  // Leads
  ["lead created", a("SalesLead", "created"), "lead.created"],
  ["lead updated", a("SalesLead", "updated"), "lead.updated"],
  ["lead owner changed", a("SalesLead", "owner_changed"), "lead.owner_changed"],
  ["lead contact changed", a("SalesLead", "contact_changed", { after: { personId: "p2" } }), "lead.contact_changed"],
  ["lead archived (status)", a("SalesLead", "status_changed", { after: { status: "ARCHIVED" } }), "lead.archived"],
  ["lead restored (status)", a("SalesLead", "status_changed", { after: { status: "OPEN" } }), "lead.restored"],
  ["lead deleted", a("SalesLead", "archived"), "lead.deleted"],
  ["lead converted", a("SalesLead", "converted"), "lead.converted"],
  ["lead field changed", a("SalesLead", "field_changed"), "lead.field_changed"],
  ["lead activity added", a("SalesLead", "activity_added"), "lead.activity_added"],
  ["lead activity done", a("SalesLead", "activity_done"), "activity.completed"],
  ["lead activity reopened", a("SalesLead", "activity_reopened"), "activity.reopened"],
  ["lead note added", a("SalesLead", "note_added"), "lead.note_added"],
  ["lead note edited", a("SalesLead", "note_edited"), "note.edited"],
  // Deals
  ["deal created", a("SalesDeal", "created"), "deal.created"],
  ["deal updated", a("SalesDeal", "updated"), "deal.updated"],
  ["deal value changed", a("SalesDeal", "value_changed"), "deal.value_changed"],
  ["deal owner changed", a("SalesDeal", "owner_changed"), "deal.owner_changed"],
  ["deal contact changed", a("SalesDeal", "contact_changed", { after: { personId: "p2" } }), "deal.contact_changed"],
  ["deal stage changed", a("SalesDeal", "stage_changed"), "deal.stage_changed"],
  ["deal pipeline changed", a("SalesDeal", "pipeline_changed"), "deal.pipeline_changed"],
  ["deal won", a("SalesDeal", "status_changed", { after: { status: "WON" } }), "deal.won"],
  ["deal lost", a("SalesDeal", "status_changed", { after: { status: "LOST" } }), "deal.lost"],
  ["deal reopened", a("SalesDeal", "status_changed", { after: { status: "OPEN" } }), "deal.reopened"],
  ["deal archived", a("SalesDeal", "archived"), "deal.archived"],
  ["deal field changed", a("SalesDeal", "field_changed"), "deal.field_changed"],
  ["deal activity added", a("SalesDeal", "activity_added"), "deal.activity_added"],
  ["deal activity done", a("SalesDeal", "activity_done"), "activity.completed"],
  ["deal activity reopened", a("SalesDeal", "activity_reopened"), "activity.reopened"],
  [
    "deal activity missed by the rule",
    a("SalesDeal", "activity_missed", { actorType: "SYSTEM", systemSource: "rule" }),
    "activity.missed",
  ],
  ["deal activity rescheduled", a("SalesDeal", "activity_rescheduled"), "activity.rescheduled"],
  ["deal note added", a("SalesDeal", "note_added"), "deal.note_added"],
  ["deal note edited", a("SalesDeal", "note_edited"), "note.edited"],
  ["deal file added", a("SalesDeal", "file_added"), "deal.file_added"],
  ["deal file removed", a("SalesDeal", "file_removed"), "deal.file_removed"],
  // People and organizations
  ["person created", a("SalesPerson", "created"), "person.created"],
  ["person updated", a("SalesPerson", "updated", { after: { name: "New" } }), "person.updated"],
  [
    "person organization changed only",
    a("SalesPerson", "updated", { after: { organizationId: "o2", updatedAt: "x" } }),
    "person.organization_changed",
  ],
  [
    "person organization and name changed",
    a("SalesPerson", "updated", { after: { organizationId: "o2", name: "N" } }),
    "person.updated",
  ],
  ["person merged", a("SalesPerson", "merged"), "person.merged"],
  ["organization created", a("SalesOrganization", "created"), "organization.created"],
  ["organization updated", a("SalesOrganization", "updated"), "organization.updated"],
  ["organization merged", a("SalesOrganization", "merged"), "organization.merged"],
  [
    "a rule system change still syncs",
    a("SalesDeal", "stage_changed", { actorType: "SYSTEM", systemSource: "rule" }),
    "deal.stage_changed",
  ],
  ["a bot change syncs", a("SalesDeal", "stage_changed", { actorType: "BOT" }), "deal.stage_changed"],
  // Must not sync
  ["webhook actor (echo guard)", a("SalesLead", "updated", { actorType: "WEBHOOK" }), null],
  ["webhook deal stage change", a("SalesDeal", "stage_changed", { actorType: "WEBHOOK" }), null],
  ["import by named source", a("SalesDeal", "created", { actorType: "SYSTEM", systemSource: "import" }), null],
  [
    "import by marker on the row",
    a("SalesDeal", "created", { actorType: "SYSTEM", after: { systemSource: "import" } }),
    null,
  ],
  ["lead delete refused", a("SalesLead", "delete_refused"), null],
  ["deal delete refused", a("SalesDeal", "delete_refused"), null],
  ["merge-triggered lead contact change", a("SalesLead", "contact_changed", { after: { merged: true } }), null],
  ["merge-triggered deal contact change", a("SalesDeal", "contact_changed", { after: { merged: true } }), null],
  ["person merged_into", a("SalesPerson", "merged_into"), null],
  ["organization merged_into", a("SalesOrganization", "merged_into"), null],
  ["status change with an unknown status", a("SalesDeal", "status_changed", { after: { status: "WEIRD" } }), null],
  ["status change with no status", a("SalesDeal", "status_changed"), null],
  ["lead status WON is not a lead state", a("SalesLead", "status_changed", { after: { status: "WON" } }), null],
  ["settings", a("SalesSettings", "updated"), null],
  ["stage key edit", a("SalesStage", "updated"), null],
  ["bot token", a("BotToken", "created"), null],
  ["unknown action on a known entity", a("SalesDeal", "teleported"), null],
];

describe("ghlSyncIntent", () => {
  it.each(cases)("%s", (_name, audit, kind) => {
    const intent = ghlSyncIntent(audit);
    if (kind === null) {
      expect(intent).toBeNull();
    } else {
      expect(intent?.kind).toBe(kind);
      expect(intent?.entityType).toBe(audit.entityType);
      expect(intent?.entityId).toBe(audit.entityId);
    }
  });

  it("carries the before/after pair as a small JSON payload", () => {
    const intent = ghlSyncIntent(a("SalesDeal", "stage_changed", { before: { stageId: "s1" }, after: { stageId: "s2" } }));
    expect(intent?.payload).toEqual({ before: { stageId: "s1" }, after: { stageId: "s2" } });
    expect(ghlSyncIntent(a("SalesDeal", "created"))?.payload).toEqual({ before: null, after: null });
  });
});
