import { describe, expect, it } from "vitest";
import {
  formatPhone,
  hasNewerThan,
  latestOccurredAt,
  mergeConversations,
  snippetFromBody,
  type ConversationItem,
} from "@/lib/sales/conversations-merge";

function item(partial: Partial<ConversationItem> & { id: string; occurredAt: string }): ConversationItem {
  return {
    channel: "email",
    direction: "in",
    fromName: "Someone",
    fromAddress: "someone@example.com",
    toName: null,
    toAddress: null,
    subject: null,
    snippet: "",
    handledBy: null,
    msgCount: 1,
    unread: false,
    threadRef: partial.id,
    ...partial,
  };
}

describe("mergeConversations", () => {
  it("merges email and sms in strict newest-first order", () => {
    const email = [
      item({ id: "e1", occurredAt: "2026-12-03T09:00:00.000Z" }),
      item({ id: "e2", occurredAt: "2026-12-01T11:00:00.000Z" }),
    ];
    const sms = [
      item({ id: "s1", channel: "sms", occurredAt: "2026-12-03T10:00:00.000Z" }),
      item({ id: "s2", channel: "sms", occurredAt: "2026-12-02T08:00:00.000Z" }),
    ];

    const merged = mergeConversations(email, sms);
    expect(merged.map((i) => i.id)).toEqual(["s1", "e1", "s2", "e2"]);
  });

  it("breaks ties on id so the order is stable across polls", () => {
    const a = item({ id: "a", occurredAt: "2026-12-03T09:00:00.000Z" });
    const b = item({ id: "b", occurredAt: "2026-12-03T09:00:00.000Z" });
    expect(mergeConversations([a], [b]).map((i) => i.id)).toEqual(["a", "b"]);
    expect(mergeConversations([b], [a]).map((i) => i.id)).toEqual(["a", "b"]);
  });

  it("caps the list to the given max", () => {
    const many: ConversationItem[] = Array.from({ length: 80 }, (_, i) =>
      item({ id: `e${i}`, occurredAt: new Date(2026, 0, 1, 0, i).toISOString() }),
    );
    expect(mergeConversations(many, [], 50)).toHaveLength(50);
  });

  it("returns an empty array when both sides are empty", () => {
    expect(mergeConversations([], [])).toEqual([]);
  });
});

describe("latestOccurredAt", () => {
  it("returns the max occurredAt or null when empty", () => {
    expect(latestOccurredAt([])).toBeNull();
    const items = [
      item({ id: "a", occurredAt: "2026-12-01T00:00:00.000Z" }),
      item({ id: "b", occurredAt: "2026-12-03T00:00:00.000Z" }),
      item({ id: "c", occurredAt: "2026-11-30T00:00:00.000Z" }),
    ];
    expect(latestOccurredAt(items)).toBe("2026-12-03T00:00:00.000Z");
  });

  it("ignores items with an unparseable timestamp", () => {
    const items = [
      item({ id: "a", occurredAt: "not-a-date" }),
      item({ id: "b", occurredAt: "2026-12-01T00:00:00.000Z" }),
    ];
    expect(latestOccurredAt(items)).toBe("2026-12-01T00:00:00.000Z");
  });
});

describe("hasNewerThan", () => {
  const items = [
    item({ id: "a", occurredAt: "2026-12-03T09:00:00.000Z" }),
    item({ id: "b", occurredAt: "2026-12-01T09:00:00.000Z" }),
  ];

  it("returns true when any item is newer than since", () => {
    expect(hasNewerThan(items, "2026-12-02T00:00:00.000Z")).toBe(true);
  });

  it("returns false when nothing is newer than since", () => {
    expect(hasNewerThan(items, "2026-12-04T00:00:00.000Z")).toBe(false);
  });

  it("treats null since as 'anything is new' when items exist", () => {
    expect(hasNewerThan(items, null)).toBe(true);
    expect(hasNewerThan([], null)).toBe(false);
  });
});

describe("snippetFromBody", () => {
  it("collapses whitespace and trims", () => {
    expect(snippetFromBody("  hello\n\tworld  ")).toBe("hello world");
  });

  it("truncates with an ellipsis when over max", () => {
    const body = "a".repeat(200);
    const out = snippetFromBody(body, 20);
    expect(out).toHaveLength(20);
    expect(out.endsWith("…")).toBe(true);
  });

  it("returns an empty string for null/undefined/blank", () => {
    expect(snippetFromBody(null)).toBe("");
    expect(snippetFromBody(undefined)).toBe("");
    expect(snippetFromBody("   ")).toBe("");
  });
});

describe("formatPhone", () => {
  it("formats a US 10-digit number as (xxx) xxx-xxxx", () => {
    expect(formatPhone("7725550134")).toBe("(772) 555-0134");
  });

  it("formats an 11-digit number starting with 1 as +1 (xxx) xxx-xxxx", () => {
    expect(formatPhone("17725550134")).toBe("+1 (772) 555-0134");
  });

  it("falls back to the raw trimmed string when it can't format", () => {
    expect(formatPhone("+44 20 7946 0000")).toBe("+44 20 7946 0000");
    expect(formatPhone("abc")).toBe("abc");
  });

  it("returns an empty string for null/undefined", () => {
    expect(formatPhone(null)).toBe("");
    expect(formatPhone(undefined)).toBe("");
  });
});
