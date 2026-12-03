import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { expect, test, vi } from "vitest";
import type { TimelineEventKind, TimelineEventV2 } from "@/lib/sales/timeline-sources";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
// Radix portals render nothing on the server, so pass the children straight through.
vi.mock("@/components/ui/dialog", () => {
  const pass = ({ children }: { children?: unknown }) => children;
  return { Dialog: pass, DialogContent: pass, DialogTitle: pass, DialogDescription: pass };
});
vi.mock("sonner", () => ({ toast: { info: vi.fn() } }));

const { EventModal } = await import("@/components/sales/timeline/event-modal");
const { TIMELINE_EVENT_KINDS } = await import("@/lib/sales/timeline-sources");

function fakeEvent(kind: TimelineEventKind, raw: Record<string, unknown> = {}): TimelineEventV2 {
  return {
    id: `${kind}:1`,
    sourceId: "1",
    kind,
    occurredAt: "2026-11-20T15:00:00Z",
    direction: ["text", "email", "call"].includes(kind) ? "out" : null,
    actor: { id: "u1", name: "Ben Carlson", role: "team" },
    title: `Test ${kind}`,
    preview: `Preview ${kind}`,
    source: "audit",
    raw: { subtype: "adview", body: "Hello", ...raw },
  };
}

const render = (event: TimelineEventV2 | null) =>
  renderToString(createElement(EventModal, { event, onClose: () => {}, onJump: () => {} }));

test("renders empty when event is null", () => {
  expect(render(null)).toBe("");
});

test.each([...TIMELINE_EVENT_KINDS])("body for kind %s mounts without throwing", (kind) => {
  expect(render(fakeEvent(kind)).length).toBeGreaterThan(0);
});

test("text and email bodies render HL body as text (XSS pin)", () => {
  const body = '<img src=x onerror="window.__pwned=true">';
  for (const kind of ["text", "email"] as const) {
    const html = render(fakeEvent(kind, { body }));
    expect(html).not.toMatch(/<img\b/i);
    expect(html).toMatch(/&lt;img/);
  }
});

test("text body reflects direction from event.direction", () => {
  const out = render({ ...fakeEvent("text"), direction: "out" });
  const inn = render({ ...fakeEvent("text"), direction: "in" });
  expect(out).toContain("Outbound");
  expect(inn).toContain("Inbound");
  expect(inn).toContain("Lead");
});

test("call body shows event.actor.name as Rep", () => {
  const html = render({ ...fakeEvent("call"), actor: { id: "u2", name: "Robert Rep", role: "team" } });
  expect(html).toContain("Robert Rep");
});
