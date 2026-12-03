import { describe, expect, it, vi } from "vitest";

// The readers take the database as an argument, so no real database is used.
vi.mock("@/lib/prisma", () => ({ prisma: {} }));

const { auditEvents, activityEvents, noteEvents, historyEvents, hlMessageEvents, hlCallEvents } = await import(
  "@/lib/sales/timeline-sources"
);

const lead = { kind: "lead" as const, id: "lead1" };
const T = new Date("2026-12-01T10:00:00.000Z");
const finder = (rows: unknown[]) => ({ findMany: vi.fn(async () => rows) });
const team = finder([{ id: "u1", name: "Ben Smith" }]);

describe("auditEvents", () => {
  it("includes lead_created and stage rows for a lead", async () => {
    const db = {
      salesAuditLog: finder([
        { id: "a1", at: T, entityType: "SalesLead", actorType: "USER", actorId: "u1", action: "created", before: null, after: {} },
        {
          id: "a2",
          at: T,
          entityType: "SalesLead",
          actorType: "USER",
          actorId: "u1",
          action: "stage_changed",
          before: null,
          after: { stageName: "Booked" },
        },
        { id: "a3", at: T, entityType: "SalesLead", actorType: "USER", actorId: "u1", action: "activity_done", before: null, after: { type: "CALL" } },
        { id: "a4", at: T, entityType: "SalesLead", actorType: "USER", actorId: "u1", action: "note_added", before: null, after: { noteId: "n1" } },
      ]),
      teamMember: team,
      salesNote: finder([{ id: "n1", body: "Called back", authorId: "u1" }]),
      salesDeal: finder([]),
    };
    const { events, coveredNoteIds } = await auditEvents(db as never, lead);
    expect(events.map((e) => e.kind)).toEqual(["stage", "stage", "task", "note"]);
    expect(events[0].id).toBe("stage:a1");
    expect(events[1].title).toBe("Moved to Booked");
    expect(events[3].preview).toBe("Called back");
    expect(events[0].actor).toEqual({ id: "u1", name: "Ben S.", role: "team" });
    expect(coveredNoteIds.has("n1")).toBe(true);
  });
});

describe("activityEvents", () => {
  it("returns done calls as kind 'call' and direction by the note marker", async () => {
    const db = {
      salesActivity: finder([
        { id: "c1", type: "CALL", subject: "Intro", note: "outbound call, left voicemail", doneAt: T, ownerId: "u1" },
        { id: "c2", type: "CALL", subject: "Intro 2", note: null, doneAt: T, ownerId: "u1" },
        { id: "m1", type: "MEETING", subject: "Demo", note: null, doneAt: T, ownerId: "u1" },
      ]),
      teamMember: team,
    };
    const events = await activityEvents(db as never, lead);
    expect(events.map((e) => [e.kind, e.direction])).toEqual([
      ["call", "out"],
      ["call", null],
      ["booking", null],
    ]);
  });
});

describe("noteEvents", () => {
  it("skips notes whose ids appear in the audit pass", async () => {
    const findMany = vi.fn(async (args: { where: { id?: { notIn?: string[] } } }) => {
      const skip = args.where.id?.notIn ?? [];
      return [{ id: "X", body: "hi", authorId: "u1", createdAt: T }].filter((n) => !skip.includes(n.id));
    });
    const db = { salesNote: { findMany }, teamMember: team };
    expect(await noteEvents(db as never, lead, new Set(["X"]))).toEqual([]);
    expect(await noteEvents(db as never, lead)).toHaveLength(1);
  });
});

describe("historyEvents", () => {
  it("maps EMAIL to 'email' and respects direction", async () => {
    const db = {
      salesHistoryEntry: finder([
        { id: "h1", kind: "EMAIL", occurredAt: T, direction: "INBOUND", title: "Re: pricing", body: "Thanks", fromName: "Pat", fromEmail: "p@x.com" },
        { id: "h2", kind: "CALL", occurredAt: T, direction: "OUTBOUND", title: "Call", body: "", fromName: null, fromEmail: null },
      ]),
    };
    const events = await historyEvents(db as never, lead);
    expect(events.map((e) => [e.kind, e.direction])).toEqual([
      ["email", "in"],
      ["call", "out"],
    ]);
    expect(events[0].actor.role).toBe("lead");
  });
});

describe("hlMessageEvents", () => {
  it("returns [] when ghlContactId is null", async () => {
    expect(await hlMessageEvents({ conversationMessage: finder([]) } as never, null)).toEqual([]);
  });

  it("maps SMS to 'text' and Email to 'email' with direction", async () => {
    const db = {
      conversationMessage: finder([
        { id: "m1", channel: "SMS", direction: "inbound", subject: null, body: "Yes please", ghlTimestamp: T, contactName: "Pat" },
        { id: "m2", channel: "Email", direction: "outbound", subject: "Quote", body: "Attached", ghlTimestamp: T, contactName: "Pat" },
      ]),
    };
    const events = await hlMessageEvents(db as never, "ghl1");
    expect(events.map((e) => [e.kind, e.direction])).toEqual([
      ["text", "in"],
      ["email", "out"],
    ]);
  });
});

describe("hlCallEvents", () => {
  it("returns [] when ghlContactId is null", async () => {
    expect(await hlCallEvents({ highLevelCallSummary: finder([]) } as never, null)).toEqual([]);
  });

  it("maps a call summary to kind 'call'", async () => {
    const db = {
      highLevelCallSummary: finder([{ id: "k1", direction: "inbound", status: "completed", lastCallAt: T, contactName: "Pat", trackingNumber: "555" }]),
    };
    const events = await hlCallEvents(db as never, "ghl1");
    expect(events[0].kind).toBe("call");
    expect(events[0].direction).toBe("in");
  });
});

describe("bad timestamps", () => {
  it("every source writes a valid ISO string even when the stored date is bad", async () => {
    const bad = new Date("nope");
    const iso = (e: { occurredAt: string }) => !Number.isNaN(Date.parse(e.occurredAt));
    const a = await auditEvents(
      {
        salesAuditLog: finder([{ id: "a", at: bad, entityType: "SalesLead", actorType: "SYSTEM", actorId: null, action: "created", before: null, after: {} }]),
        teamMember: team,
        salesNote: finder([]),
        salesDeal: finder([]),
      } as never,
      lead,
    );
    const act = await activityEvents(
      { salesActivity: finder([{ id: "c", type: "TASK", subject: "s", note: null, doneAt: bad, ownerId: "u1" }]), teamMember: team } as never,
      lead,
    );
    const n = await noteEvents(
      { salesNote: finder([{ id: "n", body: "b", authorId: "u1", createdAt: bad }]), teamMember: team } as never,
      lead,
    );
    const h = await historyEvents(
      { salesHistoryEntry: finder([{ id: "h", kind: "NOTE", occurredAt: bad, direction: "INTERNAL", title: "t", body: "b", fromName: null, fromEmail: null }]) } as never,
      lead,
    );
    const m = await hlMessageEvents(
      { conversationMessage: finder([{ id: "m", channel: "SMS", direction: "inbound", subject: null, body: "b", ghlTimestamp: bad, contactName: null }]) } as never,
      "g",
    );
    const c = await hlCallEvents(
      { highLevelCallSummary: finder([{ id: "k", direction: null, status: null, lastCallAt: bad, contactName: null, trackingNumber: null }]) } as never,
      "g",
    );
    for (const list of [a.events, act, n, h, m, c]) {
      expect(list.length).toBeGreaterThan(0);
      expect(list.every(iso)).toBe(true);
    }
  });
});
