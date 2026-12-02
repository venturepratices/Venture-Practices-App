import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));

const afterSpy = vi.hoisted(() => ({ fn: vi.fn() }));
vi.mock("next/server", () => ({ after: afterSpy.fn }));

const senders = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock("@/lib/ghl/senders", () => ({ senderFor: (kind: string) => (kind === "unknown.kind" ? null : senders.send) }));

const { MAX_ATTEMPTS, backoffMs, drainGhlOutboxBatch, scheduleGhlDrain } = await import("@/lib/ghl/drain");
const { LOCAL_RATE_LIMIT_MESSAGE } = await import("@/lib/ghl/client");

import { baseConfig, makeRow } from "./helpers";

const NOW = new Date("2026-12-02T10:00:00Z");

function makeDb(rows: ReturnType<typeof makeRow>[], claim = 1) {
  const ghlSyncOutbox = {
    findMany: vi.fn(async (_args: unknown) => rows),
    updateMany: vi.fn(async (args: { where: { status?: string } }) => ({ count: args.where.status === "pending" ? claim : 0 })),
    update: vi.fn(async (_args: unknown) => ({})),
  };
  return { db: { ghlSyncOutbox } as never, ghlSyncOutbox };
}

const run = (db: never, config = baseConfig, limit?: number) =>
  drainGhlOutboxBatch(limit, { db, config, client: {} as never, now: () => NOW });

const lastUpdate = (box: { update: ReturnType<typeof vi.fn> }, n = 0) => box.update.mock.calls[n][0] as { where: { id: string }; data: Record<string, unknown> };

beforeEach(() => {
  senders.send.mockReset();
  afterSpy.fn.mockReset();
});

describe("backoffMs", () => {
  it("doubles from 30 seconds and caps at one hour", () => {
    expect([1, 2, 3, 4, 5, 6, 7, 8].map(backoffMs)).toEqual([60_000, 120_000, 240_000, 480_000, 960_000, 1_920_000, 3_600_000, 3_600_000]);
  });
});

describe("drainGhlOutboxBatch", () => {
  it("does nothing when sync is disabled or paused", async () => {
    const { db, ghlSyncOutbox } = makeDb([makeRow("deal.won", "d1")]);
    const empty = { picked: 0, succeeded: 0, failed: 0, retried: 0, skipped: 0 };
    expect(await run(db, { ...baseConfig, enabled: false })).toEqual(empty);
    expect(await run(db, { ...baseConfig, pausedAt: NOW })).toEqual(empty);
    expect(ghlSyncOutbox.findMany).not.toHaveBeenCalled();
    expect(ghlSyncOutbox.updateMany).not.toHaveBeenCalled();
    expect(senders.send).not.toHaveBeenCalled();
  });

  it("picks due pending rows oldest first, up to the limit", async () => {
    const { db, ghlSyncOutbox } = makeDb([]);
    await run(db, baseConfig, 7);
    expect(ghlSyncOutbox.findMany.mock.calls[0][0]).toMatchObject({
      where: { status: "pending", nextAttemptAt: { lte: NOW } },
      orderBy: { createdAt: "asc" },
      take: 7,
    });
  });

  it("claims each row, then marks a success", async () => {
    senders.send.mockResolvedValue({ ok: true, response: { id: "x" } });
    const { db, ghlSyncOutbox } = makeDb([makeRow("deal.won", "d1")]);
    const totals = await run(db);

    expect(totals).toEqual({ picked: 1, succeeded: 1, failed: 0, retried: 0, skipped: 0 });
    expect(ghlSyncOutbox.updateMany).toHaveBeenCalledWith({ where: { id: "row1", status: "pending" }, data: { status: "in_flight", lastAttemptAt: NOW } });
    expect(lastUpdate(ghlSyncOutbox).data).toMatchObject({ status: "succeeded", succeededAt: NOW, ghlResponse: { id: "x" }, lastError: null });
  });

  it("skips a row another process claimed first", async () => {
    const { db } = makeDb([makeRow("deal.won", "d1")], 0);
    expect(await run(db)).toMatchObject({ picked: 0, skipped: 1 });
    expect(senders.send).not.toHaveBeenCalled();
  });

  it("stores a sender skip as skipped, with its reason", async () => {
    senders.send.mockResolvedValue({ ok: true, response: { skipped: "no contact" } });
    const { db, ghlSyncOutbox } = makeDb([makeRow("deal.won", "d1")]);
    expect(await run(db)).toMatchObject({ skipped: 1, succeeded: 0 });
    expect(lastUpdate(ghlSyncOutbox).data).toMatchObject({ status: "skipped", lastError: "no contact", succeededAt: null });
  });

  it("re-queues a retryable failure with the next backoff", async () => {
    senders.send.mockResolvedValue({ ok: false, retryable: true, error: "HighLevel 503" });
    const { db, ghlSyncOutbox } = makeDb([makeRow("deal.won", "d1", {}, { attempts: 2 })]);
    expect(await run(db)).toMatchObject({ retried: 1, failed: 0 });
    const { data } = lastUpdate(ghlSyncOutbox);
    expect(data).toMatchObject({ status: "pending", attempts: 3, lastError: "HighLevel 503" });
    expect(data.nextAttemptAt).toEqual(new Date(NOW.getTime() + 240_000));
  });

  it("fails a retryable row for good on the tenth attempt", async () => {
    senders.send.mockResolvedValue({ ok: false, retryable: true, error: "still down" });
    const { db, ghlSyncOutbox } = makeDb([makeRow("deal.won", "d1", {}, { attempts: MAX_ATTEMPTS - 1 })]);
    expect(await run(db)).toMatchObject({ failed: 1, retried: 0 });
    expect(lastUpdate(ghlSyncOutbox).data).toMatchObject({ status: "failed", attempts: MAX_ATTEMPTS, lastError: "still down" });
  });

  it("fails a permanent error at once and keeps the message", async () => {
    senders.send.mockResolvedValue({ ok: false, retryable: false, error: "bad body", status: 422 });
    const { db, ghlSyncOutbox } = makeDb([makeRow("deal.won", "d1")]);
    expect(await run(db)).toMatchObject({ failed: 1 });
    expect(lastUpdate(ghlSyncOutbox).data).toMatchObject({ status: "failed", attempts: 1, lastError: "bad body" });
  });

  it("treats a thrown sender as retryable", async () => {
    senders.send.mockRejectedValue(new Error("db blip"));
    const { db, ghlSyncOutbox } = makeDb([makeRow("deal.won", "d1")]);
    expect(await run(db)).toMatchObject({ retried: 1 });
    expect(lastUpdate(ghlSyncOutbox).data).toMatchObject({ status: "pending", lastError: "db blip" });
  });

  it("fails a kind nobody sends", async () => {
    const { db, ghlSyncOutbox } = makeDb([makeRow("unknown.kind", "x")]);
    expect(await run(db)).toMatchObject({ failed: 1 });
    expect(lastUpdate(ghlSyncOutbox).data).toMatchObject({ status: "failed", lastError: "no sender for kind unknown.kind" });
  });

  it("stops the batch when our own rate limit runs out, without costing the row an attempt", async () => {
    senders.send
      .mockResolvedValueOnce({ ok: true, response: {} })
      .mockResolvedValueOnce({ ok: false, retryable: true, error: LOCAL_RATE_LIMIT_MESSAGE, status: 429 });
    const rows = [makeRow("deal.won", "a", {}, { id: "r1" }), makeRow("deal.won", "b", {}, { id: "r2" }), makeRow("deal.won", "c", {}, { id: "r3" })];
    const { db, ghlSyncOutbox } = makeDb(rows);

    expect(await run(db)).toMatchObject({ picked: 2, succeeded: 1, skipped: 1, retried: 0 });
    expect(senders.send).toHaveBeenCalledTimes(2);
    expect(lastUpdate(ghlSyncOutbox, 1)).toEqual({
      where: { id: "r2" },
      data: { status: "pending", nextAttemptAt: new Date(NOW.getTime() + 10_000) },
    });
  });

  it("puts rows back that a dead drain left in flight", async () => {
    const { db, ghlSyncOutbox } = makeDb([]);
    await run(db);
    expect(ghlSyncOutbox.updateMany).toHaveBeenCalledWith({
      where: { status: "in_flight", lastAttemptAt: { lt: new Date(NOW.getTime() - 5 * 60_000) } },
      data: { status: "pending" },
    });
  });

  it("does not pick a row this process is already working on", async () => {
    let release: () => void = () => undefined;
    senders.send.mockImplementationOnce(() => new Promise((resolve) => (release = () => resolve({ ok: true, response: {} }))));
    const first = makeDb([makeRow("deal.won", "d1")]);
    const pending = run(first.db);
    await vi.waitFor(() => expect(senders.send).toHaveBeenCalled());

    const second = makeDb([]);
    await run(second.db);
    expect((second.ghlSyncOutbox.findMany.mock.calls[0][0] as { where: { id: { notIn: string[] } } }).where.id.notIn).toEqual(["row1"]);

    release();
    await pending;
  });
});

describe("scheduleGhlDrain", () => {
  beforeEach(() => {
    process.env.GHL_PRIVATE_INTEGRATION_TOKEN = "tok";
    process.env.GHL_LOCATION_ID = "loc1";
    process.env.GHL_SYNC_ENABLED = "true";
  });

  it("hands a drain to after()", () => {
    scheduleGhlDrain();
    expect(afterSpy.fn).toHaveBeenCalledOnce();
  });

  it("does not throw outside a request scope", () => {
    afterSpy.fn.mockImplementation(() => {
      throw new Error("`after` was called outside a request scope");
    });
    expect(() => scheduleGhlDrain()).not.toThrow();
  });

  it("does not schedule anything when sync is off", () => {
    delete process.env.GHL_SYNC_ENABLED;
    scheduleGhlDrain();
    expect(afterSpy.fn).not.toHaveBeenCalled();
  });
});
