import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { ArchivedTag } from "@/components/sales/sales-pills";

// The "Archived" tag beside a linked contact's name (mockup `.tag`): one shared
// pill, so the panels' Details cells, their headers and the People list say it
// the same way. The words are the whole accessible text: where the tag follows a
// name inline (the Details cells and the People list), the call site puts a plain
// space between them, so a screen reader hears "Benjamin Shaver Test Archived"
// and knows why there is no Open link (those renders assert the space).

const render = (className?: string) => renderToString(createElement(ArchivedTag, { className })).replaceAll("<!-- -->", "");

describe("ArchivedTag (server render)", () => {
  it("says exactly Archived, as plain text", () => {
    expect(render()).toMatch(/^<span[^>]*>Archived<\/span>$/);
  });

  it("uses the app's neutral status colours, in both themes, and never wraps inside itself", () => {
    const classes = /class="([^"]*)"/.exec(render())![1].split(/\s+/);

    expect(classes).toEqual(expect.arrayContaining(["bg-status-neutral", "text-status-neutral-foreground", "rounded-full", "whitespace-nowrap"]));
  });

  it("takes extra classes for where it sits", () => {
    expect(/class="([^"]*)"/.exec(render("ml-1.5"))![1].split(/\s+/)).toContain("ml-1.5");
  });
});
