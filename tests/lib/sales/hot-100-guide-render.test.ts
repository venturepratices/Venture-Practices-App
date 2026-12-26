import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { HotHundredGuide } from "@/components/sales/hot-100-guide";

// The guide may only promise what Hot 100 does: no auto-drop, no Slack digest,
// no way for anyone else to open a list, and a converted lead's entry stays put.

describe("Hot 100 guide", () => {
  const html = renderToString(createElement(HotHundredGuide));

  it.each(["digest", "auto-drop", "Admins only", "drops itself", "follows the deal"])("no longer promises: %s", (claim) => {
    expect(html.toLowerCase()).not.toContain(claim.toLowerCase());
  });

  it("says who can see a list and that stale accounts stay", () => {
    expect(html).toContain("Your list is private");
    expect(html).toContain("Stale accounts stay until you drop them");
  });
});
