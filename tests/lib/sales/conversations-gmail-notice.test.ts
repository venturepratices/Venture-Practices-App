import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";

import type { ConversationItem } from "@/lib/sales/conversations-merge";

// A deal that lists texts while Gmail is disconnected looks complete, so a rep
// could conclude the prospect never emailed. The list has to say otherwise.

vi.mock("next/navigation", () => ({ useRouter: () => ({}), usePathname: () => "", useSearchParams: () => null }));

const { Body } = await import("@/components/sales/conversations-section");

const text: ConversationItem = {
  id: "sms:c1:m1",
  channel: "sms",
  direction: "in",
  fromName: "Pat Dummy",
  fromAddress: "",
  toName: null,
  toAddress: null,
  subject: null,
  snippet: "See you Tuesday",
  occurredAt: "2026-12-01T15:00:00.000Z",
  handledBy: null,
  msgCount: 1,
  unread: false,
  threadRef: "c1",
};

function render(items: ConversationItem[], gmailNeedsConnect: boolean) {
  return renderToStaticMarkup(
    createElement(Body, {
      status: "ready",
      error: null,
      items,
      grouped: items.length > 0 ? [{ label: "Today", items }] : [],
      personName: "Pat Dummy",
      personEmail: "pat@example.com",
      gmailNeedsConnect,
      justInIds: new Set<string>(),
      expandedSmsId: null,
      onOpenEmail: () => {},
      onToggleSms: () => {},
    }),
  );
}

const connectLinks = (html: string) => html.split('href="/settings/gmail"').length - 1;

it("says email may be missing above a list of texts", () => {
  const html = render([text], true);

  expect(html).toContain("See you Tuesday");
  expect(html).toContain("Gmail is not connected, so email may be missing.");
  expect(connectLinks(html)).toBe(1);
});

it("shows one connect link when the list or the chosen filter is empty", () => {
  expect(connectLinks(render([], true))).toBe(1);
});

it("says nothing while Gmail is working", () => {
  expect(connectLinks(render([text], false))).toBe(0);
});
