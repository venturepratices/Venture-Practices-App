import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));

const { pinEvent, unpinEvent, loadPinsForTarget } = await import("@/lib/sales/timeline-pins");

type Row = { userId: string; targetKind: string; targetId: string; eventKind: string; eventId: string; createdAt: number };

// In-memory fake that honours the composite unique key, like the real table.
function fakeDb() {
  const rows: Row[] = [];
  let clock = 0;
  const same = (r: Row, k: Omit<Row, "createdAt">) =>
    r.userId === k.userId && r.targetKind === k.targetKind && r.targetId === k.targetId &&
    r.eventKind === k.eventKind && r.eventId === k.eventId;
  const salesTimelinePin = {
    upsert: vi.fn(async (args: { where: { userId_targetKind_targetId_eventKind_eventId: Omit<Row, "createdAt"> }; create: Omit<Row, "createdAt"> }) => {
      const key = args.where.userId_targetKind_targetId_eventKind_eventId;
      if (!rows.some((r) => same(r, key))) rows.push({ ...args.create, createdAt: ++clock });
    }),
    deleteMany: vi.fn(async (args: { where: Omit<Row, "createdAt"> }) => {
      const before = rows.length;
      for (let i = rows.length - 1; i >= 0; i--) if (same(rows[i], args.where)) rows.splice(i, 1);
      return { count: before - rows.length };
    }),
    findMany: vi.fn(async (args: { where: { userId: string; targetKind: string; targetId: string } }) =>
      rows
        .filter((r) => r.userId === args.where.userId && r.targetKind === args.where.targetKind && r.targetId === args.where.targetId)
        .sort((a, b) => b.createdAt - a.createdAt)
        .map((r) => ({ eventKind: r.eventKind, eventId: r.eventId })),
    ),
  };
  return { db: { salesTimelinePin } as never, rows, salesTimelinePin };
}

const actor = { userId: "u1" } as never;
const other = { userId: "u2" } as never;
const lead = { kind: "lead" as const, id: "L1" };
const key = { eventKind: "note", eventId: "n1" };

describe("timeline pins", () => {
  it("pinEvent inserts one row, idempotent on repeat", async () => {
    const { db, rows } = fakeDb();
    await pinEvent(actor, lead, key, db);
    await pinEvent(actor, lead, key, db);
    expect(rows).toHaveLength(1);
  });

  it("unpinEvent removes the pin, idempotent on repeat", async () => {
    const { db, rows } = fakeDb();
    await pinEvent(actor, lead, key, db);
    await unpinEvent(actor, lead, key, db);
    await unpinEvent(actor, lead, key, db);
    expect(rows).toHaveLength(0);
  });

  it("loadPinsForTarget returns only the current user's pins, newest first", async () => {
    const { db } = fakeDb();
    await pinEvent(actor, lead, key, db);
    await pinEvent(actor, lead, { eventKind: "audit", eventId: "a1" }, db);
    await pinEvent(other, lead, { eventKind: "note", eventId: "n9" }, db);
    expect(await loadPinsForTarget(actor, lead, db)).toEqual([
      { eventKind: "audit", eventId: "a1" },
      { eventKind: "note", eventId: "n1" },
    ]);
  });

  it("loadPinsForTarget filters by targetKind and targetId", async () => {
    const { db } = fakeDb();
    await pinEvent(actor, lead, key, db);
    await pinEvent(actor, { kind: "deal", id: "L1" }, { eventKind: "note", eventId: "n2" }, db);
    await pinEvent(actor, { kind: "lead", id: "L2" }, { eventKind: "note", eventId: "n3" }, db);
    expect(await loadPinsForTarget(actor, lead, db)).toEqual([key]);
  });
});
