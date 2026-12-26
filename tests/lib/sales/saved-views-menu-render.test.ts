import fs from "node:fs";
import path from "node:path";

import { createElement, type ReactElement, type ReactNode } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import type { BoardQuery } from "@/lib/sales/board-query";

// The Deals toolbar's Views menu, open (server render). Base UI's menu parts are
// mocked in place because a server render leaves portals out, except that the
// group label throws outside a group exactly as the real one does: that is what
// took the whole Deals page down when "Views" was clicked.

vi.mock("@base-ui/react/menu", async () => {
  const { cloneElement: clone, createContext, createElement: h, Fragment: F, useContext } = await import("react");
  type Part = { children?: ReactNode; render?: ReactElement };
  const passThrough = ({ children }: Part) => h(F, null, children);
  const InGroup = createContext(false);
  const Group = ({ children }: Part) => h(InGroup.Provider, { value: true }, children);
  return {
    Menu: {
      Root: passThrough,
      Portal: passThrough,
      Positioner: passThrough,
      Popup: ({ children }: Part) => h("div", { role: "menu" }, children),
      Trigger: ({ render }: Part) => clone(render as ReactElement),
      Item: ({ children }: Part) => h("button", { role: "menuitem" }, children),
      Separator: () => h("hr"),
      Group,
      RadioGroup: Group,
      GroupLabel: ({ children }: Part) => {
        if (!useContext(InGroup)) throw new Error("Base UI: MenuGroupContext is missing.");
        return h("div", null, children);
      },
    },
  };
});

const QUERY: BoardQuery = {
  pipeline: "direct-mail",
  view: "board",
  scope: "everyone",
  status: "open",
  next: "any",
  stage: null,
  q: "",
  cursor: null,
};

const { SavedViewsMenu } = await import("@/components/sales/saved-views-menu");
const { DropdownMenuLabel } = await import("@/components/ui/dropdown-menu");

const render = (items: Parameters<typeof SavedViewsMenu>[0]["items"]) =>
  renderToString(
    createElement(SavedViewsMenu, {
      items,
      query: QUERY,
      shownPipelineKey: "direct-mail",
      currentSummary: "Direct Mail",
      onApply: vi.fn(),
      onSaved: vi.fn(),
    }),
  );

describe("SavedViewsMenu (server render)", () => {
  it("opens with its heading, empty state and Save item", () => {
    const html = render([]);
    expect(html).toContain('id="saved-views-heading"');
    expect(html).toContain("No saved views yet.");
    expect(html).toContain("Save this view");
  });

  it("names the list of views with that heading", () => {
    const { cursor: _cursor, ...saved } = QUERY;
    const html = render([{ view: { ...saved, name: "My overdue" }, summary: "Mine" }]);
    expect(html).toContain('aria-labelledby="saved-views-heading"');
    expect(html).toContain("My overdue");
  });

  it("the mock really does refuse a label outside a group", () => {
    expect(() => renderToString(createElement(DropdownMenuLabel, null, "x"))).toThrow("MenuGroupContext");
  });
});

describe("guard: every menu or select label in src/components sits inside a group", () => {
  const root = path.join(process.cwd(), "src", "components");
  const files = (fs.readdirSync(root, { recursive: true }) as string[]).filter((file) => file.endsWith(".tsx"));

  it.each(["DropdownMenu", "ContextMenu", "Select"])("%sLabel", (family) => {
    const token = new RegExp(`<(/?)${family}(Group|RadioGroup|Label)\\b`, "g");
    let labels = 0;
    for (const file of files.filter((name) => !name.replace(/\\/g, "/").startsWith("ui/"))) {
      let depth = 0;
      for (const [, closing, part] of fs.readFileSync(path.join(root, file), "utf8").matchAll(token)) {
        if (part !== "Label") depth += closing ? -1 : 1;
        else if (!closing) {
          labels++;
          expect(depth, `${file}: <${family}Label> outside a <${family}Group>`).toBeGreaterThan(0);
        }
      }
    }
    if (family === "DropdownMenu") expect(labels).toBeGreaterThan(0);
  });
});
