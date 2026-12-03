import { createElement, type ReactElement, type ReactNode } from "react";
import { renderToString } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

// The contact panel's three-dots menu: what the open menu shows (server render,
// Base UI's menu parts mocked in place, as contact-panel-render.test does for
// the dialog) and the Archive flow behind its one item. Archiving closes the
// panel and the contact is gone from every screen after that, so the toast's
// Undo is the only way back: these lock that it calls the archive route with
// `archived: false`, says so, and reports a failure instead of swallowing it.

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn(), prefetch: vi.fn() }),
}));

vi.mock("@base-ui/react/menu", async () => {
  const { cloneElement: clone, createElement: h, Fragment: F } = await import("react");
  type Part = { children?: ReactNode; className?: string; render?: ReactElement; disabled?: boolean } & Record<string, unknown>;
  // Only what is set: an undefined className here would wipe the one on the element the trigger renders.
  const domProps = ({ className, disabled, ...rest }: Part) => ({
    ...(className === undefined ? {} : { className }),
    ...(disabled === undefined ? {} : { disabled }),
    ...Object.fromEntries(Object.entries(rest).filter(([name]) => /^(data|aria)-/.test(name) || name === "role")),
  });
  const passThrough = ({ children }: Part) => h(F, null, children);
  return {
    Menu: {
      Root: passThrough,
      Portal: passThrough,
      Positioner: passThrough,
      Popup: ({ children, ...props }: Part) => h("div", { role: "menu", ...domProps(props) }, children),
      Trigger: ({ render, children, ...props }: Part) => clone(render as ReactElement, domProps(props), children),
      Item: ({ children, ...props }: Part) => h("button", { role: "menuitem", ...domProps(props) }, children),
    },
  };
});

const setContactArchivedRequest = vi.fn();
vi.mock("@/lib/sales/api-client", () => ({
  setContactArchivedRequest: (...args: unknown[]) => setContactArchivedRequest(...args),
}));

const toast = Object.assign(vi.fn(), { error: vi.fn() });
vi.mock("sonner", () => ({ toast }));

const { ContactActionsMenu, archiveContact } = await import("@/components/sales/contact-actions-menu");

const clean = (html: string) => html.replaceAll("<!-- -->", "");
const ok = { ok: true as const, data: { ok: true as const } };
const refused = { ok: false as const, status: 403, error: "Only the owner or an admin can do that." };

/** The Undo handler of the last "Contact archived." toast. */
function undoOfLastToast(): () => void {
  const [message, options] = toast.mock.calls.at(-1) as [string, { cancel: { label: string; onClick: () => void } }];
  expect(message).toBe("Contact archived.");
  expect(options.cancel.label).toBe("Undo");
  return options.cancel.onClick;
}

describe("ContactActionsMenu (server render)", () => {
  const render = (name = "Sarah K.") =>
    clean(renderToString(createElement(ContactActionsMenu, { kind: "person", contactId: "p1", name, onArchived: vi.fn() })));

  it("renders a ghost icon trigger named for the contact, sized to match the Close button beside it", () => {
    const trigger = (render().match(/<button[^>]*>/g) ?? []).find((tag) => tag.includes('aria-label="Actions for Sarah K."'));
    expect(trigger).toBeDefined();
    expect(trigger).toContain("size-[30px]");
    expect(trigger).toContain("pointer-coarse:size-10");
    expect(trigger).toContain("shrink-0");
  });

  it("has one item, labelled exactly Archive, with the touch-size row height", () => {
    const html = render();
    const items = html.match(/<button[^>]*role="menuitem"[^>]*>[\s\S]*?<\/button>/g) ?? [];
    expect(items).toHaveLength(1);
    const item = items[0] ?? "";
    expect(item).toContain("pointer-coarse:min-h-10");
    expect(item.replace(/<[^>]*>/g, "").trim()).toBe("Archive");
    // Idle: not disabled (`disabled=` on the element itself; the class list's `data-disabled:` styles are not it).
    expect(item).not.toMatch(/\sdisabled[\s=>]/);
  });
});

describe("archiveContact", () => {
  beforeEach(() => {
    setContactArchivedRequest.mockReset();
    toast.mockReset();
    toast.error.mockReset();
  });

  it("archives the contact, hands the panel over to close, and offers Undo", async () => {
    setContactArchivedRequest.mockResolvedValue(ok);
    const onArchived = vi.fn();
    await archiveContact("person", "p1", { onArchived, onRestored: vi.fn() });
    expect(setContactArchivedRequest).toHaveBeenCalledExactlyOnceWith("person", "p1", true);
    expect(onArchived).toHaveBeenCalledOnce();
    undoOfLastToast();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("keeps the Undo toast up for 10 seconds, since it is the only way back in the app", async () => {
    setContactArchivedRequest.mockResolvedValue(ok);
    await archiveContact("person", "p1", { onArchived: vi.fn(), onRestored: vi.fn() });
    expect(toast).toHaveBeenCalledExactlyOnceWith("Contact archived.", {
      duration: 10000,
      cancel: { label: "Undo", onClick: expect.any(Function) },
    });
  });

  it("archives an organization through the same route with its own kind", async () => {
    setContactArchivedRequest.mockResolvedValue(ok);
    await archiveContact("organization", "o1", { onArchived: vi.fn(), onRestored: vi.fn() });
    expect(setContactArchivedRequest).toHaveBeenCalledExactlyOnceWith("organization", "o1", true);
  });

  it("shows the refusal, leaves the panel open and offers no Undo when the archive fails", async () => {
    setContactArchivedRequest.mockResolvedValue(refused);
    const onArchived = vi.fn();
    await archiveContact("person", "p1", { onArchived, onRestored: vi.fn() });
    expect(toast.error).toHaveBeenCalledExactlyOnceWith(refused.error);
    expect(onArchived).not.toHaveBeenCalled();
    expect(toast).not.toHaveBeenCalled();
  });

  it("Undo restores the contact with archived: false, says so and refreshes the page behind", async () => {
    setContactArchivedRequest.mockResolvedValueOnce(ok);
    const onRestored = vi.fn();
    await archiveContact("organization", "o1", { onArchived: vi.fn(), onRestored });
    const undo = undoOfLastToast();

    setContactArchivedRequest.mockResolvedValueOnce(ok);
    undo();
    await vi.waitFor(() => expect(toast).toHaveBeenLastCalledWith("Contact restored."));
    expect(setContactArchivedRequest).toHaveBeenLastCalledWith("organization", "o1", false);
    expect(onRestored).toHaveBeenCalledOnce();
  });

  it("Undo that fails shows the error, and does not claim the contact is back", async () => {
    setContactArchivedRequest.mockResolvedValueOnce(ok);
    const onRestored = vi.fn();
    await archiveContact("person", "p1", { onArchived: vi.fn(), onRestored });
    const undo = undoOfLastToast();

    setContactArchivedRequest.mockResolvedValueOnce(refused);
    undo();
    await vi.waitFor(() => expect(toast.error).toHaveBeenCalledExactlyOnceWith(refused.error));
    expect(toast).not.toHaveBeenCalledWith("Contact restored.");
    expect(onRestored).not.toHaveBeenCalled();
  });
});
