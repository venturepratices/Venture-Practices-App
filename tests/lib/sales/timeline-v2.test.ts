import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TimelineEventV2 } from "@/lib/sales/timeline-sources";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/sales/lead-access", () => ({ visibleLeadWhere: (_a: unknown, id: string) => ({ id }) }));
vi.mock("@/lib/sales/deal-access", () => ({ visibleDealWhere: (_a: unknown, id: string) => ({ id }) }));

const sources = vi.hoisted(() => ({
  auditEvents: vi.fn(),
  activityEvents: vi.fn(),
  noteEvents: vi.fn(),
  historyEvents: vi.fn(),
  hlMessageEvents: vi.fn(),
  hlCallEvents: vi.fn(),
}));
vi.mock("@/lib/sales/timeline-sources", () => sources);
vi.mock("@/lib/sales/timeline-pins", () => ({ loadPinsForTarget: vi.fn(async () => [{ eventKind: "note", eventId: "n1" }]) }));

const { loadTimelineV2, buildNextUp, buildTeamRow } = await import("@/lib/sales/timeline-v2");

const NOW = new Date("2026-12-03T12:00:00Z");
const actor = { userId: "u1" } as never;

function ev(id: string, minutesAgo: number, over: Partial<TimelineEventV2> = {}): TimelineEventV2 {
  return {
    id, sourceId: id, kind: "note", occurredAt: new Date(NOW.getTime() - minutesAgo * 60_000).toISOString(),
    direction: null, actor: { id: "t1", name: "Ann", role: "team" }, title: id, preview: "", source: "note", raw: {},
    ...over,
  } as TimelineEventV2;
}

function fakeDb(opts: { lead?: object | null; deal?: object | null; activities?: object[] } = {}) {
  return {
    salesLead: { findFirst: vi.fn(async () => (opts.lead === undefined ? { id: "L1", ghlContactId: "g1", convertedDealId: null } : opts.lead)) },
    salesDeal: { findFirst: vi.fn(async () => opts.deal ?? null) },
    salesActivity: { findMany: vi.fn(async () => opts.activities ?? []) },
  } as never;
}

type SourceName = keyof typeof sources;
function seed(byKey: Partial<Record<SourceName, TimelineEventV2[]>>) {
  for (const name of Object.keys(sources) as SourceName[]) {
    const events = byKey[name] ?? [];
    sources[name].mockResolvedValue(name === "auditEvents" ? { events, coveredNoteIds: new Set<string>() } : events);
  }
}

beforeEach(() => {
  vi.clearAllMocks();
  seed({});
});

describe("loadTimelineV2", () => {
  it("returns null when actor cannot see the lead", async () => {
    expect(await loadTimelineV2(actor, { kind: "lead", id: "L1" }, null, fakeDb({ lead: null }))).toBeNull();
  });

  it("merges events from all sources newest-first", async () => {
    seed({
      auditEvents: [ev("a", 50, { kind: "stage", source: "audit" })],
      activityEvents: [ev("b", 10, { kind: "task", source: "activity" })],
      noteEvents: [ev("c", 30)],
      historyEvents: [ev("d", 40, { kind: "ad", source: "history" })],
      hlMessageEvents: [ev("e", 20, { kind: "text", source: "hl-message" })],
      hlCallEvents: [ev("f", 5, { kind: "call", source: "hl-call" })],
    });
    const page = await loadTimelineV2(actor, { kind: "lead", id: "L1" }, null, fakeDb());
    expect(page!.events.map((e) => e.id)).toEqual(["f", "b", "e", "c", "d", "a"]);
    expect(page!.pins).toHaveLength(1);
    expect(page!.snapshot).not.toBeNull();
    expect(page!.journey).not.toBeNull();
  });

  it("respects the page size and returns a working cursor", async () => {
    seed({ noteEvents: Array.from({ length: 45 }, (_, i) => ev(`n${String(i).padStart(2, "0")}`, i + 1)) });
    const db = fakeDb();
    const first = await loadTimelineV2(actor, { kind: "lead", id: "L1" }, null, db);
    expect(first!.events).toHaveLength(40);
    expect(first!.nextCursor).not.toBeNull();
    const second = await loadTimelineV2(actor, { kind: "lead", id: "L1" }, first!.nextCursor, db);
    expect(second!.events).toHaveLength(5);
    expect(second!.nextCursor).toBeNull();
    expect(second!.events[0].id).toBe("n40");
  });

  it("omits snapshot, journey, nextUp, pins and team on paged loads", async () => {
    seed({ noteEvents: [ev("a", 1), ev("b", 2)] });
    const page = await loadTimelineV2(actor, { kind: "lead", id: "L1" }, { at: ev("a", 1).occurredAt, id: "a" }, fakeDb());
    expect(page!.events.map((e) => e.id)).toEqual(["b"]);
    expect(page!.snapshot).toBeNull();
    expect(page!.journey).toBeNull();
    expect(page!.nextUp).toBeNull();
    expect(page!.pins).toBeNull();
    expect(page!.team).toBeNull();
  });

  it("next-up query for a lead excludes activities already moved to a deal", async () => {
    const findMany = vi.fn(async () => []);
    const db = { ...(fakeDb() as object), salesActivity: { findMany } } as never;
    await loadTimelineV2(actor, { kind: "lead", id: "L1" }, null, db);
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ leadId: "L1", dealId: null }) }));
  });

  it("groups auto rows under role auto in the team row", async () => {
    const auto = { id: null, name: "Webhook", role: "auto" as const };
    seed({ auditEvents: [ev("a", 1, { actor: auto }), ev("b", 2, { actor: auto })] });
    const page = await loadTimelineV2(actor, { kind: "lead", id: "L1" }, null, fakeDb());
    expect(page!.team).toEqual([{ actorId: null, name: "Webhook", role: "auto", count: 2 }]);
  });

  it("still returns a page when ghlContactId is null and passes null to HL readers", async () => {
    seed({ noteEvents: [ev("a", 1)] });
    const lead = { id: "L1", ghlContactId: null, convertedDealId: null };
    const page = await loadTimelineV2(actor, { kind: "lead", id: "L1" }, null, fakeDb({ lead }));
    expect(page!.events).toHaveLength(1);
    expect(sources.hlMessageEvents.mock.calls[0][1]).toBeNull();
    expect(sources.hlCallEvents.mock.calls[0][1]).toBeNull();
  });

  it("uses the converted-from lead contact id for a deal and dedups the same action", async () => {
    seed({
      auditEvents: [ev("x", 5, { kind: "call", direction: "out", source: "audit" })],
      hlCallEvents: [ev("y", 5, { kind: "call", direction: "out", source: "hl-call" })],
    });
    const deal = { id: "D1", valueCents: 100, status: "OPEN", wonAt: null, convertedFromLead: { id: "L1", ghlContactId: "g9" } };
    const page = await loadTimelineV2(actor, { kind: "deal", id: "D1" }, null, fakeDb({ deal }));
    expect(sources.hlMessageEvents.mock.calls[0][1]).toBe("g9");
    expect(page!.events.map((e) => e.id)).toEqual(["y"]);
  });
});

describe("buildNextUp", () => {
  const act = (id: string, type: string, hours: number, subject = id) => ({
    id, type, subject, dueAt: new Date(NOW.getTime() + hours * 3_600_000).toISOString(), hasTime: true,
  });

  it("picks the earliest open activity by dueAt", () => {
    const next = buildNextUp([], [act("b", "TASK", 48), act("a", "CALL", 5, "Call Bob")], NOW);
    expect(next).toMatchObject({ kind: "call", title: "Call Bob", whenLabel: "In 5 hours", subtitle: "", actionLink: null });
  });

  it("says Due now for an activity due within the next hour", () => {
    expect(buildNextUp([], [act("a", "TASK", 0.5)], NOW)!.whenLabel).toBe("Due now");
  });

  it("returns null when there are no open activities", () => {
    expect(buildNextUp([], [], NOW)).toBeNull();
  });

  it("uses relative within 30 days, absolute otherwise, and flags overdue", () => {
    expect(buildNextUp([], [act("a", "MEETING", 72)], NOW)).toMatchObject({ kind: "booking", whenLabel: "In 3 days" });
    expect(buildNextUp([], [act("a", "TASK", 24 * 40)], NOW)!.whenLabel).toBe("January 12");
    expect(buildNextUp([], [act("a", "EMAIL", -50)], NOW)).toMatchObject({ kind: "email", whenLabel: "Overdue by 2 days" });
    expect(buildNextUp([], [act("a", "TASK", -0.2)], NOW)!.whenLabel).toBe("Due now");
  });
});

describe("buildTeamRow", () => {
  it("counts by actor, sorts by count, and caps at 8", () => {
    expect(buildTeamRow([])).toEqual([]);
    const events = [
      ev("1", 1, { actor: { id: "t2", name: "Bo", role: "team" } }),
      ev("2", 2),
      ev("3", 3),
      ...Array.from({ length: 9 }, (_, i) => ev(`x${i}`, 10 + i, { actor: { id: `z${i}`, name: `Z${i}`, role: "lead" } })),
    ];
    const row = buildTeamRow(events);
    expect(row).toHaveLength(8);
    expect(row[0]).toEqual({ actorId: "t1", name: "Ann", role: "team", count: 2 });
  });
});
