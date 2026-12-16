import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import type { PanelLink } from "@/lib/sales/deal-panel";

// The deal panel's "Documents" section: pinned links with an Open anchor,
// and add and remove controls only for the person who may edit.

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => "/sales/deals",
  useSearchParams: () => new URLSearchParams(""),
}));

const { DealLinks } = await import("@/components/sales/deal-links");

const link = (extra: Partial<PanelLink> = {}): PanelLink => ({
  id: "l1",
  label: "Drive client folder",
  url: "https://drive.google.com/drive/folders/abc123",
  ...extra,
});

const render = (links: PanelLink[], canEdit: boolean) =>
  renderToString(createElement(DealLinks, { dealId: "d1", links, canEdit, onChanged: vi.fn() }));

describe("DealLinks", () => {
  it("lists each link by label with an Open anchor that opens safely in a new tab", () => {
    const html = render([link(), link({ id: "l2", label: "Deck", url: "https://docs.google.com/presentation/d/xyz" })], false);

    expect(html).toContain("Documents");
    expect(html).toContain("Drive client folder");
    expect(html).toContain("Deck");
    const anchors = html.match(/<a [^>]*>/g) ?? [];
    expect(anchors).toHaveLength(2);
    for (const anchor of anchors) {
      expect(anchor).toContain('target="_blank"');
      expect(anchor).toContain('rel="noopener noreferrer"');
    }
    expect(anchors[0]).toContain('href="https://drive.google.com/drive/folders/abc123"');
    expect(html).toContain("Open");
  });

  it("says what is attached at each stage", () => {
    expect(render([link()], false)).toContain("Exact sent version attaches at each stage.");
  });

  it("shows the empty state, with no controls, for a viewer who cannot edit", () => {
    const html = render([], false);

    expect(html).toContain("No documents pinned yet.");
    expect(html).not.toContain("<form");
    expect(html).not.toMatch(/aria-label="Remove /);
  });

  it("hides the add form and every Remove button when canEdit is false", () => {
    const html = render([link()], false);

    expect(html).not.toContain("<form");
    expect(html).not.toMatch(/aria-label="Remove /);
    expect(html).not.toContain("Pin document");
  });

  it("shows the add form and a Remove button per row when canEdit is true", () => {
    const html = render([link(), link({ id: "l2", label: "Deck" })], true);

    expect(html).toContain("<form");
    expect(html).toContain("Pin document");
    expect(html).toContain('type="url"');
    expect(html.match(/aria-label="Remove [^"]+"/g)).toHaveLength(2);
  });

  it("offers the preset labels", () => {
    const html = render([], true);

    for (const label of ["Drive client folder", "Buyer notes", "Deck", "Talk track", "Analysis", "Signed agreement"]) {
      expect(html).toContain(label);
    }
  });

  it("keeps long urls from widening the panel: the url line truncates inside a box that may shrink", () => {
    const url = `https://example.com/${"a".repeat(300)}`;
    const html = render([link({ url })], false);

    // The label's own line truncating is not enough: the url line must too, and its box must be allowed to shrink.
    const urlLine = new RegExp(`<p class="([^"]*)">${url}</p>`).exec(html);
    expect(urlLine, "the url line").not.toBeNull();
    expect(urlLine![1].split(" ")).toContain("truncate");
    const wrapper = new RegExp(`<div class="([^"]*)"><p class="[^"]*">Drive client folder</p><p class="[^"]*">${url}</p>`).exec(html);
    expect(wrapper, "the box around label and url").not.toBeNull();
    expect(wrapper![1].split(" ")).toEqual(expect.arrayContaining(["min-w-0", "flex-1"]));
    // The row itself may shrink inside the panel too.
    expect(html).toMatch(/<li class="[^"]*\bmin-w-0\b[^"]*">/);
  });

  it("makes the Open anchor a plain link, not a native button (Base UI warns when it is told it is one)", () => {
    const anchor = (render([link()], false).match(/<a [^>]*>/g) ?? [])[0];

    expect(anchor).not.toContain('type="button"');
  });
});
