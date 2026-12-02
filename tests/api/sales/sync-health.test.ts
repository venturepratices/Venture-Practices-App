import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The sync health routes: admin only, same-origin only, and the response shape of the
// health read. The database and the drain are faked.

const requireAdminMock = vi.fn();
vi.mock("@/lib/permissions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/permissions")>();
  return { ...actual, requireAdmin: () => requireAdminMock() };
});
vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/ghl/drain", () => ({ drainGhlOutboxBatch: vi.fn(), scheduleGhlDrain: vi.fn() }));
vi.mock("@/lib/ghl/config", () => ({
  getSyncConfig: async () => ({
    enabled: true,
    locationId: "loc-1",
    pipelineMap: { a: { ghlPipelineId: "p1" } },
    stageMap: { "a:b": { ghlStageId: "s1" }, "a:c": { ghlStageId: "s2" } },
    lostReasonMap: {},
    customFieldMap: {},
    tagForArchived: "sales-archived",
    pausedAt: null,
  }),
}));

const prismaMock = vi.hoisted(() => ({
  ghlSyncOutbox: { groupBy: vi.fn(), count: vi.fn(), findMany: vi.fn(), updateMany: vi.fn() },
  ghlSyncConfig: { upsert: vi.fn() },
}));
vi.mock("@/lib/prisma", () => ({ prisma: prismaMock }));

const health = await import("@/app/api/sales/sync-health/route");
const pause = await import("@/app/api/sales/sync-health/pause/route");
const retry = await import("@/app/api/sales/sync-health/retry-failed/route");
const config = await import("@/app/api/sales/sync-health/config/route");
const { PermissionError } = await import("@/lib/permissions");

const req = (url: string, method: string, body?: unknown, headers: Record<string, string> = {}) =>
  new Request(`http://localhost/api/sales/sync-health${url}`, {
    method,
    body: body === undefined ? undefined : JSON.stringify(body),
    headers: { "content-type": "application/json", ...headers },
  });

beforeEach(() => {
  requireAdminMock.mockResolvedValue({ userId: "admin-1", isAdmin: true });
  Object.values(prismaMock).forEach((model) => Object.values(model).forEach((fn) => fn.mockReset()));
});
afterEach(() => vi.unstubAllEnvs());

describe("sync-health routes are admin only", () => {
  it.each([
    ["GET health", () => health.GET()],
    ["POST pause", () => pause.POST(req("/pause", "POST", { paused: true }))],
    ["POST retry-failed", () => retry.POST(req("/retry-failed", "POST"))],
    ["PUT config", () => config.PUT(req("/config", "PUT", { tagForArchived: "x" }))],
  ])("%s answers 403 to a non-admin", async (_name, call) => {
    requireAdminMock.mockRejectedValue(new PermissionError(403, "This action is for admins only."));
    expect((await call()).status).toBe(403);
    expect(prismaMock.ghlSyncConfig.upsert).not.toHaveBeenCalled();
    expect(prismaMock.ghlSyncOutbox.updateMany).not.toHaveBeenCalled();
  });
});

describe("GET /api/sales/sync-health", () => {
  it("answers counters, rows and config, with the error cut short and no token value", async () => {
    vi.stubEnv("GHL_PRIVATE_INTEGRATION_TOKEN", "secret-token-value");
    prismaMock.ghlSyncOutbox.groupBy.mockResolvedValue([
      { status: "pending", _count: { _all: 3 } },
      { status: "in_flight", _count: { _all: 1 } },
      { status: "failed", _count: { _all: 2 } },
      { status: "skipped", _count: { _all: 5 } },
    ]);
    prismaMock.ghlSyncOutbox.count.mockResolvedValue(7);
    prismaMock.ghlSyncOutbox.findMany.mockResolvedValue([
      {
        id: "o1",
        kind: "deal.won",
        entityType: "SalesDeal",
        entityId: "d1",
        status: "failed",
        attempts: 3,
        lastError: "x".repeat(500),
        createdAt: new Date("2026-12-02T10:00:00Z"),
      },
    ]);

    const res = await health.GET();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.counters).toEqual({ pending: 4, succeededToday: 7, failed: 2, skipped: 5 });
    expect(body.rows).toHaveLength(1);
    expect(body.rows[0].lastError).toHaveLength(160);
    expect(body.config).toMatchObject({
      enabled: true,
      paused: false,
      tokenPresent: true,
      locationId: "loc-1",
      counts: { pipelines: 1, stages: 2, lostReasons: 0, customFields: 0 },
    });
    expect(JSON.stringify(body)).not.toContain("secret-token-value");
  });
});

describe("POST pause and retry-failed", () => {
  it("pause writes pausedAt, and resume clears it", async () => {
    expect((await pause.POST(req("/pause", "POST", { paused: true }))).status).toBe(200);
    expect(prismaMock.ghlSyncConfig.upsert.mock.calls[0][0].update.pausedAt).toBeInstanceOf(Date);
    await pause.POST(req("/pause", "POST", { paused: false }));
    expect(prismaMock.ghlSyncConfig.upsert.mock.calls[1][0].update.pausedAt).toBeNull();
  });

  it("pause refuses a bad body", async () => {
    expect((await pause.POST(req("/pause", "POST", { paused: "yes" }))).status).toBe(400);
    expect(prismaMock.ghlSyncConfig.upsert).not.toHaveBeenCalled();
  });

  it("retry-failed refuses a request from another site", async () => {
    const res = await retry.POST(req("/retry-failed", "POST", undefined, { origin: "https://evil.example", host: "localhost" }));
    expect(res.status).toBe(403);
    expect(prismaMock.ghlSyncOutbox.updateMany).not.toHaveBeenCalled();
  });

  it("retry-failed puts failed rows back to pending with zero attempts", async () => {
    prismaMock.ghlSyncOutbox.updateMany.mockResolvedValue({ count: 4 });
    const res = await retry.POST(req("/retry-failed", "POST"));
    expect(await res.json()).toEqual({ ok: true, requeued: 4 });
    const arg = prismaMock.ghlSyncOutbox.updateMany.mock.calls[0][0];
    expect(arg.where).toEqual({ status: "failed" });
    expect(arg.data).toMatchObject({ status: "pending", attempts: 0 });
  });
});

describe("PUT config", () => {
  it("saves only the fields sent", async () => {
    const res = await config.PUT(req("/config", "PUT", { tagForArchived: "gone", pipelineMap: { a: { ghlPipelineId: "p1" } } }));
    expect(res.status).toBe(200);
    expect(prismaMock.ghlSyncConfig.upsert.mock.calls[0][0].update).toEqual({
      tagForArchived: "gone",
      pipelineMap: { a: { ghlPipelineId: "p1" } },
    });
  });

  it("refuses an unknown field and a wrongly shaped map", async () => {
    expect((await config.PUT(req("/config", "PUT", { token: "x" }))).status).toBe(400);
    expect((await config.PUT(req("/config", "PUT", { stageMap: { a: "s1" } }))).status).toBe(400);
    expect(prismaMock.ghlSyncConfig.upsert).not.toHaveBeenCalled();
  });
});
