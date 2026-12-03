import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));

const intentSpy = vi.hoisted(() => ({ throwNext: false }));
vi.mock("@/lib/sales/ghl-sync-intent", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/sales/ghl-sync-intent")>();
  return {
    ...real,
    ghlSyncIntent: (audit: Parameters<typeof real.ghlSyncIntent>[0]) => {
      if (intentSpy.throwNext) throw new Error("boom");
      return real.ghlSyncIntent(audit);
    },
  };
});

const { recordSalesAudit, recordSalesAuditMany } = await import("@/lib/sales/audit");

type Args = [{ data: Record<string, unknown> }];
type ManyArgs = [{ data: Array<Record<string, unknown>> }];

function fakeTx() {
  let n = 0;
  const auditCreate = vi.fn(async (_args: Args[0]) => ({ id: `audit-${++n}` }));
  const auditCreateMany = vi.fn(async (_args: ManyArgs[0]) => ({ count: 0 }));
  const outboxCreate = vi.fn(async (_args: Args[0]) => ({}));
  const outboxCreateMany = vi.fn(async (_args: ManyArgs[0]) => ({ count: 0 }));
  const tx = {
    salesAuditLog: { create: auditCreate, createMany: auditCreateMany },
    ghlSyncOutbox: { create: outboxCreate, createMany: outboxCreateMany },
  } as never;
  return { tx, auditCreate, auditCreateMany, outboxCreate, outboxCreateMany };
}

const user = { userId: "u1", isAdmin: false, seesAllDeals: true, via: "user" as const };

beforeEach(() => {
  intentSpy.throwNext = false;
  process.env.GHL_SYNC_ENABLED = "true";
});
afterEach(() => {
  delete process.env.GHL_SYNC_ENABLED;
  vi.restoreAllMocks();
});

describe("recordSalesAudit outbox hook", () => {
  it("queues an outbox row beside the audit row for a USER stage change", async () => {
    const { tx, auditCreate, outboxCreate } = fakeTx();
    await recordSalesAudit(tx, user, {
      entityType: "SalesDeal",
      entityId: "d1",
      action: "stage_changed",
      after: { stageId: "s2" },
    });
    expect(auditCreate).toHaveBeenCalledTimes(1);
    expect(outboxCreate).toHaveBeenCalledTimes(1);
    const { data } = outboxCreate.mock.calls[0][0];
    expect(data).toMatchObject({
      kind: "deal.stage_changed",
      entityType: "SalesDeal",
      entityId: "d1",
      auditLogId: "audit-1",
      idempotencyKey: "deal.stage_changed:d1:audit-1",
      status: "pending",
      attempts: 0,
    });
    expect(data.nextAttemptAt).toBeInstanceOf(Date);
  });

  it("marks the row skipped when the kill switch is off", async () => {
    delete process.env.GHL_SYNC_ENABLED;
    const { tx, outboxCreate } = fakeTx();
    await recordSalesAudit(tx, user, { entityType: "SalesDeal", entityId: "d1", action: "stage_changed" });
    expect(outboxCreate.mock.calls[0][0].data.status).toBe("skipped");
  });

  it("writes only the audit row for a WEBHOOK actor", async () => {
    const { tx, auditCreate, outboxCreate } = fakeTx();
    await recordSalesAudit(tx, { system: "webhook" }, { entityType: "SalesLead", entityId: "l1", action: "updated" });
    expect(auditCreate).toHaveBeenCalledTimes(1);
    expect(outboxCreate).not.toHaveBeenCalled();
  });

  it("writes only the audit row for an import", async () => {
    const { tx, auditCreate, outboxCreate } = fakeTx();
    await recordSalesAudit(tx, { system: "import" }, { entityType: "SalesDeal", entityId: "d1", action: "created" });
    expect(auditCreate).toHaveBeenCalledTimes(1);
    expect(outboxCreate).not.toHaveBeenCalled();
  });

  it("writes only the audit row for delete_refused", async () => {
    const { tx, auditCreate, outboxCreate } = fakeTx();
    await recordSalesAudit(tx, user, { entityType: "SalesDeal", entityId: "d1", action: "delete_refused" });
    expect(auditCreate).toHaveBeenCalledTimes(1);
    expect(outboxCreate).not.toHaveBeenCalled();
  });

  it("keeps the audit write when the sync intent throws", async () => {
    intentSpy.throwNext = true;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { tx, auditCreate, outboxCreate } = fakeTx();
    await expect(
      recordSalesAudit(tx, user, { entityType: "SalesDeal", entityId: "d1", action: "stage_changed" }),
    ).resolves.toBeUndefined();
    expect(auditCreate).toHaveBeenCalledTimes(1);
    expect(outboxCreate).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalled();
  });

  it("keeps the change when the outbox write itself throws", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { tx, outboxCreate } = fakeTx();
    outboxCreate.mockRejectedValueOnce(new Error("db"));
    await expect(
      recordSalesAudit(tx, user, { entityType: "SalesDeal", entityId: "d1", action: "stage_changed" }),
    ).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalled();
  });
});

describe("recordSalesAuditMany outbox hook", () => {
  it("gives synced rows an id and queues them in one insert", async () => {
    const { tx, auditCreateMany, outboxCreateMany } = fakeTx();
    await recordSalesAuditMany(tx, user, [
      { entityType: "SalesDeal", entityId: "d1", action: "owner_changed" },
      { entityType: "SalesDeal", entityId: "d2", action: "delete_refused" },
      { entityType: "SalesDeal", entityId: "d3", action: "contact_changed", after: { merged: true } },
    ]);
    const rows = auditCreateMany.mock.calls[0][0].data;
    expect(rows).toHaveLength(3);
    expect(typeof rows[0].id).toBe("string");
    expect(rows[1].id).toBeUndefined();
    const queued = outboxCreateMany.mock.calls[0][0].data;
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({ kind: "deal.owner_changed", entityId: "d1", auditLogId: rows[0].id });
  });

  it("does no outbox insert when nothing syncs", async () => {
    const { tx, outboxCreateMany } = fakeTx();
    await recordSalesAuditMany(tx, { system: "webhook" }, [
      { entityType: "SalesLead", entityId: "l1", action: "updated" },
    ]);
    expect(outboxCreateMany).not.toHaveBeenCalled();
  });
});
