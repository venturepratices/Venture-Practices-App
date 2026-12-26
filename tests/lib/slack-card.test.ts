import { describe, expect, it } from "vitest";

import { buildSlackCard, deriveCardFromLegacy } from "@/lib/slack-card";

// A person tag from mentionOrName() has to reach Slack as a real tag, while
// everything people type themselves stays plain text.

function render(title: string, lines: string[]) {
  const derived = deriveCardFromLegacy(title, lines);
  return JSON.stringify(buildSlackCard({ ...derived, kicker: title, context: title, color: "#000000" }));
}

describe("buildSlackCard mentions", () => {
  it("keeps person tags in a field", () => {
    const card = render("New task", ["Assigned to: <@U0ANN>, Bob, <@W012AB3CD>"]);
    expect(card).toContain("<@U0ANN>, Bob, <@W012AB3CD>");
  });

  it("keeps person tags in a bullet", () => {
    expect(render("New task", ["<@U0ANN> is up next"])).toContain("• <@U0ANN> is up next");
  });

  it("never lets a channel-wide ping, link or other tag through", () => {
    for (const text of ["<!channel>", "<!here>", "<!everyone>", "<#C012345>", "<https://x.test|hi>", "<@U0ANN|ann>"]) {
      const card = render("New task", [`Note: ${text}`, `${text} please look`]);
      expect(card).not.toContain(text);
      expect(card).toContain("&lt;");
    }
  });

  it("does not let a title tag someone", () => {
    const card = render('Task created: "ping <@U0ANN>"', []);
    expect(card).not.toContain("<@U0ANN>");
    expect(card).toContain("&lt;@U0ANN&gt;");
  });

  it("does not turn already escaped text into a tag", () => {
    expect(render("New task", ["Note: &lt;@U0ANN&gt;"])).not.toContain("<@U0ANN>");
  });
});
