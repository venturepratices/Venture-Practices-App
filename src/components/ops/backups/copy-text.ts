/**
 * Copying text to the clipboard, and what the Copy button says afterwards. The parts of the browser it needs are
 * passed in (`CopyEnv`), so the rules run in a plain test with no page. Nothing here throws.
 */

export const COPIED_MS = 1600;
export const COPY_FAILED_MS = 6000;
export const COPY_FAILED_TEXT = "Could not copy. Select the text and copy it by hand.";

export type CopyState = "idle" | "copied" | "failed";

/** The two ways a browser can copy. Null means this browser does not have that way. */
export type CopyEnv = {
  /** The browser's clipboard (rejects when the browser refuses). */
  writeText: ((text: string) => Promise<void>) | null;
  /** The old way. True only when the browser says it copied: execCommand returns false instead of throwing. */
  legacyCopy: ((text: string) => boolean) | null;
};

/** The real browser's two ways. Read when called, never at import, so it is safe to import on the server. */
export function browserCopyEnv(): CopyEnv {
  return {
    writeText: typeof navigator !== "undefined" && navigator.clipboard?.writeText ? (text) => navigator.clipboard.writeText(text) : null,
    legacyCopy:
      typeof document === "undefined"
        ? null
        : (text) => {
            const field = document.createElement("textarea");
            field.value = text;
            field.setAttribute("readonly", "");
            field.style.cssText = "position:fixed;opacity:0;top:0";
            document.body.appendChild(field);
            try {
              field.select();
              return document.execCommand("copy");
            } finally {
              document.body.removeChild(field);
            }
          },
  };
}

/** True only when the text really went to the clipboard. Tries the browser's clipboard, then the old way. */
export async function copyText(text: string, env: CopyEnv = browserCopyEnv()): Promise<boolean> {
  if (env.writeText) {
    try {
      await env.writeText(text);
      return true;
    } catch {
      // Fall through to the old way.
    }
  }
  if (env.legacyCopy) {
    try {
      return env.legacyCopy(text) === true;
    } catch {
      return false;
    }
  }
  return false;
}

/** The Copy button's state over time: copied for a moment, or could not copy for a bit longer, then back to rest. */
export function createCopyFeedback({ copy, onChange }: { copy: () => Promise<boolean>; onChange: (state: CopyState) => void }) {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  function show(state: CopyState, ms: number) {
    if (disposed) return;
    if (timer) clearTimeout(timer);
    onChange(state);
    timer = setTimeout(() => {
      timer = null;
      onChange("idle");
    }, ms);
  }

  return {
    async press(): Promise<void> {
      let ok = false;
      try {
        ok = await copy();
      } catch {
        ok = false;
      }
      if (ok) show("copied", COPIED_MS);
      else show("failed", COPY_FAILED_MS);
    },
    /** The page was left. Safe to call twice. */
    dispose(): void {
      disposed = true;
      if (timer) clearTimeout(timer);
      timer = null;
    },
  };
}
