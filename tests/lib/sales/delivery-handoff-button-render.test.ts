import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

// "Create delivery card" in the deal panel's header, server-rendered. Node has
// no browser, so this cannot press it; it proves the button is there for
// everyone and only turns off for someone who may not change the deal.

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => "/sales/deals",
  useSearchParams: () => new URLSearchParams(),
}));

const { DeliveryHandoffButton } = await import("@/components/sales/delivery-handoff-button");

const render = (canEdit: boolean) => renderToString(createElement(DeliveryHandoffButton, { dealId: "d1", canEdit }));
const button = (html: string) => /<button\b[^>]*>/.exec(html)?.[0] ?? "";

describe("DeliveryHandoffButton", () => {
  it("is enabled when the person can change the deal", () => {
    const html = render(true);
    expect(html).toContain("Create delivery card");
    expect(button(html)).not.toMatch(/\sdisabled(?:=|\s|>)/);
    expect(button(html)).not.toContain("aria-disabled");
    expect(button(html)).not.toContain("title=");
  });

  it("is disabled, and says why, when the person is neither the owner nor an admin", () => {
    const html = render(false);
    expect(html).toContain("Create delivery card");
    expect(button(html)).toMatch(/\sdisabled(?:=|\s|>)/);
    expect(button(html)).toContain('aria-disabled="true"');
    expect(button(html)).toContain('title="Only the deal owner or an admin can do this."');
  });
});
