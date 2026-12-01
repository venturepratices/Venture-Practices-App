import { describe, expect, it } from "vitest";

import { linkifyParts } from "@/lib/sales/linkify";

describe("linkifyParts", () => {
  it("links http(s) URLs and leaves trailing punctuation as text", () => {
    expect(linkifyParts("See https://drive.google.com/x/1, ok")).toEqual([
      { type: "text", text: "See " },
      { type: "link", text: "https://drive.google.com/x/1", href: "https://drive.google.com/x/1" },
      { type: "text", text: ", ok" },
    ]);
  });

  it("never links other schemes", () => {
    expect(linkifyParts("javascript:alert(1)")).toEqual([{ type: "text", text: "javascript:alert(1)" }]);
  });
});
