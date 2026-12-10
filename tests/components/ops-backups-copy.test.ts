import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CopyButtonView } from "@/components/ops/backups/copy-button";
import { COPIED_MS, COPY_FAILED_MS, COPY_FAILED_TEXT, copyText, createCopyFeedback, type CopyEnv, type CopyState } from "@/components/ops/backups/copy-text";

// The Copy button next to the backup account's e-mail and the restore command. It used to say "Copied" even when
// the browser refused both ways of copying (the old way's execCommand returns false instead of throwing).
// The browser parts are passed in here as small fakes, so no DOM is needed.

const text = (html: string) => html.replace(/<[^>]*>/g, " ").replace(/&#x27;/g, "'").replace(/\s+/g, " ");

function env(parts: Partial<{ clipboard: "ok" | "reject" | "throws" | "none"; legacy: "ok" | "false" | "throws" | "none" }> = {}): { env: CopyEnv; written: string[]; legacyCalls: string[] } {
  const written: string[] = [];
  const legacyCalls: string[] = [];
  const clipboard = parts.clipboard ?? "ok";
  const legacy = parts.legacy ?? "ok";
  return {
    written,
    legacyCalls,
    env: {
      writeText:
        clipboard === "none"
          ? null
          : async (value: string) => {
              if (clipboard === "reject") throw new Error("NotAllowedError");
              if (clipboard === "throws") throw new TypeError("clipboard is not a function");
              written.push(value);
            },
      legacyCopy:
        legacy === "none"
          ? null
          : (value: string) => {
              legacyCalls.push(value);
              if (legacy === "throws") throw new Error("no document");
              return legacy === "ok";
            },
    },
  };
}

describe("copyText", () => {
  it("is true when the browser's clipboard takes the text, and does not try the old way", async () => {
    const e = env();
    expect(await copyText("abc", e.env)).toBe(true);
    expect(e.written).toEqual(["abc"]);
    expect(e.legacyCalls).toEqual([]);
  });

  it("is true when the clipboard refuses and the old way works", async () => {
    const e = env({ clipboard: "reject", legacy: "ok" });
    expect(await copyText("abc", e.env)).toBe(true);
    expect(e.legacyCalls).toEqual(["abc"]);
  });

  it("is true when there is no clipboard at all and the old way works", async () => {
    expect(await copyText("abc", env({ clipboard: "none", legacy: "ok" }).env)).toBe(true);
  });

  it("is FALSE when the clipboard refuses and the old way says it did not copy (it returns false, it does not throw)", async () => {
    const e = env({ clipboard: "reject", legacy: "false" });
    expect(await copyText("abc", e.env)).toBe(false);
    expect(e.legacyCalls).toEqual(["abc"]);
  });

  it("is false when the clipboard refuses and the old way throws", async () => {
    expect(await copyText("abc", env({ clipboard: "reject", legacy: "throws" }).env)).toBe(false);
  });

  it("is false when there is no clipboard and no old way", async () => {
    expect(await copyText("abc", env({ clipboard: "none", legacy: "none" }).env)).toBe(false);
  });

  it("never throws, whatever the browser does", async () => {
    await expect(copyText("abc", env({ clipboard: "throws", legacy: "throws" }).env)).resolves.toBe(false);
  });
});

describe("the feedback after pressing Copy", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function feedback(copy: () => Promise<boolean>) {
    const states: CopyState[] = [];
    const f = createCopyFeedback({ copy, onChange: (s) => states.push(s) });
    return { f, states, last: () => states.at(-1) ?? "idle" };
  }

  it("says copied for 1.6 seconds, then goes back to Copy", async () => {
    const { f, last } = feedback(async () => true);
    await f.press();
    expect(last()).toBe("copied");
    vi.advanceTimersByTime(COPIED_MS - 1);
    expect(last()).toBe("copied");
    vi.advanceTimersByTime(1);
    expect(last()).toBe("idle");
    expect(COPIED_MS).toBe(1600);
  });

  it("says it could not copy, and keeps saying so long enough to read, when the copy did not happen", async () => {
    const { f, last, states } = feedback(async () => false);
    await f.press();
    expect(last()).toBe("failed");
    expect(states).not.toContain("copied");
    vi.advanceTimersByTime(COPY_FAILED_MS - 1);
    expect(last()).toBe("failed");
    vi.advanceTimersByTime(1);
    expect(last()).toBe("idle");
    expect(COPY_FAILED_MS).toBeGreaterThan(COPIED_MS);
  });

  it("treats a copy that throws as a failed copy", async () => {
    const { f, last } = feedback(async () => {
      throw new Error("boom");
    });
    await f.press();
    expect(last()).toBe("failed");
  });

  it("starts the wait again when pressed a second time", async () => {
    const { f, last } = feedback(async () => true);
    await f.press();
    vi.advanceTimersByTime(1000);
    await f.press();
    vi.advanceTimersByTime(1000);
    expect(last()).toBe("copied");
    vi.advanceTimersByTime(600);
    expect(last()).toBe("idle");
  });

  it("clears its timer when the page is left, and changes nothing afterwards", async () => {
    const { f, states } = feedback(async () => true);
    await f.press();
    const seen = states.length;
    f.dispose();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(10_000);
    expect(states).toHaveLength(seen);
  });

  it("ignores a copy that finishes after the page was left", async () => {
    let finish!: (ok: boolean) => void;
    const { f, states } = feedback(() => new Promise<boolean>((resolve) => (finish = resolve)));
    const pressed = f.press();
    f.dispose();
    finish(true);
    await pressed;
    expect(states).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("the button as drawn", () => {
  const draw = (state: CopyState) => renderToStaticMarkup(createElement(CopyButtonView, { state, what: "the restore command", onCopy: () => undefined }));

  it("says Copy at rest, with a quiet empty status line for screen readers", () => {
    const html = draw("idle");
    expect(text(html)).toContain("Copy");
    expect(text(html)).not.toMatch(/Copied|Could not copy/);
    expect(html).toContain('aria-label="Copy the restore command"');
    expect(html).toMatch(/role="status"[^>]*class="[^"]*sr-only[^"]*"[^>]*><\/span>/);
  });

  it("says Copied only after a copy that worked", () => {
    const html = draw("copied");
    expect(text(html)).toContain("Copied");
    expect(html).toContain("Copied the restore command");
    expect(text(html)).not.toContain("Could not copy");
  });

  it("shows the calm failure line, in the same status region, and never says Copied", () => {
    const html = draw("failed");
    expect(COPY_FAILED_TEXT).toBe("Could not copy. Select the text and copy it by hand.");
    expect(text(html)).toContain(COPY_FAILED_TEXT);
    expect(text(html)).not.toContain("Copied");
    const region = html.match(/<span\b[^>]*role="status"[^>]*>[^<]*<\/span>/)?.[0] ?? "";
    expect(region).toContain(COPY_FAILED_TEXT);
    // It is read out AND seen: the failure line is not the screen-reader-only one.
    expect(region).not.toMatch(/sr-only/);
    expect(html).not.toMatch(/Check|Copied/);
  });

  it("keeps the button label as Copy when it failed, so it can be tried again", () => {
    const html = draw("failed");
    expect(html.match(/<button\b[^>]*>[\s\S]*?<\/button>/)?.[0]).toContain("<span>Copy</span>");
    expect(html.match(/<button\b[^>]*>/)?.[0]).not.toMatch(/\sdisabled=""/);
  });

  it("holds no en dash or em dash", () => {
    const dashes = new RegExp(`[${String.fromCharCode(0x2013, 0x2014)}]`);
    expect(COPY_FAILED_TEXT).not.toMatch(dashes);
  });
});
