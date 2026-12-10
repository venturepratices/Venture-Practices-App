import { afterEach, describe, expect, it, vi } from "vitest";

import { copyText } from "@/lib/sales/clipboard";

// The Contact card's Copy button. The browser's clipboard call is refused in
// some windows (an unfocused tab, an older embedded browser), so there is a
// second way; and when neither works the button says so instead of claiming
// the text was copied.

afterEach(() => vi.unstubAllGlobals());

function stubDocument(execCommand: (command: string) => boolean) {
  const textarea = { value: "", style: {} as Record<string, string>, setAttribute: vi.fn(), select: vi.fn(), remove: vi.fn() };
  vi.stubGlobal("document", {
    createElement: vi.fn(() => textarea),
    body: { appendChild: vi.fn() },
    execCommand: vi.fn(execCommand),
  });
  return textarea;
}

describe("copyText", () => {
  it("copies with the clipboard when the browser allows it", async () => {
    const writeText = vi.fn(async () => undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });

    expect(await copyText("(954) 555-0142")).toBe(true);
    expect(writeText).toHaveBeenCalledWith("(954) 555-0142");
  });

  it("falls back to selecting the text when the clipboard refuses", async () => {
    vi.stubGlobal("navigator", { clipboard: { writeText: vi.fn(async () => Promise.reject(new Error("blocked"))) } });
    const textarea = stubDocument(() => true);

    expect(await copyText("amy@brightsmiles.example")).toBe(true);
    expect(textarea.value).toBe("amy@brightsmiles.example");
    expect(textarea.select).toHaveBeenCalled();
    expect(textarea.remove).toHaveBeenCalled();
  });

  it("falls back the same way when the browser has no clipboard", async () => {
    vi.stubGlobal("navigator", {});
    stubDocument(() => true);

    expect(await copyText("x")).toBe(true);
  });

  it("says no when neither way works", async () => {
    vi.stubGlobal("navigator", { clipboard: { writeText: vi.fn(async () => Promise.reject(new Error("blocked"))) } });
    stubDocument(() => false);

    expect(await copyText("x")).toBe(false);
  });
});
